use std::{
    fs,
    future::Future,
    path::Path,
    rc::Rc,
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

use arr_kernel::{
    ipc::dto::NodeStatus,
    runner::contract::{
        AbortReason, AgentEventStream, AgentInvokeRequest, ExecutionHandle, RunnerSet,
    },
    transport::{LocalTransport, Transport},
};
use arr_kernel_api::{
    exec::ProcessLauncher,
    verify::{
        VerifierProvider, VerifyCheckOutcome, VerifyError, VerifyInvocation, VerifyLogSink,
        VerifyProfileSpec, CAP_VERIFIER,
    },
    AppError, ErrorCode, HookPoint, KernelModule, ModuleManifest, Registrar,
};
use async_trait::async_trait;
use sysinfo::{Pid, ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System};

use super::{require, Lab, OrchestratorEngine, TestResult};

pub(super) async fn with_teardown<F: Future<Output = TestResult> + 'static>(
    lab: Lab,
    engine: OrchestratorEngine,
    check: impl FnOnce(Rc<Lab>, Rc<OrchestratorEngine>) -> F,
) -> TestResult {
    struct WatchdogGuard {
        completion: Arc<(Mutex<bool>, Condvar)>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl WatchdogGuard {
        fn signal_done(&self) {
            let (done, wake) = &*self.completion;
            *done.lock().unwrap_or_else(|e| e.into_inner()) = true;
            wake.notify_one();
        }

        fn disarm_and_join(&mut self) -> std::thread::Result<()> {
            if let Some(thread) = self.thread.take() {
                self.signal_done();
                thread.join()?;
            }
            Ok(())
        }
    }

    impl Drop for WatchdogGuard {
        fn drop(&mut self) {
            if self.thread.is_some() {
                self.signal_done();
            }
        }
    }

    let lab = Rc::new(lab);
    let engine = Rc::new(engine);
    // A failing assertion must not bypass shutdown or drop the fixture DB
    // while a real verifier or model is still using it.
    let local = tokio::task::LocalSet::new();
    let task = local.spawn_local(check(lab.clone(), engine.clone()));
    let result = local.run_until(task).await;
    let start = Instant::now();
    let deadline = start + Duration::from_secs(45);
    let completion = Arc::new((Mutex::new(false), Condvar::new()));
    let signal = Arc::clone(&completion);
    // Neither a stalled runtime nor a blocked stderr pipe may delay the abort.
    let thread = std::thread::spawn(move || {
        let (done, wake) = &*signal;
        let done = done.lock().unwrap_or_else(|e| e.into_inner());
        let (done, _) = wake
            .wait_timeout_while(
                done,
                deadline.saturating_duration_since(Instant::now()),
                |done| !*done,
            )
            .unwrap_or_else(|e| e.into_inner());
        if !*done {
            std::process::abort();
        }
    });
    let mut watchdog = WatchdogGuard {
        completion,
        thread: Some(thread),
    };
    let stop = engine.stop();
    tokio::pin!(stop);
    (&mut stop).await;
    let elapsed = start.elapsed();
    watchdog
        .disarm_and_join()
        .map_err(|_| "Replan teardown watchdog panicked")?;
    if elapsed >= Duration::from_secs(30) {
        return Err(format!("Replan teardown exceeded 30s; scenario: {result:?}").into());
    }
    match result {
        Err(error) if error.is_panic() => std::panic::resume_unwind(error.into_panic()),
        result => result?,
    }
}

pub(super) async fn watch_checkpoints<T>(
    mut stage: tokio::sync::watch::Receiver<&'static str>,
    scenario: impl Future<Output = TestResult<T>>,
) -> TestResult<T> {
    tokio::pin!(scenario);
    loop {
        let checkpoint = *stage.borrow_and_update();
        tokio::select! {
            biased;
            result = &mut scenario => return result,
            changed = stage.changed() => changed?,
            _ = tokio::time::sleep(super::CHECKPOINT_TIMEOUT) => {
                return Err(format!("Timed out at {checkpoint}").into());
            }
        }
    }
}

pub(super) fn tree_pids(marker: &Path) -> Option<[Pid; 2]> {
    let record = fs::read_to_string(marker).ok()?;
    let mut fields = record.strip_suffix('\n')?.split_whitespace();
    let mut pid = || fields.next()?.parse::<u32>().ok().map(Pid::from_u32);
    let pair = [pid()?, pid()?];
    fields.next().is_none().then_some(pair)
}

pub(super) struct HeldTree {
    pids: [Pid; 2],
    original: System,
}

impl HeldTree {
    fn snapshot(pids: &[Pid]) -> System {
        let mut system = System::new();
        system.refresh_processes_specifics(
            ProcessesToUpdate::Some(pids),
            true,
            ProcessRefreshKind::nothing(),
        );
        system
    }

    pub(super) fn capture(pids: [Pid; 2]) -> TestResult<Self> {
        let original = Self::snapshot(&pids);
        if !pids.iter().all(|pid| {
            original
                .process(*pid)
                .is_some_and(|p| p.status() != ProcessStatus::Zombie)
        }) || original.process(pids[1]).and_then(|p| p.parent()) != Some(pids[0])
        {
            return Err(format!("Expected a live fixture parent and child: {pids:?}").into());
        }
        Ok(Self { pids, original })
    }

    pub(super) fn assert_stopped(&self) {
        let now = Self::snapshot(&self.pids);
        for pid in self.pids {
            // Keep the original handles on Windows, and distinguish PID reuse
            // from a surviving member of this particular tree on other hosts.
            if let Some(process) = now
                .process(pid)
                .filter(|p| p.status() != ProcessStatus::Zombie)
            {
                assert_ne!(
                    self.original.process(pid).map(|p| p.start_time()),
                    Some(process.start_time()),
                    "Obsolete fixture process {pid} is still alive"
                );
            }
        }
    }
}

// Exercise the actual checks and stop the real process tree, then simulate the
// supervisor being unable to attest that all descendants exited.
struct Unconfirmed(Arc<dyn VerifierProvider>, Option<Arc<CleanupGate>>);

#[derive(Default)]
pub(super) struct CleanupGate {
    pub entered: tokio::sync::Notify,
    pub release: tokio::sync::Notify,
}

// A cancelled scenario must also unblock its injected SQLite fence, or a
// correctly re-entered stop would keep retrying the deliberately rejected write.
pub(super) struct FenceRetry<'a> {
    sql: Option<&'a rusqlite::Connection>,
    gate: &'a CleanupGate,
}

impl<'a> FenceRetry<'a> {
    pub(super) fn new(sql: &'a rusqlite::Connection, gate: &'a CleanupGate) -> Self {
        Self {
            sql: Some(sql),
            gate,
        }
    }

    pub(super) fn release(&mut self) -> rusqlite::Result<()> {
        if let Some(sql) = self.sql {
            sql.execute("INSERT INTO fence_retry VALUES(1)", [])?;
            self.sql = None;
            self.gate.release.notify_one();
        }
        Ok(())
    }
}

impl Drop for FenceRetry<'_> {
    fn drop(&mut self) {
        if let Err(error) = self.release() {
            eprintln!("Could not release the fixture cleanup fence: {error}");
        }
    }
}

struct ModelWaitFailure {
    local: LocalTransport,
    reader: tokio::sync::Mutex<Option<String>>,
}

#[async_trait]
impl Transport for ModelWaitFailure {
    fn id(&self) -> &str {
        "local"
    }
    async fn health_check(&self) -> Result<Vec<NodeStatus>, AppError> {
        self.local.health_check().await
    }
    async fn invoke(&self, req: AgentInvokeRequest) -> Result<AgentEventStream, AppError> {
        if req.resolved.executable == "accepted-reader" {
            return Err(arr_kernel_api::exec::unconfirmed_tree(AppError::new(
                ErrorCode::DecisionStale,
                "Accepted task could not be marked running",
            )));
        }
        let reader = req.resolved.executable == "replan-reader";
        let mut stream = self.local.invoke(req).await?;
        if reader {
            *self.reader.lock().await = Some(stream.handle.span_id.clone());
            let original = stream.cleanup.take().ok_or_else(unknown_model)?;
            stream.cleanup = Some(Box::pin(async move {
                original.await?;
                Err(unknown_model())
            }));
        }
        Ok(stream)
    }
    async fn abort(&self, handle: &ExecutionHandle, reason: AbortReason) -> Result<(), AppError> {
        self.local.abort(handle, reason).await?;
        if self.reader.lock().await.as_ref() == Some(&handle.span_id) {
            return Err(AppError::new(
                ErrorCode::RunNotActive,
                "Injected deregistration race",
            ));
        }
        Ok(())
    }
}

fn unknown_model() -> AppError {
    AppError::new(
        ErrorCode::ProcessSpawnFailed,
        "Injected model tree wait failure",
    )
}

pub(super) fn model_failure_engine(lab: &Lab) -> TestResult<OrchestratorEngine> {
    let kernel = lab.kernel()?;
    let exec = arr_kernel_api::exec::ExecServices::from_capabilities(kernel.capabilities());
    let local = ModelWaitFailure {
        local: LocalTransport::new(exec.clone()),
        reader: Default::default(),
    };
    let runs = super::RunService::new(&lab.paths, |_| {}).with_kernel(&kernel);
    #[cfg(feature = "mod-sandbox")]
    let runs = lab.sandboxed_runs(runs, &exec)?;
    Ok(OrchestratorEngine::new(
        lab.db.clone(),
        runs,
        RunnerSet::with_local(Arc::new(local)).with_exec(exec),
    )
    .with_write_locks(lab.locks.clone()))
}

#[async_trait]
impl VerifierProvider for Unconfirmed {
    fn parse_profile(&self, toml: &str) -> Result<VerifyProfileSpec, AppError> {
        self.0.parse_profile(toml)
    }

    async fn run_check(
        &self,
        process: &dyn ProcessLauncher,
        request: VerifyInvocation<'_>,
        log: &mut VerifyLogSink<'_>,
    ) -> Result<VerifyCheckOutcome, AppError> {
        self.run_check_with_cleanup(process, request, log)
            .await
            .map_err(Into::into)
    }

    async fn run_check_with_cleanup(
        &self,
        process: &dyn ProcessLauncher,
        request: VerifyInvocation<'_>,
        log: &mut VerifyLogSink<'_>,
    ) -> Result<VerifyCheckOutcome, VerifyError> {
        match self.0.run_check_with_cleanup(process, request, log).await {
            Err(VerifyError::Cancelled) => {
                if let Some(gate) = &self.1 {
                    gate.entered.notify_one();
                    tokio::time::timeout(Duration::from_secs(30), gate.release.notified())
                        .await
                        .map_err(|_| {
                            VerifyError::Cleanup(AppError::new(
                                ErrorCode::ProcessTimeout,
                                "Fixture cleanup gate was never released",
                            ))
                        })?;
                }
                Err(VerifyError::Cleanup(AppError::new(
                    ErrorCode::ProcessSpawnFailed,
                    "Injected verifier tree wait failure",
                )))
            }
            result => result,
        }
    }
}

struct Legacy(Arc<dyn VerifierProvider>);

#[async_trait]
impl VerifierProvider for Legacy {
    fn parse_profile(&self, toml: &str) -> Result<VerifyProfileSpec, AppError> {
        self.0.parse_profile(toml)
    }

    async fn run_check(
        &self,
        process: &dyn ProcessLauncher,
        request: VerifyInvocation<'_>,
        log: &mut VerifyLogSink<'_>,
    ) -> Result<VerifyCheckOutcome, AppError> {
        self.0.run_check(process, request, log).await
    }
}

struct Gates(Arc<dyn VerifierProvider>);

impl KernelModule for Gates {
    fn manifest(&self) -> ModuleManifest {
        arr_mod_gates::GatesModule(arr_kernel::sandbox::harvest_gate::with_scan_input).manifest()
    }

    fn register(&self, r: &mut dyn Registrar) -> Result<(), AppError> {
        r.provide_typed(CAP_VERIFIER, Arc::new(self.0.clone()))?;
        r.hook(
            HookPoint::AfterHarvest,
            0,
            Duration::from_secs(5),
            Arc::new(arr_mod_gates::GatesModule(
                arr_kernel::sandbox::harvest_gate::with_scan_input,
            )),
        );
        Ok(())
    }
}

pub(super) fn verifier_failure_engine(
    lab: &Lab,
    gate: Option<Arc<CleanupGate>>,
    legacy: bool,
) -> TestResult<OrchestratorEngine> {
    let service = require(lab.kernel()?.capabilities().get(CAP_VERIFIER))?;
    let verifier = require(service.downcast_ref::<Arc<dyn VerifierProvider>>())?;
    let verifier: Arc<dyn VerifierProvider> = if legacy {
        Arc::new(Legacy(verifier.clone()))
    } else {
        Arc::new(Unconfirmed(verifier.clone(), gate))
    };
    let kernel = arr_kernel::kernel::KernelBuilder::new(lab.db.clone())
        .with_module(Arc::new(arr_drivers::DriversModule))
        .with_module(Arc::new(arr_mod_isolation::IsolationModule))
        .with_module(Arc::new(Gates(verifier)))
        .build()?;
    Ok(lab.engine_with_kernel(&kernel))
}
