#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use std::path::Path;

use arrangement_studio::{
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::{dto::*, events::*},
    runner::contract::RunProfile,
};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{from_value, json, to_value};
use ts_rs::{Config, TS};

#[test]
fn export_bindings() -> Result<(), ts_rs::ExportError> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/ipc/bindings");
    // Tauri IPC serializes these integers as JSON numbers, not bigint values.
    let cfg = Config::new().with_out_dir(dir).with_large_int("number");

    <AppInfo>::export_all(&cfg)?;
    <Settings>::export_all(&cfg)?;
    <Project>::export_all(&cfg)?;
    <Page<FileEntry>>::export_all(&cfg)?;
    <SessionDetail>::export_all(&cfg)?;
    <RunStartRes>::export_all(&cfg)?;
    <TranscriptPageRes>::export_all(&cfg)?;
    <ArtifactContent>::export_all(&cfg)?;
    <AliasSnapshot>::export_all(&cfg)?;
    <CommandPreview>::export_all(&cfg)?;
    <CliStatus>::export_all(&cfg)?;
    <CliProbeResult>::export_all(&cfg)?;
    <NodeStatus>::export_all(&cfg)?;
    <AppMarkReadyReq>::export_all(&cfg)?;
    <SettingsUpdateReq>::export_all(&cfg)?;
    <ProjectRegisterReq>::export_all(&cfg)?;
    <ProjectUpdateReq>::export_all(&cfg)?;
    <ProjectUnregisterReq>::export_all(&cfg)?;
    <ProjectFilesReq>::export_all(&cfg)?;
    <SessionListReq>::export_all(&cfg)?;
    <SessionCreateReq>::export_all(&cfg)?;
    <SessionUpdateReq>::export_all(&cfg)?;
    <SessionDetailReq>::export_all(&cfg)?;
    <RunStartReq>::export_all(&cfg)?;
    <RunCancelReq>::export_all(&cfg)?;
    <TranscriptPageReq>::export_all(&cfg)?;
    <ArtifactReadReq>::export_all(&cfg)?;
    <AliasesPreviewReq>::export_all(&cfg)?;
    <CliProbeReq>::export_all(&cfg)?;
    <ConsentGetReq>::export_all(&cfg)?;
    <ConsentGrantReq>::export_all(&cfg)?;
    <ConsentRecord>::export_all(&cfg)?;
    <PolicyProfile>::export_all(&cfg)?;
    <PolicyUpdateReq>::export_all(&cfg)?;
    <CustomDriver>::export_all(&cfg)?;
    <DriverUpsertReq>::export_all(&cfg)?;
    <DriverDeleteReq>::export_all(&cfg)?;
    <DriverProbeReq>::export_all(&cfg)?;
    <DriverProbeResult>::export_all(&cfg)?;
    <PreflightReq>::export_all(&cfg)?;
    <PreflightReport>::export_all(&cfg)?;
    <WorkflowGetReq>::export_all(&cfg)?;
    <WorkflowSaveReq>::export_all(&cfg)?;
    <WorkflowCloneReq>::export_all(&cfg)?;
    <WorkflowDeleteReq>::export_all(&cfg)?;
    <BridgeTaskCancelReq>::export_all(&cfg)?;
    <EventEnvelope<NodeStatus>>::export_all(&cfg)?;
    <AgentEventPayload>::export_all(&cfg)?;
    <TranscriptTickPayload>::export_all(&cfg)?;
    <AliasesReloadedPayload>::export_all(&cfg)?;
    <AppError>::export_all(&cfg)?;
    <OrchTriagePreviewReq>::export_all(&cfg)?;
    <TriagePreview>::export_all(&cfg)?;
    <OrchStartReq>::export_all(&cfg)?;
    <OrchStartRes>::export_all(&cfg)?;
    <OrchGetReq>::export_all(&cfg)?;
    <EventEnvelope<OrchestrationRunView>>::export_all(&cfg)?;
    <OrchDecideReq>::export_all(&cfg)?;
    <OrchCancelReq>::export_all(&cfg)?;
    <OrchInterruptReq>::export_all(&cfg)?;
    <AuditLogQueryReq>::export_all(&cfg)?;
    <AuditLogQueryRes>::export_all(&cfg)?;
    <OrchExportReq>::export_all(&cfg)?;
    <OrchExportRes>::export_all(&cfg)?;
    <SpanToolEventsReq>::export_all(&cfg)?;
    <Page<SpanToolEvent>>::export_all(&cfg)?;
    <BoardSnapshotReq>::export_all(&cfg)?;
    <WorkBoardSnapshot>::export_all(&cfg)?;
    <SandboxArtifactReadReq>::export_all(&cfg)?;
    <BridgeIsoGcReq>::export_all(&cfg)?;
    <BridgeIsoGcReport>::export_all(&cfg)?;
    <BridgeTaskDiscardReq>::export_all(&cfg)?;
    <BridgeTaskDiscardReport>::export_all(&cfg)?;
    <BridgeTaskReq>::export_all(&cfg)?;
    <BridgeTaskInspect>::export_all(&cfg)?;
    <BridgeTaskDiff>::export_all(&cfg)?;
    <BridgeRoutePreviewReq>::export_all(&cfg)?;
    <BridgeRoutePreview>::export_all(&cfg)?;
    <BridgeTaskReviewReq>::export_all(&cfg)?;
    <BridgeLegacySyncPauseReq>::export_all(&cfg)?;
    <ProjectWriteLockStatusReq>::export_all(&cfg)?;
    <ProjectWriteLockStatus>::export_all(&cfg)?;
    <ProjectWorktreeListReq>::export_all(&cfg)?;
    <ProjectWorktreeDiscardReq>::export_all(&cfg)?;
    <ProjectWorktreeView>::export_all(&cfg)?;
    <SandboxMergeReq>::export_all(&cfg)?;
    <SandboxMergeRes>::export_all(&cfg)?;
    <BridgeTaskMergeReq>::export_all(&cfg)?;
    <PluginStatusView>::export_all(&cfg)?;
    <NodeCapabilities>::export_all(&cfg)?;
    <RemoteTaskReq>::export_all(&cfg)?;
    <RemoteTaskInspect>::export_all(&cfg)?;
    <RemoteTaskDiff>::export_all(&cfg)?;
    <RemoteTaskReviewReq>::export_all(&cfg)?;
    <RemoteTaskMergeReq>::export_all(&cfg)?;
    <RemoteTaskDiscardReq>::export_all(&cfg)?;
    <RemoteTaskDiscardReport>::export_all(&cfg)?;
    <RemoteTaskCancelReq>::export_all(&cfg)?;
    <RemoteRoutePreviewReq>::export_all(&cfg)?;
    <RemoteRoutePreview>::export_all(&cfg)?;
    <RemoteLegacySyncPauseReq>::export_all(&cfg)?;
    <RemoteIsoGcReq>::export_all(&cfg)?;
    <RemoteIsoGcReport>::export_all(&cfg)?;
    use arr_core::{devices::*, local_share::*};
    <DeviceView>::export_all(&cfg)?;
    <DeviceAddSshReq>::export_all(&cfg)?;
    <DevicePairLanReq>::export_all(&cfg)?;
    <DeviceRemoveReq>::export_all(&cfg)?;
    <LocalShareStatus>::export_all(&cfg)?;
    <LocalShareToggleReq>::export_all(&cfg)?;
    Ok(())
}

#[test]
fn frozen_commands_and_events() {
    let (_, handler) = include_str!("../src/lib.rs")
        .split_once("tauri::generate_handler![")
        .assert_value();
    let (handler, _) = handler.split_once("])").assert_value();
    let commands: Vec<_> = handler
        .split(',')
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(|path| path.rsplit("::").next().assert_value())
        .collect();
    assert_eq!(commands.len(), 77);
    assert_eq!(
        commands.join(" "),
        "app_info app_mark_ready settings_get settings_update project_list project_register \
         project_update project_unregister project_files session_list session_create session_update \
         session_detail run_start run_cancel transcript_page artifact_read aliases_snapshot \
         aliases_reload aliases_preview cli_status cli_probe consent_get consent_grant \
         policy_get policy_update driver_list driver_upsert driver_delete driver_probe preflight_check \
         workflow_list workflow_get workflow_save workflow_clone workflow_delete \
         plugin_list remote_task_inspect remote_task_diff remote_task_review remote_task_merge \
         remote_task_discard remote_task_cancel remote_route_preview remote_legacy_sync_pause remote_iso_gc \
         device_list device_add_ssh device_pair_lan device_remove local_share_status local_share_toggle \
         node_status bridge_task_cancel \
         orch_triage_preview orch_start orch_get orch_decide orch_cancel span_tool_events \
         board_snapshot sandbox_artifact_read bridge_iso_gc bridge_task_discard bridge_task_inspect \
         bridge_task_diff bridge_route_preview bridge_task_review bridge_legacy_sync_pause \
         orch_interrupt audit_logs_query orch_export_bundle \
         project_write_lock_status project_worktree_list project_worktree_discard \
         sandbox_merge_outputs bridge_task_merge"
    );

    let events = [
        RUN_SPAN,
        RUN_AGENT_EVENT,
        RUN_TRANSCRIPT_TICK,
        SESSION_CHANGED,
        ALIASES_RELOADED,
        CLI_STATUS,
        APP_ERROR,
        NODE_STATUS,
        ORCH_RUN,
    ];
    assert_eq!(
        events,
        [
            "run:span",
            "run:agent-event",
            "run:transcript-tick",
            "session:changed",
            "aliases:reloaded",
            "cli:status",
            "app:error",
            "node:status",
            "orch:run",
        ]
    );
    assert_eq!(
        include_str!("../../crates/arr-core/src/ipc/events.rs")
            .lines()
            .filter(|line| line.starts_with("pub const ") && line.contains(": &str = "))
            .count(),
        events.len()
    );
}

fn assert_enum<T: DeserializeOwned + Serialize + TS>(wire_values: &str) {
    let ts = wire_values
        .split_whitespace()
        .map(|value| format!("{value:?}"))
        .collect::<Vec<_>>()
        .join(" | ");
    assert_eq!(T::inline(&Config::new()), ts);
    for value in wire_values.split_whitespace() {
        let wire = json!(value);
        assert_eq!(
            to_value(from_value::<T>(wire.clone()).assert_value()).assert_value(),
            wire
        );
    }
}

#[test]
fn transport_ids_round_trip_as_open_strings() {
    assert_eq!(RunnerKind::inline(&Config::new()), "string");
    for name in ["local", "mac-bridge", "lab-node"] {
        let id: RunnerKind = from_value(json!(name)).assert_value();
        assert_eq!(id.as_str(), name);
        assert_eq!(to_value(id).assert_value(), json!(name));
    }
}

#[test]
fn frozen_wire_enums() {
    let codes = "NOT_IMPLEMENTED INVALID_ARGUMENT NOT_FOUND DB_ERROR CONFIG_NOT_FOUND CONFIG_INVALID \
        ROLE_UNKNOWN ALIAS_NOT_FOUND ALIAS_DISABLED ALIAS_NOT_ALLOWED_FOR_ROLE EFFORT_UNSUPPORTED \
        MODEL_UNVERIFIED CROSS_PROVIDER_FORBIDDEN NODE_UNAVAILABLE EXECUTABLE_NOT_FOUND UNSAFE_ARGUMENT \
        PROMPT_TOO_LARGE PROCESS_SPAWN_FAILED PROCESS_TIMEOUT PROCESS_EXIT_NONZERO AGY_PROXY_PRECONDITION \
        RUN_NOT_ACTIVE CANCELLED_BY_USER APP_RESTARTED PROJECT_PATH_INVALID PROJECT_ALREADY_REGISTERED \
        PATH_OUTSIDE_PROJECT FILE_TOO_LARGE EXECUTABLE_DISABLED LOCAL_ANTHROPIC_FORBIDDEN BRIDGE_UNAVAILABLE \
        BRIDGE_AUTH_FAILED BRIDGE_PROJECT_UNMAPPED BRIDGE_CONFIRM_REQUIRED BRIDGE_RESULT_UNKNOWN \
        BRIDGE_TASK_FAILED REMOTE_NODE_OFFLINE ORCH_INVALID_TRANSITION DECISION_STALE PLAN_OUTPUT_INVALID \
        SANDBOX_VIOLATION EXECUTION_MODE_FORBIDDEN INTERRUPT_GUARD_TRIGGERED PROJECT_WRITE_LOCKED \
        MERGE_CONFLICT";
    assert_eq!(codes.split_whitespace().count(), 45);
    assert_enum::<ErrorCode>(codes);
    assert_enum::<OrchestrationState>(
        "planning assign_tasks execution awaiting_decision reporting completed failed cancelled",
    );
    assert_enum::<InterruptScope>("whole_run subordinates_only");
    assert_enum::<TriageLevel>("L1 L2 L3");
    assert_enum::<RouteMode>("auto manual");
    assert_enum::<ExecutionMode>("sandbox plan_only");
    assert_enum::<WriteIsolationMode>("write_lock git_worktree");
    assert_enum::<StepPhase>("triage planning assign_tasks execution reporting");
    assert_enum::<StepKind>(
        "triage_review proposal r1_review synthesis r2_review card_revision execution r3_review summary",
    );
    assert_enum::<StepState>("pending running done failed skipped cancelled");
    assert_enum::<TaskCardStage>("issued r2_review r2_result dispatched");
    assert_enum::<R2Result>("passed returned skipped");
    assert_enum::<CardExecState>(
        "pending running reviewing passed fused accepted failed cancelled not_run",
    );
    assert_enum::<ReviewGate>("r1 r2 r3");
    assert_enum::<ReviewVerdict>("pass changes_requested blocking unparsed");
    assert_enum::<DecisionKind>(
        "d4_plan_dispute d4_taskcard_dispute r3_fuse step_failure plan_invalid app_restarted",
    );
    assert_enum::<DecisionState>("pending resolved superseded");
    assert_enum::<DecisionChoiceKind>("synthesize_with_dispute adopt_claude adopt_gemini force_dispatch revise_once authorize_extra_round accept_current replan retry_step resume stop");
    assert_enum::<RouteSource>("tier pin default");
    assert_enum::<DispatchKind>("fanout relay single");
    assert_enum::<GroupPattern>("idle serial parallel mixed");
    assert_enum::<BoardEventOrigin>("parser orchestrator");
    assert_enum::<IsoRefState>("held released gc_deleted kept_uncertain kept_unknown kept_moved");
    assert_enum::<TriageBand>("clear boundary");
    assert_enum::<ReviewSeverity>("blocking major minor");
    assert_enum::<SandboxChangeKind>("added modified deleted");
    assert_enum::<IsoRefOrigin>("recorded legacy_inventory");
    assert_enum::<BoardLaneRole>("controller claude gemini codex dispatcher");
    assert_enum::<BoardLaneState>("run wait done queue err unknown");
    assert_eq!(R3Limit::inline(&Config::new()), "1 | 2");
    for (limit, value) in [(R3Limit::One, 1), (R3Limit::Two, 2)] {
        assert_eq!(to_value(limit).assert_value(), json!(value));
        assert_eq!(from_value::<R3Limit>(json!(value)).assert_value(), limit);
    }
    assert!(from_value::<R3Limit>(json!(3)).is_err());
    assert_eq!(
        to_value(RunProfile::ReadOnlyChat).assert_value(),
        json!("readonly-chat")
    );
    assert_eq!(
        to_value(RunProfile::SandboxWrite).assert_value(),
        json!("sandbox-write")
    );
}

#[test]
fn m1_json_defaults_m2_fields_without_changing_omission_rules() {
    let settings: Settings = from_value(json!({
        "theme": "system", "sidebarCollapsed": false, "drawerWidth": 360,
    }))
    .assert_value();
    assert_eq!(
        to_value(settings).assert_value(),
        json!({
            "theme": "system", "sidebarCollapsed": false, "drawerWidth": 360,
            "debugDirectTarget": false,
            "review": {"master": true, "r1": true, "r2": true, "r3": true, "r3Limit": 2},
            "routeMode": "auto", "routePins": {}, "writeIsolation": "write_lock",
        })
    );
    let m1_patch = json!({"drawerWidth": 400});
    assert_eq!(
        to_value(from_value::<SettingsUpdateReq>(m1_patch.clone()).assert_value()).assert_value(),
        m1_patch,
    );

    let legacy = json!({
        "id": "t", "seq": 1, "userPrompt": "hello", "refs": [], "createdAt": 100,
        "replyText": null,
        "spans": [{
            "id": "s", "sessionId": "session", "turnId": "t", "parentSpanId": null,
            "role": "controller", "provider": "openai", "executable": "codex",
            "modelAlias": "sol", "cliModel": "model", "effort": "high", "execNode": "local-win",
            "runner": "local", "state": "queued", "queuedAt": 100, "startedAt": null,
            "endedAt": null, "exitCode": null, "errorCode": null, "errorMessage": null,
            "finalText": null, "transcriptLines": 0, "transcriptSha256": null,
            "parserCaps": {"file": false, "mcp": false, "skill": false, "usage": false, "duration": false},
            "remoteTaskId": null, "remoteState": null, "rev": 0,
        }],
    });
    let mut expected = legacy.clone();
    for key in ["replySpanId", "orchestration"] {
        expected[key] = serde_json::Value::Null;
    }
    for key in ["dispatchedAt", "usage", "step"] {
        expected["spans"][0][key] = serde_json::Value::Null;
    }
    assert_eq!(
        to_value(from_value::<TurnView>(legacy).assert_value()).assert_value(),
        expected
    );
}

#[test]
fn remote_event_uses_versioned_envelope_and_camel_case() {
    let event = EventEnvelope::new(AgentEventPayload {
        span_id: "span".into(),
        source_seq: 4,
        event: AgentEventDto::RemoteTask {
            task_id: "remote-task".into(),
            state: None,
        },
    });
    assert_eq!(
        to_value(&event).assert_value(),
        json!({
            "v": 1,
            "ts": event.ts,
            "data": {
                "spanId": "span",
                "sourceSeq": 4,
                "event": { "kind": "remoteTask", "taskId": "remote-task", "state": null }
            }
        })
    );
    assert_eq!(
        to_value(EventEnvelope::new(Vec::<NodeStatus>::new())).assert_value()["data"],
        json!([])
    );
}

#[test]
fn orch_event_carries_the_run_snapshot_in_the_existing_envelope() {
    let run = json!({
        "id": "run", "sessionId": "session", "turnId": "turn", "projectId": "project",
        "state": "planning", "resumeState": null, "mode": "auto", "execution": "plan_only",
        "writeIsolation": "write_lock",
        "triage": null, "route": [], "aliasesRevision": "rev",
        "review": {"master": true, "r1": true, "r2": true, "r3": true, "r3Limit": 2},
        "steps": [], "taskCards": [], "reviews": [], "decisions": [], "summarySpanId": null,
        "replanCount": 0, "createdAt": 1, "updatedAt": 2, "endedAt": null,
        "errorCode": null, "errorMessage": null, "rev": 3,
    });
    let event: OrchRunEvent = EventEnvelope::new(from_value(run.clone()).assert_value());
    assert_eq!(
        to_value(&event).assert_value(),
        json!({"v": 1, "ts": event.ts, "data": run})
    );
}

#[test]
fn project_bridge_patch_distinguishes_omission_from_null() {
    for (wire, expected) in [
        (json!({ "id": "project" }), BridgeProjectPatch::Unchanged),
        (
            json!({ "id": "project", "bridgeProjectId": null }),
            BridgeProjectPatch::Clear,
        ),
        (
            json!({ "id": "project", "bridgeProjectId": "bridge-id" }),
            BridgeProjectPatch::Set("bridge-id".into()),
        ),
    ] {
        let req: ProjectUpdateReq = from_value(wire.clone()).assert_value();
        assert_eq!(req.bridge_project_id, expected);
        assert_eq!(to_value(req).assert_value(), wire);
    }
}

#[test]
fn default_preview_and_transcript_eof_match_ipc() {
    for (wire, expected) in [
        (
            json!({ "projectId": "project", "relPath": "example.txt" }),
            None,
        ),
        (
            json!({ "projectId": "project", "relPath": "example.txt", "maxPreviewBytes": 4 }),
            Some(4),
        ),
    ] {
        let req: ArtifactReadReq = from_value(wire.clone()).assert_value();
        assert_eq!(req.max_preview_bytes, expected);
        assert_eq!(to_value(req).assert_value(), wire);
    }
    assert_eq!(ARTIFACT_TEXT_PREVIEW_MAX, 2_097_152);
    assert_eq!(ARTIFACT_IMAGE_INLINE_MAX, 8_388_608);

    let page = TranscriptPageRes {
        lines: Vec::new(),
        last_seq: 12,
        eof: true,
    };
    assert_eq!(
        to_value(page).assert_value(),
        json!({ "lines": [], "lastSeq": 12, "eof": true })
    );
}

#[test]
fn pagination_requests_require_limits() {
    assert!(from_value::<ProjectFilesReq>(json!({ "projectId": "project" })).is_err());
    assert!(from_value::<TranscriptPageReq>(json!({ "spanId": "span" })).is_err());
    assert!(from_value::<SpanToolEventsReq>(json!({ "spanId": "span" })).is_err());
    assert!(from_value::<BoardSnapshotReq>(json!({ "onlyWaiting": false })).is_err());
    assert_eq!(
        from_value::<ProjectFilesReq>(json!({ "projectId": "project", "limit": 200 }))
            .assert_value()
            .limit,
        PROJECT_FILES_PAGE_MAX
    );
    assert_eq!(
        from_value::<TranscriptPageReq>(json!({ "spanId": "span", "limit": 2000 }))
            .assert_value()
            .limit,
        TRANSCRIPT_PAGE_MAX
    );
}

#[test]
fn errors_have_stable_codes_and_optional_detail() {
    assert_eq!(
        to_value(AppError::not_implemented("node_status")).assert_value(),
        json!({
            "code": "NOT_IMPLEMENTED",
            "message": "node_status is not implemented",
            "retryable": false
        })
    );
    assert_eq!(
        to_value(ErrorCode::ProcessExitNonZero).assert_value(),
        "PROCESS_EXIT_NONZERO"
    );
    assert_eq!(
        to_value(ErrorCode::LocalAnthropicForbidden).assert_value(),
        "LOCAL_ANTHROPIC_FORBIDDEN"
    );
}

#[test]
fn generated_ids_are_uuid_v7() {
    let id = uuid::Uuid::parse_str(&new_id()).assert_value();
    assert_eq!(id.get_version_num(), 7);
}
