#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use std::{
    fs,
    io::{self, BufRead, Write},
    path::Path,
};

use arr_cnp::{
    execution::{AbortReason, AgentEvent, RawLine, RunnerEvent},
    rpc::{
        method, CnpError, CnpNotification, CnpOutcome, CnpRequest, CnpResponse, InvocationEvent,
        PluginManifest, JSON_RPC_VERSION, PROTOCOL_VERSION,
    },
    types::*,
    RunnerKind,
};
use arr_kernel::runner::contract::{
    AgentInvokeRequest, EnvPlan, ExecutionHandle, ParserId, ProgramKind, PromptDelivery,
    ResolvedInvocation, RunProfile, RuntimeArgs,
};
use arr_kernel::{ids::new_id, paths::AppPaths, runner::local_only, transport::SidecarManager};
use ring::{
    digest,
    signature::{Ed25519KeyPair, KeyPair},
};
use serde_json::{json, Value};
use std::time::Duration;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::args().any(|arg| arg == "--mock-sidecar") {
        return Ok(mock()?);
    }
    integration().await
}

async fn integration() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let paths = paths(dir.path());
    let mut registry = local_only();
    let unavailable = SidecarManager::discover(&paths, &mut registry);
    assert!(registry.contains("local"));
    assert_eq!(
        unavailable
            .list(["fixture"])
            .first()
            .map(|plugin| &plugin.state),
        Some(&PluginState::NotInstalled)
    );
    assert!(registry.remote_ext("fixture").is_err());

    let root = paths.data_dir.join("plugins");
    let plugin = root.join("fixture");
    let broken = root.join("broken");
    fs::create_dir_all(&plugin)?;
    fs::create_dir_all(&broken)?;
    fs::write(broken.join("manifest.json"), "{")?;
    let entry = format!("fixture{}", std::env::consts::EXE_SUFFIX);
    let binary = plugin.join(&entry);
    fs::copy(std::env::current_exe()?, &binary)?;
    registry = registry.with_exec(fake_exec::fixtures(Some(fs::canonicalize(&binary)?)));
    let mut manifest = PluginManifest {
        id: "fixture".into(),
        name: "Mock sidecar".into(),
        version: "1.0.0".into(),
        protocol_version: PROTOCOL_VERSION.into(),
        protocols: vec![PROTOCOL_VERSION.into()],
        // Package release numbers must not gate a compatible CNP sidecar.
        min_core_version: "9.9.0".into(),
        entrypoint: entry,
        args: vec!["--mock-sidecar".into()],
        transports: vec!["test-node".into()],
        capabilities: TransportCapabilities {
            invoke: true,
            abort: true,
            remote_jobs: method::REMOTE_JOBS
                .iter()
                .map(|method| (*method).into())
                .collect(),
        },
        sha256: None,
        signature: None,
    };
    let key = Ed25519KeyPair::from_seed_unchecked(&[9; 32])
        .map_err(|_| io::Error::other("invalid seed"))?;
    let binary_hash = digest::digest(&digest::SHA256, &fs::read(&binary)?);
    let signature = key.sign(&manifest.signing_payload(binary_hash.as_ref())?);
    manifest.signature = Some(hex::encode(signature));
    fs::write(plugin.join("manifest.json"), serde_json::to_vec(&manifest)?)?;

    let mut rejected = SidecarManager::default();
    rejected.scan(&root, false, &[], &paths, &mut registry);
    assert!(rejected
        .list(["test-node"])
        .iter()
        .all(|status| status.state == PluginState::Failed));
    assert!(!registry.contains("test-node"));

    let mut manager = SidecarManager::default();
    manager.scan(
        &root,
        false,
        &[key.public_key().as_ref().to_vec()],
        &paths,
        &mut registry,
    );
    let statuses = manager.list(["test-node", "missing"]);
    assert_eq!(
        statuses
            .iter()
            .map(|status| &status.state)
            .collect::<Vec<_>>(),
        [
            &PluginState::Failed,
            &PluginState::Loaded,
            &PluginState::NotInstalled
        ]
    );

    let transport = registry.get("test-node")?;
    assert_eq!(transport.id(), "test-node");
    assert_eq!(transport.display_name(), "Mock sidecar");
    assert_eq!(
        transport.health_check().await?[0].runner.as_str(),
        "test-node"
    );

    let remote = registry.remote_ext("test-node")?;
    let task = RemoteJobReq {
        task_id: "ours".into(),
    };
    assert_eq!(remote.inspect(task.clone()).await?.task.task_id, "ours");
    assert_eq!(
        remote.diff(task).await?.patch.as_deref(),
        Some("fixture patch")
    );
    assert_eq!(
        remote
            .review(RemoteJobReviewReq {
                task_id: "ours".into(),
                decision: RemoteReviewDecision::Approve,
                reason: None,
                confirmed: true,
            })
            .await?
            .state,
        "approved"
    );
    assert_eq!(
        remote
            .merge(RemoteJobMergeReq {
                task_id: "ours".into(),
                confirmed: true
            })
            .await?
            .state,
        "merged"
    );
    assert_eq!(
        remote
            .discard(RemoteJobDiscardReq {
                confirmed: true,
                targets: vec![]
            })
            .await?
            .discarded,
        ["ours"]
    );
    assert_eq!(
        remote
            .iso_gc(RemoteIsoGcReq {
                dry_run: true,
                confirm_legacy: None
            })
            .await?
            .scanned_projects,
        1
    );
    assert_eq!(
        remote
            .route_preview(RemoteRoutePreviewReq {
                project_id: "project".into(),
                agent: None,
                node: None
            })
            .await?
            .selected_node_id
            .as_deref(),
        Some("node-1")
    );
    remote
        .cancel(RemoteJobCancelReq {
            span_id: "persisted-span".into(),
        })
        .await?;

    for reason in [AbortReason::UserCancel, AbortReason::InterruptGuard] {
        let span_id = new_id();
        let request = invocation(dir.path(), span_id.clone());
        let mut events = transport.invoke(request).await?;
        let message = tokio::time::timeout(Duration::from_secs(5), events.events.recv())
            .await?
            .ok_or_else(|| io::Error::other("missing streamed event"))??;
        assert!(
            matches!(message, RunnerEvent::Parsed { events, .. } if matches!(&events[..], [AgentEvent::TextDelta { text }] if text == "ready"))
        );
        transport
            .abort(&ExecutionHandle { span_id }, reason)
            .await?;
        let result = tokio::time::timeout(Duration::from_secs(5), events.events.recv())
            .await?
            .ok_or_else(|| io::Error::other("missing abort receipt"))?;
        let error = result
            .err()
            .ok_or_else(|| io::Error::other("aborted invocation succeeded"))?;
        let expected = match reason {
            AbortReason::UserCancel => arr_cnp::error::ErrorCode::CancelledByUser,
            AbortReason::InterruptGuard => arr_cnp::error::ErrorCode::InterruptGuardTriggered,
            _ => unreachable!(),
        };
        assert_eq!(error.code, expected);
    }
    let mut invocation = transport
        .invoke(invocation(dir.path(), "remote-approval".into()))
        .await?;
    let error = tokio::time::timeout(Duration::from_secs(5), invocation.events.recv())
        .await?
        .and_then(Result::err)
        .ok_or_else(|| io::Error::other("expected a remote approval error"))?;
    assert_eq!(error.code, arr_cnp::error::ErrorCode::ConfirmationRequired);
    let detail = error
        .detail
        .ok_or_else(|| io::Error::other("lost remote approval reason"))?;
    assert_eq!(detail["reason"], "remote_redispatch");
    assert!(detail["digest"].is_null());
    Ok(())
}

fn paths(root: &Path) -> AppPaths {
    AppPaths {
        data_dir: root.to_owned(),
        db_path: root.join("test.db"),
        log_dir: root.join("logs"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("work"),
    }
}

fn invocation(root: &Path, span_id: String) -> AgentInvokeRequest {
    AgentInvokeRequest {
        span_id,
        cwd: root.to_owned(),
        prompt_file: root.join("prompt.txt"),
        runtime: RuntimeArgs::default(),
        profile: RunProfile::ReadOnlyChat,
        resolved: ResolvedInvocation {
            role: Role::Controller,
            provider: "fixture".into(),
            alias: "fixture".into(),
            effort: Effort::Medium,
            cli_model: "model".into(),
            executable: "driver".into(),
            runner: RunnerKind::from("test-node"),
            node: "node-1".into(),
            program: Default::default(),
            program_kind: ProgramKind::Other,
            args: vec![],
            prompt_delivery: PromptDelivery::FileRef,
            prompt_suffix: None,
            env: EnvPlan {
                inherit: false,
                remove: vec![],
                set: Default::default(),
            },
            timeout: Duration::from_secs(5),
            parser: ParserId::TransportEvents,
            aliases_revision: "fixture".into(),
        },
    }
}

fn mock() -> io::Result<()> {
    let mut running = None;
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let request: CnpRequest = serde_json::from_str(&line?).map_err(io::Error::other)?;
        if request.jsonrpc != JSON_RPC_VERSION || request.params["transportId"] != "test-node" {
            return Err(io::Error::other("invalid CNP request"));
        }
        let input = &request.params["request"];
        let summary = |state| json!({ "taskId":"ours", "state": state });
        let value = match request.method.as_str() {
            method::HEALTH => json!([{
                "id":"node-1", "display":"Mock", "runner":"test-node", "enabled":true,
                "online":true, "agents":[], "providers":[], "runningSpans":0,
            }]),
            method::INSPECT if input["taskId"] == "ours" => json!({
                "task":summary("running"), "recentEvents":[], "eventsHasMore":false,
            }),
            method::DIFF => json!({ "patch":"fixture patch", "truncated":false }),
            method::REVIEW if input["confirmed"] == true => summary("approved"),
            method::MERGE if input["confirmed"] == true => summary("merged"),
            method::DISCARD if input["confirmed"] == true => {
                json!({ "discarded":["ours"], "skipped":[], "errors":[] })
            }
            method::ISO_GC if input["dryRun"] == true => {
                json!({ "scannedProjects":1, "deleted":[], "kept":[], "legacy":[], "errors":[] })
            }
            method::ROUTE_PREVIEW => json!({ "selectedNodeId":"node-1", "candidates":[] }),
            method::CANCEL if input["spanId"] == "persisted-span" => Value::Null,
            method::INVOKE if input["span_id"] == "remote-approval" => {
                send(
                    &mut out,
                    &CnpResponse {
                        jsonrpc: JSON_RPC_VERSION.into(),
                        id: request.id,
                        outcome: CnpOutcome::Failure {
                            error: arr_cnp::rpc::remote_redispatch_required("Approve remotely")
                                .into(),
                        },
                    },
                )?;
                continue;
            }
            method::INVOKE => {
                running = Some((request.id, input["span_id"].clone()));
                send(
                    &mut out,
                    &CnpNotification {
                        jsonrpc: JSON_RPC_VERSION.into(),
                        method: method::EVENT.into(),
                        params: serde_json::to_value(InvocationEvent {
                            request_id: request.id,
                            event: RunnerEvent::Parsed {
                                raw: RawLine {
                                    stream: TranscriptStream::Stdout,
                                    bytes: b"ready\n".to_vec(),
                                    received_at: 1,
                                },
                                events: vec![AgentEvent::TextDelta {
                                    text: "ready".into(),
                                }],
                            },
                        })
                        .map_err(io::Error::other)?,
                    },
                )?;
                continue;
            }
            method::ABORT => {
                let (id, span) = running
                    .take()
                    .ok_or_else(|| io::Error::other("nothing is running"))?;
                assert_eq!(span, input["spanId"]);
                let code = match input["reason"].as_str() {
                    Some("UserCancel") => arr_cnp::error::ErrorCode::CancelledByUser,
                    Some("InterruptGuard") => arr_cnp::error::ErrorCode::InterruptGuardTriggered,
                    _ => return Err(io::Error::other("unexpected abort reason")),
                };
                let error: CnpError = arr_cnp::error::AppError::new(code, "aborted").into();
                send(
                    &mut out,
                    &CnpResponse {
                        jsonrpc: JSON_RPC_VERSION.into(),
                        id,
                        outcome: CnpOutcome::Failure { error },
                    },
                )?;
                Value::Null
            }
            name => return Err(io::Error::other(format!("unexpected {name}"))),
        };
        send(
            &mut out,
            &CnpResponse {
                jsonrpc: JSON_RPC_VERSION.into(),
                id: request.id,
                outcome: CnpOutcome::Success { result: value },
            },
        )?;
    }
    Ok(())
}

fn send(out: &mut impl Write, value: &impl serde::Serialize) -> io::Result<()> {
    serde_json::to_writer(&mut *out, value).map_err(io::Error::other)?;
    writeln!(out)?;
    out.flush()
}
