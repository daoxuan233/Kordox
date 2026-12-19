use std::{path::Path, sync::Arc, time::Duration};

use arr_cnp::{
    crypto::{random, sha256, Identity},
    error::{AppError, ErrorCode},
    execution::EnvPlan,
    node::*,
    rpc::SANDBOX_PROTOCOL_VERSION,
};
use arr_drivers::runner::supervisor::ProcessSupervisor;
use arr_kernel_api::{
    exec::{resolve_verifier_program, SpawnSpec},
    sandbox::{satisfies, FsStrength, NetNeed, PreparedSandbox, SandboxPolicy, SandboxProvider},
    verify::{VerifyCheckSpec, VerifyProfileSpec},
};
use arr_node_wire::wire::{parse, protocol_error, value};
use serde_json::Value;
use tempfile::TempDir;
use tokio::sync::watch;

use crate::workspace::Workspace;

pub(crate) fn unavailable() -> AppError {
    AppError::new(ErrorCode::SandboxViolation, "SANDBOX_UNAVAILABLE")
}

pub(crate) struct Sandbox {
    host: Arc<dyn SandboxProvider>,
    request: SandboxRequest,
    policy: SandboxPolicy,
}

pub(crate) struct ExecutionSandbox {
    prepared: PreparedSandbox,
    request: SandboxRequest,
    _home: TempDir,
}

impl Sandbox {
    pub(crate) fn require(
        host: Option<&Arc<dyn SandboxProvider>>,
        request: SandboxRequest,
    ) -> Result<Self, AppError> {
        let min_fs: FsStrength =
            parse(Value::String(request.min_fs.clone())).map_err(|_| unavailable())?;
        let net = parse(value(&request.net_need)?).map_err(|_| unavailable())?;
        if let NetNeed::Proxy { allow_hosts } = &net {
            arr_sandbox::proxy::ConnectPolicy::new(allow_hosts).map_err(|_| unavailable())?;
        }
        if request.policy_sha256 != request.policy_digest()?
            || request.attempt.trim().is_empty()
            || request.nonce.trim().is_empty()
        {
            return Err(unavailable());
        }
        let policy = SandboxPolicy {
            read_roots: vec![],
            write_roots: vec![],
            deny_roots: vec![],
            home: Default::default(),
            state_dir: None,
            env_allow: vec![],
            net,
            local_sockets: request.local_sockets,
            min_fs: min_fs.max(FsStrength::Standard),
        };
        let host = host
            .filter(|host| satisfies(&arr_sandbox::effective_caps(Some(host.as_ref())), &policy))
            .ok_or_else(unavailable)?;
        Ok(Self {
            host: host.clone(),
            request,
            policy,
        })
    }

    pub(crate) async fn wrap(
        &self,
        root: &Path,
        mut spec: SpawnSpec,
        writable: bool,
        prompt: Option<&Path>,
        verifier: bool,
    ) -> Result<(SpawnSpec, ExecutionSandbox), AppError> {
        spec.cwd = dunce::canonicalize(&spec.cwd).map_err(|_| unavailable())?;
        spec.program = dunce::canonicalize(&spec.program).map_err(|_| unavailable())?;
        // Never derive a filesystem path from remote attempt or nonce text.
        let home = arr_sandbox::environment::verifier_home(root, &sha256(&random::<32>()?))
            .map_err(|_| unavailable())?;
        std::fs::create_dir(home.path().join("tmp")).map_err(|_| unavailable())?;
        let mut policy = self.policy.clone();
        policy.home = home.path().to_owned();
        policy.write_roots.push(policy.home.clone());
        if writable {
            policy.write_roots.push(spec.cwd.clone());
        } else {
            policy.read_roots.push(spec.cwd.clone());
        }
        if !writable || !spec.program.starts_with(&spec.cwd) {
            policy.read_roots.push(spec.program.clone());
        }
        policy.read_roots.extend(prompt.map(Path::to_owned));
        if let Some(real) = std::env::home_dir() {
            policy.deny_roots = arr_sandbox::environment::deny_roots(&real);
            policy
                .read_roots
                .extend(arr_sandbox::environment::read_roots(&real).map_err(|_| unavailable())?);
        }
        let base_env = ["PATH", "SYSTEMROOT", "WINDIR", "LANG", "LC_ALL"];
        let mut env = EnvPlan {
            inherit: false,
            remove: vec![],
            set: base_env
                .into_iter()
                .filter_map(|key| std::env::var(key).ok().map(|val| (key.into(), val)))
                .collect(),
        };
        // Mount the node's managed HOME even when a test provider supplies the
        // wrapper. No caller or frozen profile can inject verifier credentials.
        env.set
            .insert("HOME".into(), policy.home.to_string_lossy().into_owned());
        if verifier {
            env.set.insert("GIT_CONFIG_NOSYSTEM".into(), "1".into());
        }
        spec.env = env;
        let prepared = self
            .host
            .prepare(&policy, &self.request.attempt)
            .await
            .map_err(|_| unavailable())?;
        let ticket = prepared.ticket();
        if ticket.attempt != self.request.attempt
            || ticket.fs < policy.min_fs
            || ticket.net != policy.net.required()
            || ticket.profile_sha256 != sha256(prepared.profile())
        {
            return Err(unavailable());
        }
        let spec = self
            .host
            .wrap(spec, &prepared, ticket)
            .map_err(|_| unavailable())?;
        Ok((
            spec,
            ExecutionSandbox {
                prepared,
                request: self.request.clone(),
                _home: home,
            },
        ))
    }
}

impl ExecutionSandbox {
    pub(crate) fn receipt(
        &self,
        identity: &Identity,
        id: String,
        verifier: bool,
    ) -> Result<SandboxReceipt, AppError> {
        let ticket = self.prepared.ticket();
        let fs = wire_name(ticket.fs)?;
        let mut receipt = SandboxReceipt {
            node_id: identity.fingerprint(),
            span_id: (!verifier).then(|| id.clone()),
            verify_job_id: verifier.then_some(id),
            attempt: self.request.attempt.clone(),
            nonce: self.request.nonce.clone(),
            isolation_strength: Some(fs.clone()),
            fs,
            net: wire_name(ticket.net)?,
            policy_sha256: self.request.policy_sha256.clone(),
            profile_sha256: ticket.profile_sha256.clone(),
            signature: String::new(),
        };
        receipt.signature = identity.sign(&receipt.signing_bytes()?);
        Ok(receipt)
    }
}

fn wire_name(value: impl serde::Serialize) -> Result<String, AppError> {
    parse(arr_node_wire::wire::value(value)?)
}

pub fn encode_run_event(
    protocol: &str,
    event: RunEvent,
    receipt: Option<SandboxReceipt>,
) -> Result<Value, AppError> {
    let mut payload = value(event)?;
    if protocol == SANDBOX_PROTOCOL_VERSION {
        if let Some(receipt) = receipt {
            payload["receipt"] = value(receipt)?;
        }
    } else if let Some(events) = payload["events"].as_array_mut() {
        for event in events {
            if event["kind"] == "error" {
                if let Some(fields) = event.as_object_mut() {
                    fields.remove("provider");
                }
            }
        }
    }
    Ok(payload)
}

pub(crate) async fn verify_job(
    supervisor: &ProcessSupervisor,
    root: &Path,
    identity: &Identity,
    workspace: &Workspace,
    job: VerifyJob,
    sandbox: Sandbox,
    mut cancel: watch::Receiver<bool>,
) -> Result<UnverifiedVerifyResult, AppError> {
    let profile: VerifyProfileSpec = parse(job.profile)?;
    profile.validate_fields()?;
    let mut unique = std::collections::HashSet::new();
    let checks: Vec<_> = job
        .checks
        .iter()
        .map(|id| {
            profile
                .checks
                .iter()
                .find(|check| &check.id == id && unique.insert(id))
                .ok_or_else(protocol_error)
        })
        .collect::<Result<_, _>>()?;
    if checks.is_empty() {
        return Err(protocol_error());
    }
    let cwd = workspace.verify_input(&job.harvest_sha256).await?;
    let result = async {
        let stage = if checks.len() > 1 {
            let stage = tempfile::tempdir_in(root).map_err(|_| unavailable())?;
            let base = crate::git::bundle(&cwd, &stage.path().join("frozen.bundle")).await?;
            if base != job.harvest_sha256 {
                return Err(protocol_error());
            }
            Some(stage)
        } else {
            None
        };
        let mut results = Vec::with_capacity(checks.len());
        let mut receipts = Vec::with_capacity(checks.len());
        for check in checks {
            if *cancel.borrow() {
                return Err(cancelled());
            }
            // A build may edit its checkout. Give the next check the original
            // commit, not a previous check's files, Git config, or build state.
            let fresh = if let Some(stage) = &stage {
                let fresh = tempfile::tempdir_in(stage.path()).map_err(|_| unavailable())?;
                crate::git::checkout_bundle(
                    fresh.path(),
                    &stage.path().join("frozen.bundle"),
                    &job.harvest_sha256,
                )
                .await?;
                Some(fresh)
            } else {
                None
            };
            let work = fresh.as_ref().map_or(cwd.as_path(), TempDir::path);
            let spec = verifier_spec(supervisor, work, check, profile.defaults.timeout_secs)?;
            let (spec, guard) = sandbox.wrap(root, spec, true, None, true).await?;
            let (status, exit_code) = run_check(supervisor, spec, &mut cancel).await?;
            results.push(VerifyCheckResult {
                check_id: check.id.clone(),
                status: status.into(),
                exit_code,
            });
            receipts.push(guard.receipt(identity, job.verify_job_id.clone(), true)?);
        }
        let mut receipt = receipts.pop().ok_or_else(protocol_error)?;
        if !receipts.is_empty() {
            if receipts
                .iter()
                .any(|other| other.fs != receipt.fs || other.net != receipt.net)
            {
                return Err(unavailable());
            }
            let profiles: Vec<_> = receipts
                .into_iter()
                .map(|r| r.profile_sha256)
                .chain(std::iter::once(receipt.profile_sha256))
                .collect();
            receipt.profile_sha256 = sha256(profiles.concat().as_bytes());
            receipt.signature = identity.sign(&receipt.signing_bytes()?);
        }
        Ok(UnverifiedVerifyResult {
            checks: results,
            receipt,
        })
    }
    .await;
    if !result
        .as_ref()
        .is_err_and(arr_kernel_api::exec::tree_unconfirmed)
    {
        workspace.discard()?;
    }
    result
}

async fn run_check(
    supervisor: &ProcessSupervisor,
    spec: SpawnSpec,
    cancel: &mut watch::Receiver<bool>,
) -> Result<(&'static str, Option<i32>), AppError> {
    if *cancel.borrow() {
        return Err(cancelled());
    }
    let mut child = supervisor.spawn(spec).await?;
    let mut lines = child.lines().ok_or_else(protocol_error)?;
    let result = tokio::select! {
        biased;
        _ = async { let _ = cancel.wait_for(|stopped| *stopped).await; } => {
            drop(lines);
            child.kill_tree().await?;
            return Err(cancelled());
        }
        result = async {
            while let Some(line) = lines.recv().await { line?; }
            child.wait().await
        } => result,
    };
    Ok(match result {
        Ok(exit) if exit.code == Some(0) => ("passed", exit.code),
        // 125 is reserved by both carriers for a launch/enforcement failure.
        Ok(exit) if exit.code == Some(125) => return Err(unavailable()),
        Ok(exit) => ("failed", exit.code),
        Err(err) if err.code == ErrorCode::ProcessTimeout => ("timed_out", None),
        Err(err) => {
            child.kill_tree().await?;
            return Err(err);
        }
    })
}

fn verifier_spec(
    supervisor: &ProcessSupervisor,
    cwd: &Path,
    check: &VerifyCheckSpec,
    timeout: u32,
) -> Result<SpawnSpec, AppError> {
    let program = resolve_verifier_program(supervisor, &check.run, cwd)?;
    let mut spec = SpawnSpec::new(
        program.path,
        cwd.to_owned(),
        EnvPlan {
            inherit: false,
            remove: vec![],
            set: Default::default(),
        },
    );
    spec.verify_direct = true;
    spec.verifier_argv0 = program.argv0;
    spec.args = check.run.iter().skip(1).map(Into::into).collect();
    spec.timeout = Duration::from_secs(u64::from(check.timeout_secs.unwrap_or(timeout)));
    Ok(spec)
}

fn cancelled() -> AppError {
    AppError::new(ErrorCode::CancelledByUser, "Node verification cancelled")
}
