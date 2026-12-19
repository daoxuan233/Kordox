//! Diagnosis never advances verified_commit. Replaying the (bounded) observations
//! reconstructs the next probe after a restart, without charging a second time.
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use arr_kernel_api::{
    exec::ProcessLauncher,
    verify::{
        VerifierProvider, VerifyCheckOutcome, VerifyCheckStatus as Status, VerifyError,
        VerifyInvocation, VerifyLogSink, VerifyProfileSpec,
    },
    AppError, KernelEvent,
};
use arr_types::redact::Redactor;
use serde::{Deserialize, Serialize};
use tokio::sync::{watch, Notify};

use super::{
    checkout::Git,
    integrate::{self, IntegrationOutcome},
    invalid, mediate,
    model::{EntryState, Queue, WINDOW_LIMIT},
    scheduler,
};
use crate::{
    orchestrator::{kernel_events::KernelEventSink, EngineHandle},
    runs::RunService,
    storage::{repo::merge_queue as repo, Storage},
    verification::{clip_verify_log, queue as verification},
};

pub(crate) fn max_probes(k: usize) -> usize {
    2 * k.next_power_of_two().ilog2() as usize + 2
}

// Bit n denotes candidate n after P, never an admission seq or a position in P.
fn prefix(len: usize) -> u16 {
    ((1u32 << len) - 1) as u16
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub(crate) struct Probe {
    pub mask: u16,
    pub serial: bool,
    pub status: Status,
}

#[derive(Debug)]
pub(crate) struct Location {
    pub result: &'static str,
    pub culprit: usize,
    pub partner: Option<usize>,
    pub uncertain: bool,
}

impl Location {
    pub fn single(culprit: usize) -> Self {
        Self {
            result: "self",
            culprit,
            partner: None,
            uncertain: false,
        }
    }
}

pub(crate) enum Step {
    Check(u16, bool),
    Done(Location),
}

fn inconsistent(observed: &[Probe], mask: u16, status: Status) -> bool {
    match status {
        Status::Passed => observed
            .iter()
            .any(|p| p.status == Status::Failed && p.mask & mask == p.mask),
        Status::Failed => observed
            .iter()
            .any(|p| p.status == Status::Passed && p.mask & mask == mask),
        _ => true,
    }
}

enum Interrupt {
    Request(u16),
    Fallback,
    Invalid,
}

// Both searches have a known green lower bound and a known red upper bound.
// The second search keeps the culprit fixed, adding only a prefix before it.
fn first_red(
    mut hi: usize,
    fixed: u16,
    check: &mut impl FnMut(u16) -> Result<bool, Interrupt>,
) -> Result<usize, Interrupt> {
    let mut lo = 0;
    while lo + 1 < hi {
        let mid = (lo + hi) / 2;
        if check(prefix(mid) | fixed)? {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    Ok(hi - 1)
}

fn binary(
    k: usize,
    mut check: impl FnMut(u16) -> Result<bool, Interrupt>,
) -> Result<Location, Interrupt> {
    let j = first_red(k, 0, &mut check)?;
    if !check(1 << j)? {
        return Ok(Location::single(j));
    }
    if j == 0 {
        return Err(Interrupt::Fallback);
    }
    let i = first_red(j, 1 << j, &mut check)?;
    let multi = check((1 << i) | (1 << j))?;
    Ok(Location {
        result: if multi { "multi" } else { "pair" },
        culprit: j,
        partner: Some(i),
        uncertain: false,
    })
}

pub(crate) fn plan(k: usize, initial: Status, history: &[Probe]) -> Result<Step, AppError> {
    let bad = || invalid("Invalid bisection history");
    if !(1..=WINDOW_LIMIT).contains(&k) || matches!(initial, Status::Passed | Status::Skipped) {
        return Err(bad());
    }
    let mut observed = vec![Probe {
        mask: prefix(k),
        status: initial,
        serial: false,
    }];
    let mut remaining = history.iter();
    if initial == Status::Failed {
        match binary(k, |mask| {
            let Some(&p) = remaining.next() else {
                return Err(Interrupt::Request(mask));
            };
            if p.mask != mask || p.serial {
                return Err(Interrupt::Invalid);
            }
            let unstable = inconsistent(&observed, mask, p.status);
            observed.push(p);
            if unstable {
                return Err(Interrupt::Fallback);
            }
            Ok(p.status == Status::Passed)
        }) {
            Ok(found) if remaining.len() == 0 => return Ok(Step::Done(found)),
            Err(Interrupt::Request(mask)) if history.len() < max_probes(k) => {
                return Ok(Step::Check(mask, false))
            }
            Err(Interrupt::Fallback) => {}
            _ => return Err(bad()),
        }
    }
    for j in 0..k {
        let mask = prefix(j + 1);
        let Some(&p) = remaining.next() else {
            return Ok(Step::Check(mask, true));
        };
        if !p.serial || p.mask != mask {
            return Err(bad());
        }
        // A red-to-green flip is not evidence that this card is safe either.
        let uncertain =
            inconsistent(&observed, mask, p.status) || (j + 1 == k && p.status == Status::Passed);
        if uncertain || p.status != Status::Passed {
            if remaining.len() != 0 {
                return Err(bad());
            }
            return Ok(Step::Done(Location {
                result: "inconclusive",
                culprit: j,
                partner: None,
                uncertain,
            }));
        }
        observed.push(p);
    }
    Err(bad())
}

// Tee only the diagnostic prefix. Keep B12's sandbox, hash, cleanup and
// cancellation path; in particular a cleanup error must not launch another job.
struct Capture {
    inner: Arc<dyn VerifierProvider>,
    failed: Mutex<Option<String>>,
}

#[async_trait::async_trait]
impl VerifierProvider for Capture {
    fn parse_profile(&self, config: &str) -> Result<VerifyProfileSpec, AppError> {
        self.inner.parse_profile(config)
    }

    async fn run_check(
        &self,
        process: &dyn ProcessLauncher,
        req: VerifyInvocation<'_>,
        log: &mut VerifyLogSink<'_>,
    ) -> Result<VerifyCheckOutcome, AppError> {
        self.inner.run_check(process, req, log).await
    }

    async fn run_check_with_cleanup(
        &self,
        process: &dyn ProcessLauncher,
        req: VerifyInvocation<'_>,
        log: &mut VerifyLogSink<'_>,
    ) -> Result<VerifyCheckOutcome, VerifyError> {
        let mut bytes = Vec::new();
        let outcome = self
            .inner
            .run_check_with_cleanup(process, req, &mut |line| {
                let rest = 64 * 1024 - bytes.len();
                bytes.extend_from_slice(&line.bytes[..line.bytes.len().min(rest)]);
                log(line)
            })
            .await;
        if !bytes.is_empty()
            && !matches!(&outcome, Ok(o) if matches!(o.status, Status::Passed | Status::Skipped))
        {
            let text = clip_verify_log(&bytes, &[], Redactor::diagnostics()).excerpt;
            if let Ok(mut last) = self.failed.lock() {
                *last = Some(text);
            }
        }
        outcome
    }
}

pub(crate) struct Measurement {
    pub probe: Probe,
    pub tip: String,
    pub checks: Vec<verification::Check>,
    pub excerpt: Option<String>,
}

struct Worker<'a> {
    db: &'a Storage,
    runs: &'a RunService,
    stop: &'a watch::Receiver<bool>,
    git: &'a Git,
}

impl Worker<'_> {
    async fn measure(&self, q: &Queue, mask: u16, serial: bool) -> Result<Measurement, AppError> {
        let chain = q.chain();
        let candidates = &chain[q.window.verified_prefix_len..];
        // Reuse immutable prefix commits. Only the two sparse probes need Git.
        let n = mask.trailing_ones() as usize;
        let mut tip = if n == 0 {
            q.verified.as_deref()
        } else {
            candidates[n - 1].commit.as_deref()
        }
        .ok_or_else(|| invalid("Missing probe baseline"))?
        .to_owned();
        if mask != prefix(n) {
            self.git.fresh().await?;
            let method = integrate::probe(self.git, q.anchor()?).await?;
            for (i, e) in candidates.iter().enumerate().skip(n) {
                if mask & (1 << i) == 0 {
                    continue;
                }
                match integrate::integrate(self.git, method, &e.base, &tip, &e.harvest).await? {
                    IntegrationOutcome::Integrated(sha) => tip = sha,
                    IntegrationOutcome::Conflicted(_) | IntegrationOutcome::Unsupported => {
                        return Ok(Measurement {
                            probe: Probe {
                                mask,
                                serial,
                                status: Status::Errored,
                            },
                            tip,
                            checks: vec![],
                            excerpt: None,
                        });
                    }
                }
            }
        }
        let mut runs = self.runs.clone();
        let capture = runs.verifier.as_mut().map(|v| {
            let capture = Arc::new(Capture {
                inner: v.provider.clone(),
                failed: Mutex::default(),
            });
            v.provider = capture.clone();
            capture
        });
        let checks = verification::verify(
            self.db,
            &runs,
            self.git,
            &q.project,
            &q.base,
            &tip,
            self.stop.clone(),
        )
        .await?;
        let status = checks
            .iter()
            .map(|c| c.outcome.status)
            .find(|s| matches!(s, Status::TimedOut | Status::Errored | Status::Running))
            .unwrap_or_else(|| {
                if verification::passed(&checks) {
                    Status::Passed
                } else {
                    Status::Failed
                }
            });
        let excerpt = capture.and_then(|v| v.failed.lock().ok()?.take());
        Ok(Measurement {
            probe: Probe {
                mask,
                serial,
                status,
            },
            tip,
            checks,
            excerpt,
        })
    }

    async fn diagnose(&self, q: &mut Queue) -> Result<Option<KernelEvent>, AppError> {
        let mut case = repo::change(self.db, q, repo::begin_case).await?;
        loop {
            if *self.stop.borrow() || self.git.target_head().await? != q.base {
                return Ok(None);
            }
            let step = plan(case.k, case.initial, &case.history)?;
            let id = case.id.clone();
            let index = case.history.len();
            match step {
                Step::Done(found) => {
                    return repo::change(self.db, q, move |tx, q| {
                        repo::locate(tx, q, &id, index, found, None)
                    })
                    .await;
                }
                Step::Check(mask, serial) => {
                    let sample = self.measure(q, mask, serial).await?;
                    case.history.push(sample.probe);
                    let fallback = matches!(
                        plan(case.k, case.initial, &case.history)?,
                        Step::Check(_, true)
                    );
                    // A concurrent enqueue must not discard a paid probe.
                    // Only final ejection needs the full window CAS.
                    let queue = q.id.clone();
                    repo::write(self.db, move |tx| {
                        repo::record_probe(tx, &queue, &id, index, sample, fallback)
                    })
                    .await?;
                }
            }
        }
    }
}

pub(super) async fn publish(sink: &KernelEventSink, event: KernelEvent) {
    if let Err(error) = sink.publish(event).await {
        tracing::warn!(code=?error.code, "Merge conflict notification failed");
    }
}

// Only a hint; all work is discovered in the calling host's own database. The
// B12 callback is synchronous and carries no storage or runtime handle.
pub(super) static WAKE: Notify = Notify::const_new();

pub(crate) fn start(
    db: Storage,
    runs: RunService,
    sink: KernelEventSink,
    mut stop: watch::Receiver<bool>,
    engine: EngineHandle,
) {
    sink.runtime.clone().spawn(async move {
        // Recover harvested attempts before the first candidate scan. Never
        // turn a missing Contract Bus judgement into an open gate.
        if let Err(error) = runs.recover_contracts(&db).await {
            tracing::warn!(code=?error.code, "Contract recovery deferred");
        }
        if *stop.borrow() { return; }
        let mut deltas = loop {
            tokio::select! {
                _ = stop.changed() => return,
                sub = sink.subscribe(arr_kernel_api::TopicPattern::new("kernel.contract.delta")) => {
                    if let Ok(stream) = sub {break stream;}
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        scheduler::start_window(db.clone(), runs.clone(), sink.clone(), stop.clone());
        loop {
            if *stop.borrow() { break; }
            if let Err(error) = tick(&db, &runs, &engine, &sink, &stop, None).await {
                tracing::warn!(code=?error.code, message=%error.message, "Merge conflict reconciliation deferred");
            }
            tokio::select! {
                _ = stop.changed() => break,
                _ = WAKE.notified() => {},
                event = deltas.recv() => {
                    if event.is_none() {break;}
                    if let Err(error) = runs.recover_contracts(&db).await {
                        tracing::warn!(code=?error.code,"Deferred contract judgement");
                    }
                    sink.notify_batch_applied();
                }
                _ = tokio::time::sleep(Duration::from_secs(2)) => {},
            }
        }
    });
}

async fn tick(
    db: &Storage,
    runs: &RunService,
    engine: &EngineHandle,
    sink: &KernelEventSink,
    stop: &watch::Receiver<bool>,
    config: Option<Arc<crate::aliases::model::AliasConfig>>,
) -> Result<(), AppError> {
    for id in repo::pending_queues(db).await? {
        if *stop.borrow() {
            break;
        }
        let mut q = repo::snapshot(db, id).await?;
        let result: Result<(), AppError> = async {
            if q.chain()
                .iter()
                .any(|e| matches!(e.state, EntryState::FailedVerify | EntryState::Bisecting))
            {
                let git = scratch(runs, &q).await?;
                if git.target_head().await? != q.base || q.chain().iter().any(|e| e.epoch < q.epoch)
                {
                    return Ok(());
                }
                let worker = Worker {
                    db,
                    runs,
                    stop,
                    git: &git,
                };
                if let Some(event) = worker.diagnose(&mut q).await? {
                    publish(sink, event).await;
                    sink.notify_batch_applied();
                }
                return Ok(());
            }
            // Do not race B12's integration, end verification or batch CAS.
            if q.window.entries.len() != q.window.verified_prefix_len
                || (q.window.verified_prefix_len > 0 && q.ready != q.verified)
            {
                return Ok(());
            }
            for entry in q
                .entries
                .clone()
                .into_iter()
                .filter(|e| e.state == EntryState::Conflicted)
            {
                if let Some(event) =
                    repo::change(db, &mut q, move |tx, q| repo::text_conflict(tx, q, &entry))
                        .await?
                {
                    publish(sink, event).await;
                }
            }
            if let Some(host) = engine.upgrade() {
                mediate::reconcile(&host, sink, &mut q, config.clone()).await;
            }
            Ok(())
        }
        .await;
        if let Err(error) = result {
            tracing::warn!(queue_id=%q.id,code=?error.code,message=%error.message,"Merge diagnosis deferred");
        }
    }
    Ok(())
}

impl crate::orchestrator::OrchestratorEngine {
    #[doc(hidden)]
    pub async fn reconcile_merge_conflicts_for_test(
        &self,
        _: arr_kernel_api::TestOnly,
        sink: &KernelEventSink,
        config: Arc<crate::aliases::model::AliasConfig>,
    ) -> Result<(), AppError> {
        tick(
            &self.services.db,
            &self.services.runs,
            &self.handle(),
            sink,
            &self.services.shutdown.subscribe(),
            Some(config),
        )
        .await
    }
}

// Probing and prompt construction must not ever discard a B12 checkout.
pub(super) async fn scratch(runs: &RunService, q: &Queue) -> Result<Git, AppError> {
    let mut private = q.clone();
    private.id.push_str("-diagnosis");
    Git::open(&runs.sandbox.exec, &runs.data_dir, &private).await
}
