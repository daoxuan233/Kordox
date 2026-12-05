#[cfg(test)]
use crate::test_support::AssertValue as _;

use std::{collections::HashMap, env, future::Future, pin::Pin, sync::Arc, time::Duration};

use async_trait::async_trait;
use tokio::sync::{mpsc, watch, Mutex};

use super::{
    contract::{
        AbortReason, AgentEventStream, AgentInvokeRequest, AgentRunner, ArgTemplate,
        ExecutionHandle, ProgramKind, PromptDelivery, RunProfile, RunnerEvent, RunnerKind,
    },
    supervisor::{CancelHandle, ProcessSupervisor, SpawnSpec, StdinInput, StdinPlan},
};
use crate::{
    aliases::ModelAliasRegistry,
    aliases::{
        model::sandbox_temp_key,
        resolve::{canonical_prompt_in, render_args, render_sandbox_args},
    },
    error::{AppError, ErrorCode},
    ipc::dto::{CliState, NodeStatus},
    paths::{plain_path, within},
    storage::Storage,
};

type Active = Arc<Mutex<HashMap<String, ActiveProcess>>>;

struct ActiveProcess {
    cancel: CancelHandle,
    reason: Option<AbortReason>,
    cleanup: watch::Receiver<Option<Result<(), AppError>>>,
}

pub struct LocalTransport {
    supervisor: Result<ProcessSupervisor, AppError>,
    active: Active,
    health: Option<Health>,
}

type Health = Box<
    dyn Fn() -> Pin<Box<dyn Future<Output = Result<Vec<NodeStatus>, AppError>> + Send>>
        + Send
        + Sync,
>;

impl LocalTransport {
    pub fn headless() -> Self {
        Self {
            supervisor: ProcessSupervisor::new(),
            active: Active::default(),
            health: None,
        }
    }

    pub fn with_health(mut self, health: Health) -> Self {
        self.health = Some(health);
        self
    }
}

pub(crate) fn check_delivery(kind: ProgramKind, delivery: &PromptDelivery) -> Result<(), AppError> {
    if matches!(delivery, PromptDelivery::Arg { .. })
        && matches!(kind, ProgramKind::Cmd | ProgramKind::Bat)
    {
        return Err(AppError::new(
            ErrorCode::UnsafeArgument,
            "Batch programs cannot receive an argv prompt",
        ));
    }
    Ok(())
}

pub async fn node_health(
    aliases: &ModelAliasRegistry,
    storage: &Storage,
) -> Result<Vec<NodeStatus>, AppError> {
    let statuses = super::probe::status(aliases, storage).await?;
    let base = aliases.config()?;
    let config = crate::policy::PolicyEngine::runtime_config(storage, &base).await?;
    let nodes = aliases
        .runtime_view(&config)
        .nodes
        .into_iter()
        .filter(|n| n.runner == RunnerKind::Local);
    Ok(nodes
        .map(|node| {
            let agents: Vec<_> = statuses
                .iter()
                .filter(|s| {
                    s.local_enabled
                        && (node.agents.is_empty() || node.agents.contains(&s.executable))
                        && config.executables.get(&s.executable).is_some_and(|exe| {
                            exe.supports_providers
                                .iter()
                                .any(|p| node.providers.contains(p))
                        })
                })
                .collect();
            let online = if agents.iter().any(|s| s.state == CliState::Ready) {
                Some(true)
            } else if agents.is_empty() || agents.iter().any(|s| s.state == CliState::Unknown) {
                None
            } else {
                Some(false)
            };
            NodeStatus {
                id: node.id,
                display: node.display,
                runner: node.runner,
                enabled: node.enabled,
                online,
                agents: agents.iter().map(|s| s.executable.clone()).collect(),
                providers: node.providers,
                running_spans: agents.iter().map(|s| s.running_spans).sum(),
                max_concurrent: None,
                last_probe_at: agents.iter().filter_map(|s| s.last_probe_at).max(),
                detail: None,
            }
        })
        .collect())
}

#[async_trait]
impl AgentRunner for LocalTransport {
    fn id(&self) -> &str {
        "local"
    }

    async fn health_check(&self) -> Result<Vec<NodeStatus>, AppError> {
        self.supervisor.clone()?;
        self.health
            .as_ref()
            .ok_or_else(|| AppError::new(ErrorCode::NodeUnavailable, "No probe status source"))?(
        )
        .await
    }

    async fn invoke(&self, req: AgentInvokeRequest) -> Result<AgentEventStream, AppError> {
        let supervisor = self.supervisor.clone()?;
        let deny_programs = super::DENY_PROGRAMS.try_with(Clone::clone).map_err(|_| {
            AppError::new(
                ErrorCode::ConfigInvalid,
                "Missing invocation policy snapshot",
            )
        })?;
        let sandbox = check_layout(&req)?;
        let r = req.resolved;
        check_delivery(r.program_kind, &r.prompt_delivery)?;
        let mut args = if sandbox {
            render_sandbox_args(&r.args, r.program_kind)?
        } else {
            render_args(
                &r.args,
                r.program_kind,
                &req.runtime,
                Some(&req.prompt_file),
                &req.span_id,
            )?
        };
        let stdin = match r.prompt_delivery {
            PromptDelivery::Arg { max_bytes } => {
                let text = tokio::fs::read_to_string(&req.prompt_file)
                    .await
                    .map_err(|_| invalid_layout())?;
                if text.len() > max_bytes {
                    return Err(AppError::new(
                        ErrorCode::PromptTooLarge,
                        "Arg prompt exceeds its limit",
                    ));
                }
                if text.starts_with('-') || text.contains('\0') {
                    return Err(AppError::new(
                        ErrorCode::UnsafeArgument,
                        "Invalid argv prompt",
                    ));
                }
                args.push(text.into());
                StdinPlan::CloseImmediately
            }
            PromptDelivery::Stdin { .. } => {
                StdinPlan::WriteAndClose(StdinInput::File(req.prompt_file))
            }
            PromptDelivery::FileRef => StdinPlan::CloseImmediately,
        };
        let mut child = supervisor
            .spawn(SpawnSpec {
                program: r.program,
                cwd: req.cwd,
                env: r.env,
                // RunService owns the normal deadline and aborts with a typed
                // reason. Keep the supervisor deadline as a cleanup fallback.
                timeout: r.timeout.saturating_add(Duration::from_secs(30)),
                args,
                stdin,
                deny_programs,
                idle_timeout: None,
            })
            .await?;
        let mut lines = child.lines().ok_or_else(|| {
            AppError::new(ErrorCode::ProcessSpawnFailed, "Missing output receiver")
        })?;
        let id = req.span_id;
        let handle = ExecutionHandle {
            span_id: id.clone(),
        };
        let cancel = child.cancel_handle();
        let active = self.active.clone();
        let (cleaned, cleanup) = watch::channel(None);
        active.lock().await.insert(
            id.clone(),
            ActiveProcess {
                cancel: cancel.clone(),
                reason: None,
                cleanup,
            },
        );
        let (tx, events) = mpsc::channel(128);
        tokio::spawn(async move {
            let drain = async {
                loop {
                    tokio::select! {
                        line = lines.recv() => match line {
                            Some(line) => if tx.send(line.map(RunnerEvent::RawLine)).await.is_err() { break; },
                            None => return,
                        },
                        _ = tx.closed() => break,
                    }
                }
                cancel.cancel();
            };
            let wait = async {
                let exit = child.wait().await;
                let cleanup = match &exit {
                    Err(err) if err.code != ErrorCode::ProcessTimeout => Err(err.clone()),
                    _ => Ok(()),
                };
                cleaned.send_replace(Some(cleanup));
                exit
            };
            let (_, exit) = tokio::join!(drain, wait);
            let reason = active
                .lock()
                .await
                .remove(&id)
                .and_then(|process| process.reason);
            let end = exit.and_then(|exit| match reason {
                Some(AbortReason::UserCancel) => Err(AppError::new(
                    ErrorCode::CancelledByUser,
                    "Cancelled by user",
                )),
                Some(AbortReason::Timeout) => Err(AppError::new(
                    ErrorCode::ProcessTimeout,
                    "Process exceeded its timeout",
                )),
                Some(AbortReason::InterruptGuard) => Err(AppError::new(
                    ErrorCode::InterruptGuardTriggered,
                    crate::guard::GUARD_STOPPED,
                )),
                _ => Ok(RunnerEvent::Exited(exit)),
            });
            let _ = tx.send(end).await;
        });
        Ok(AgentEventStream { handle, events })
    }

    async fn abort(&self, handle: &ExecutionHandle, reason: AbortReason) -> Result<(), AppError> {
        let mut cleanup = {
            let mut active = self.active.lock().await;
            let process = active.get_mut(&handle.span_id).ok_or_else(|| {
                AppError::new(ErrorCode::RunNotActive, "No active process for this span")
            })?;
            if !matches!(
                process.reason,
                Some(AbortReason::UserCancel | AbortReason::InterruptGuard)
            ) {
                process.reason = Some(reason);
            }
            process.cancel.cancel();
            process.cleanup.clone()
        };
        // Do not wait on the pipe forwarder here: its bounded channel must
        // remain drainable while the caller awaits process-tree cleanup.
        let result = cleanup.wait_for(Option::is_some).await.map_err(|_| {
            AppError::new(ErrorCode::ProcessSpawnFailed, "Lost process cleanup status")
        })?;
        result.as_ref().cloned().unwrap_or_else(|| {
            Err(AppError::new(
                ErrorCode::ProcessSpawnFailed,
                "Missing process cleanup status",
            ))
        })
    }
}

fn check_layout(req: &AgentInvokeRequest) -> Result<bool, AppError> {
    let dir = req.prompt_file.parent().ok_or_else(invalid_layout)?;
    let base = dir.parent().ok_or_else(invalid_layout)?;
    let r = &req.resolved;
    canonical_prompt_in(&req.prompt_file, &req.span_id, r.program_kind, base)?;
    if req.cwd != dir.join("work")
        || !plain_path(&req.cwd)
        || !req.cwd.is_dir()
        || dunce::canonicalize(&req.cwd).ok().as_deref() != Some(&req.cwd)
    {
        return Err(invalid_layout());
    }
    let sandbox = req.profile == RunProfile::SandboxWrite;
    if sandbox
        || r.args.iter().any(|arg| {
            matches!(arg, ArgTemplate::Lit(text)
            if matches!(text.as_str(), "workspace-write" | "--sandbox=workspace-write" | "-sworkspace-write"))
        })
    {
        let temp = dunce::canonicalize(env::temp_dir()).map_err(|_| invalid_layout())?;
        if within(&req.cwd, &temp) {
            return Err(crate::sandbox::violation(
                "Sandbox cwd must be outside the temporary directory",
            ));
        }
        if !sandbox
            || r.executable != "codex"
            || base.file_name().is_none_or(|name| name != "sandbox-work")
            || !matches!(&r.prompt_delivery, PromptDelivery::Stdin { arg_marker: Some(marker) } if marker == "-")
            || !r.env.inherit
            || r.env
                .remove
                .iter()
                .chain(r.env.set.keys())
                .any(|key| sandbox_temp_key(key))
        {
            return Err(invalid_layout());
        }
    }
    Ok(sandbox)
}

fn invalid_layout() -> AppError {
    AppError::new(
        ErrorCode::UnsafeArgument,
        "Invalid span working directory or prompt file",
    )
}

pub type LocalCliRunner = LocalTransport;

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::{aliases::model::AliasConfig, ipc::dto::Role, runner::contract::RuntimeArgs};
    use std::{fs, path::Path};

    #[test]
    fn workspace_write_cannot_launch_in_temp_even_with_valid_argv() {
        let temp = tempfile::tempdir().assert_value();
        let outside = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).assert_value();
        let span_id = crate::ids::new_id();
        let layout = |base: &Path| {
            let span = dunce::canonicalize(base)
                .assert_value()
                .join("sandbox-work")
                .join(&span_id);
            let cwd = span.join("work");
            let prompt_file = span.join("prompt.txt");
            fs::create_dir_all(&cwd).assert_value();
            fs::write(&prompt_file, "").assert_value();
            (cwd, prompt_file)
        };
        let mut config: AliasConfig =
            serde_json::from_str(include_str!("../../../../config/model-aliases.json"))
                .assert_value();
        config.executables.get_mut("codex").assert_value().command = Some(
            env::current_exe()
                .assert_value()
                .to_string_lossy()
                .into_owned(),
        );
        let resolved = config
            .resolve_with_profile(Role::Codex, None, None, None, RunProfile::SandboxWrite)
            .assert_value()
            .0;
        let (cwd, prompt_file) = layout(temp.path());
        let mut req = AgentInvokeRequest {
            span_id: span_id.clone(),
            resolved,
            cwd,
            prompt_file,
            runtime: RuntimeArgs::default(),
            profile: RunProfile::SandboxWrite,
        };
        assert_eq!(
            check_layout(&req).err().assert_value().code,
            ErrorCode::SandboxViolation
        );
        req.profile = RunProfile::ReadOnlyChat;
        assert_eq!(
            check_layout(&req).err().assert_value().code,
            ErrorCode::SandboxViolation
        );
        req.profile = RunProfile::SandboxWrite;
        // Both cases use the exact argv, including the quotes in the TOML settings.
        let args =
            render_sandbox_args(&req.resolved.args, req.resolved.program_kind).assert_value();
        assert_eq!(
            args.iter()
                .any(|arg| arg == r#"windows.sandbox="elevated""#),
            cfg!(windows)
        );
        assert!(render_sandbox_args(&req.resolved.args, ProgramKind::Cmd).is_err());
        (req.cwd, req.prompt_file) = layout(outside.path());
        assert!(check_layout(&req).assert_value());
    }
}
