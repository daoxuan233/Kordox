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
fn eval_report_reads_the_evaluator_metrics_wire_shape() -> Result<(), Box<dyn std::error::Error>> {
    let trace = kordox_eval::validate(include_bytes!(
        "../../crates/arr-kernel/tests/fixtures/legacy/golden/trace.jsonl"
    ))?;
    let report = json!({"a":trace.metrics(), "b":trace.metrics()});
    let root = tempfile::tempdir()?;
    let dir = root.path().join("eval-reports");
    std::fs::create_dir(&dir)?;
    std::fs::write(dir.join("latest.json"), serde_json::to_vec_pretty(&report)?)?;
    let view = arr_kernel::ipc::eval::eval_report_read(root.path(), EvalReportReadReq::default())?;
    assert_eq!(to_value(view.a)?, report["a"]);
    assert_eq!(to_value(view.b)?, report["b"]);
    Ok(())
}

#[test]
fn budget_wire_safe_integers() -> Result<(), serde_json::Error> {
    let options = |raw: &str| {
        serde_json::from_str::<OrchDecideOptions>(&format!(r#"{{"newMaxTokens":{raw}}}"#))
    };
    let budget =
        |raw: &str| serde_json::from_str::<RunBudgetReq>(&format!(r#"{{"maxTokens":{raw}}}"#));
    for (raw, n) in [
        ("2", 2),
        ("2.0", 2),
        ("2e0", 2),
        ("-0", 0),
        ("9007199254740991.0", 9_007_199_254_740_991),
    ] {
        assert_eq!(options(raw)?.new_max_tokens, Some(n));
        assert_eq!(budget(raw)?.max_tokens, n);
    }
    for raw in ["-1", "0.5", "9007199254740992", "null", r#""2""#] {
        assert!(options(raw).is_err(), "{raw}");
        assert!(budget(raw).is_err(), "{raw}");
    }
    assert!(from_value::<RunBudgetReq>(json!({"maxTokens":2,"extra":true})).is_err());
    assert_eq!(
        from_value::<OrchDecideOptions>(json!({}))?.new_max_tokens,
        None
    );
    Ok(())
}

#[test]
fn export_bindings() -> Result<(), ts_rs::ExportError> {
    let dir = std::env::var_os("TS_RS_EXPORT_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/ipc/bindings"));
    // Tauri IPC serializes these integers as JSON numbers, not bigint values.
    let cfg = Config::new().with_out_dir(dir).with_large_int("number");

    <AppInfo>::export_all(&cfg)?;
    <arr_kernel::runner::contract::FailureClass>::export_all(&cfg)?;
    <DecisionStaleDetail>::export_all(&cfg)?;
    <Settings>::export_all(&cfg)?;
    <EvidenceReportGetRes>::export_all(&cfg)?;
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
    <arr_kernel::aliases::model::ContextConfig>::export_all(&cfg)?;
    <DriverUpsertReq>::export_all(&cfg)?;
    <DriverDeleteReq>::export_all(&cfg)?;
    <DriverProbeReq>::export_all(&cfg)?;
    <DriverProbeResult>::export_all(&cfg)?;
    <WorkflowSlot>::export_all(&cfg)?;
    <ExecutionSeat>::export_all(&cfg)?;
    <ExeCaps>::export_all(&cfg)?;
    <LaunchKind>::export_all(&cfg)?;
    <ModelFamilyKey>::export_all(&cfg)?;
    <RouteAdjustment>::export_all(&cfg)?;
    <ExeCapsList>::export_all(&cfg)?;
    <ExeCapsProbeReqTs>::export_all(&cfg)?;
    <SlotSeatsSetReq>::export_all(&cfg)?;
    <SlotSeatsView>::export_all(&cfg)?;
    <SeatNetworkSetReq>::export_all(&cfg)?;
    <SeatNetworkView>::export_all(&cfg)?;
    <SmdpIndependenceEvent>::export_all(&cfg)?;
    <SmdpConfig>::export_all(&cfg)?;
    <WorkflowTemplateDocument>::export_all(&cfg)?;
    <VerifyProfileGetReq>::export_all(&cfg)?;
    <VerifyProfileView>::export_all(&cfg)?;
    <HarnessDecisionReq>::export_all(&cfg)?;
    <CardVerificationsListReq>::export_all(&cfg)?;
    <CardVerificationView>::export_all(&cfg)?;
    <CardVerifyOverrideReq>::export_all(&cfg)?;
    <HarvestFindingsListReq>::export_all(&cfg)?;
    <HarvestFindingView>::export_all(&cfg)?;
    <CardWorktreesListReq>::export_all(&cfg)?;
    <CardWorktreeView>::export_all(&cfg)?;
    <PreflightReq>::export_all(&cfg)?;
    <PreflightReport>::export_all(&cfg)?;
    <WorkflowGetReq>::export_all(&cfg)?;
    <WorkflowSaveReq>::export_all(&cfg)?;
    <WorkflowCloneReq>::export_all(&cfg)?;
    <WorkflowDeleteReq>::export_all(&cfg)?;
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
    <RunBudgetReq>::export_all(&cfg)?;
    <OrchCancelReq>::export_all(&cfg)?;
    <OrchInterruptReq>::export_all(&cfg)?;
    <AuditLogQueryReq>::export_all(&cfg)?;
    <AuditLogQueryRes>::export_all(&cfg)?;
    <ApprovalAuditListReq>::export_all(&cfg)?;
    <ApprovalAuditRecord>::export_all(&cfg)?;
    <AuditChainReport>::export_all(&cfg)?;
    <OrchExportReq>::export_all(&cfg)?;
    <OrchExportRes>::export_all(&cfg)?;
    <SpanToolEventsReq>::export_all(&cfg)?;
    <Page<SpanToolEvent>>::export_all(&cfg)?;
    <BoardSnapshotReq>::export_all(&cfg)?;
    <WorkBoardSnapshot>::export_all(&cfg)?;
    <SandboxArtifactReadReq>::export_all(&cfg)?;
    <ProjectWriteLockStatusReq>::export_all(&cfg)?;
    <ProjectWriteLockStatus>::export_all(&cfg)?;
    <ProjectWorktreeListReq>::export_all(&cfg)?;
    <ProjectWorktreeDiscardReq>::export_all(&cfg)?;
    <ProjectWorktreeView>::export_all(&cfg)?;
    <SandboxMergeReq>::export_all(&cfg)?;
    <SandboxMergeRes>::export_all(&cfg)?;
    <SandboxMergePreviewReq>::export_all(&cfg)?;
    <SandboxMergePreviewRes>::export_all(&cfg)?;
    <SandboxMergeRecoverReq>::export_all(&cfg)?;
    <MergeRollbackReq>::export_all(&cfg)?;
    <MergeQueueGetReq>::export_all(&cfg)?;
    <MergeQueueApplyReq>::export_all(&cfg)?;
    <MergeQueueView>::export_all(&cfg)?;
    <RaceStartReq>::export_all(&cfg)?;
    <RaceScheduleListReq>::export_all(&cfg)?;
    <RaceScheduleUpsertReq>::export_all(&cfg)?;
    <RaceScheduleConsentReq>::export_all(&cfg)?;
    <RaceScheduleSetStateReq>::export_all(&cfg)?;
    <RaceScheduleFiresReq>::export_all(&cfg)?;
    <RaceStarted>::export_all(&cfg)?;
    <RaceScheduleView>::export_all(&cfg)?;
    <RaceScheduleFiresRes>::export_all(&cfg)?;
    <RoutingSuggestionAcceptReq>::export_all(&cfg)?;
    <RoutingSuggestionAccepted>::export_all(&cfg)?;
    use arr_kernel::orchestrator::events::race_report::*;
    <RaceReportGetReq>::export_all(&cfg)?;
    <RaceReportGetResult>::export_all(&cfg)?;
    <RaceWeeklyGetReq>::export_all(&cfg)?;
    <RaceWeeklyDto>::export_all(&cfg)?;
    <MemoryCandidatesListReq>::export_all(&cfg)?;
    <MemoryCandidatesPage>::export_all(&cfg)?;
    <MemoryCandidateResolveReq>::export_all(&cfg)?;
    <MemoryResolveReceipt>::export_all(&cfg)?;
    arrangement_studio::hard_check::AstGrepProbeView::export_all(&cfg)?;
    <MemoryItemsListReq>::export_all(&cfg)?;
    <MemoryItemsPage>::export_all(&cfg)?;
    <MemoryItemReq>::export_all(&cfg)?;
    <MemoryRetireSuggestionsReq>::export_all(&cfg)?;
    <MemoryRetireReceipt>::export_all(&cfg)?;
    <MergeBatchReceipt>::export_all(&cfg)?;
    <MergeReceiptView>::export_all(&cfg)?;
    <PluginStatusView>::export_all(&cfg)?;
    <NodeCapabilities>::export_all(&cfg)?;
    <RemoteJobReq>::export_all(&cfg)?;
    <RemoteJobInspect>::export_all(&cfg)?;
    <RemoteJobDiff>::export_all(&cfg)?;
    <RemoteJobReviewReq>::export_all(&cfg)?;
    <RemoteJobMergeReq>::export_all(&cfg)?;
    <RemoteJobDiscardReq>::export_all(&cfg)?;
    <RemoteJobDiscardReport>::export_all(&cfg)?;
    <RemoteJobCancelReq>::export_all(&cfg)?;
    <RemoteRoutePreviewReq>::export_all(&cfg)?;
    <RemoteRoutePreview>::export_all(&cfg)?;
    <RemoteIsoGcReq>::export_all(&cfg)?;
    <RemoteIsoGcReport>::export_all(&cfg)?;
    <LegacyRefsPreviewReq>::export_all(&cfg)?;
    <LegacyRefPreview>::export_all(&cfg)?;
    <LegacyRefsCleanupReq>::export_all(&cfg)?;
    <LegacyRefsCleanupReport>::export_all(&cfg)?;
    use arr_kernel::devices::*;
    use arrangement_studio::local_share::*;
    <DeviceView>::export_all(&cfg)?;
    <DeviceAddSshReq>::export_all(&cfg)?;
    <DevicePairLanReq>::export_all(&cfg)?;
    <DeviceRemoveReq>::export_all(&cfg)?;
    <LocalShareStatus>::export_all(&cfg)?;
    <LocalShareToggleReq>::export_all(&cfg)?;
    <CompanionStatus>::export_all(&cfg)?;
    <CompanionGatewaySetReq>::export_all(&cfg)?;
    <CompanionSettingsSetReq>::export_all(&cfg)?;
    <CompanionPairBeginRes>::export_all(&cfg)?;
    <CompanionPairConfirmReq>::export_all(&cfg)?;
    <CompanionDeviceUpdateReq>::export_all(&cfg)?;
    <CompanionRevokeReq>::export_all(&cfg)?;
    <CompanionSessionInfo>::export_all(&cfg)?;
    <InboxListReq>::export_all(&cfg)?;
    <InboxListResult>::export_all(&cfg)?;
    <OrchWaitAndResumeReq>::export_all(&cfg)?;
    <RunEventsPageReq>::export_all(&cfg)?;
    <RunEventsPageRes>::export_all(&cfg)?;
    <EvalReportReadReq>::export_all(&cfg)?;
    <EvalReportView>::export_all(&cfg)?;
    Ok(())
}

#[cfg(feature = "mod-drivers")]
#[path = "../../crates/arr-drivers/tests/fixtures/mcp_cli.rs"]
mod mcp_cli;

#[cfg(feature = "mod-drivers")]
#[tokio::test]
async fn exe_caps_probe_mcp_uses_one_guarded_row_and_replay_key(
) -> Result<(), Box<dyn std::error::Error>> {
    use arr_kernel::{
        approval::guard::desktop_owner, paths::AppPaths, runner::local_with_exec, storage::Storage,
    };
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let db = Storage::init(&AppPaths {
        data_dir: root.into(),
        db_path: root.join("ledger.db"),
        config_dir: root.into(),
        aliases_path: root.join("aliases.json"),
        log_dir: root.into(),
        temp_dir: root.into(),
        sandbox_work_dir: root.into(),
    })?;
    let mut base: arr_kernel::aliases::model::AliasConfig =
        serde_json::from_str(include_str!("../../config/model-aliases.e2e.json"))?;
    base.context.mcp.max_response_bytes = 4096;
    let spec: DriverSpec = from_value(json!({
        "id":"fixture", "displayName":"Fixture", "defaultModel":"sample",
        "command":std::env::current_exe()?,
        "mcpInjection":{"configFlag":"--mcp-config","serverName":"kordox"},
        "invoke":{"baseArgs":[], "promptDelivery":{"mode":"stdin"}, "outputParser":"plain-text"},
        "profiles":{"readonly":{"extraArgs":[]}}
    }))?;
    db.upsert_custom_driver(spec, true).await?;
    assert!(!db
        .exe_caps_inventory(&base)
        .await?
        .iter()
        .find(|e| e.executable_id == "fixture")
        .ok_or("missing declaration")?
        .caps
        .mcp_verified());
    let wire =
        json!({"requestId":new_id(),"executableId":"fixture","deviceId":"local","aliasId":null});
    assert_eq!(
        to_value(from_value::<ExeCapsProbeReq>(wire.clone())?)?,
        wire
    );
    let mut mcp = wire.clone();
    mcp["kind"] = json!("probe:mcp");
    let req: ExeCapsProbeReq = from_value(mcp.clone())?;
    assert_eq!(to_value(&req)?, mcp);
    mcp["kind"] = json!("unknown");
    assert!(from_value::<ExeCapsProbeReq>(mcp).is_err());
    let runners = local_with_exec(mcp_cli::services("both"));
    for _ in 0..2 {
        let row = db
            .exe_caps_probe_with_mcp(
                desktop_owner(),
                req.clone(),
                &base,
                &runners,
                Some(mcp_cli::binary()?),
                arr_drivers::runner::probe::mcp_probe,
            )
            .await?;
        assert!(row.caps.mcp_verified());
        assert!(!row.caps.can_edit("local"));
    }
    let audit = db.list_approval_audit(Default::default(), None, 2).await?;
    assert_eq!(audit[0].entry.outcome, "replayed");
    assert_eq!(audit[1].entry.action, "drivers.probe");
    assert_eq!(audit[1].entry.tier, "t1");
    assert_eq!(audit[1].entry.outcome, "succeeded");
    assert_eq!(
        db.exe_caps_probe(desktop_owner(), from_value(wire)?, &base, &runners)
            .await
            .err()
            .map(|e| e.code),
        Some(ErrorCode::IdempotencyConflict)
    );
    let mut next = req;
    next.request_id = new_id();
    let negative = local_with_exec(mcp_cli::services("token-only"));
    db.exe_caps_probe_with_mcp(
        desktop_owner(),
        next,
        &base,
        &negative,
        Some(mcp_cli::binary()?),
        arr_drivers::runner::probe::mcp_probe,
    )
    .await?;
    let rows = db.exe_caps_list().await?;
    assert_eq!(rows.len(), 1);
    assert!(rows[0].caps.supports_mcp.verified.is_none());
    Ok(())
}

#[test]
fn enabled_modules_match_registration() {
    let expected: Vec<_> = [
        ("drivers", cfg!(feature = "mod-drivers")),
        ("isolation", cfg!(feature = "mod-isolation")),
        ("gates", cfg!(feature = "mod-gates")),
        ("context", cfg!(feature = "mod-context")),
        ("smdp", cfg!(feature = "mod-smdp")),
        ("companion", cfg!(feature = "mod-companion")),
        ("merge-queue", true),
        ("evidence", true),
        ("race", true),
        ("memory", cfg!(feature = "mod-memory")),
        ("host-hard-check", cfg!(feature = "mod-sandbox")),
    ]
    .into_iter()
    .filter_map(|(name, enabled)| enabled.then_some(name))
    .collect();
    assert_eq!(arrangement_studio::enabled_modules(), expected);
}

#[cfg(feature = "mod-smdp")]
#[test]
fn smdp_sanitized_materialization_preserves_only_original_diff_identity(
) -> Result<(), Box<dyn std::error::Error>> {
    use arr_kernel_api::{context::*, HookCtx, HookOutcome};
    use arr_mod_smdp::SmdpModule;
    let dir = tempfile::tempdir()?;
    let root = dunce::canonicalize(dir.path())?;
    let store = arr_mod_context::BundleStore::new(&root, MIN_CHUNK_BYTES);
    let identities = vec![
        "AuthorSeat".to_owned(),
        "Acme-Model".into(),
        "sid-1234".into(),
    ];
    let HookOutcome::Amend(data) = SmdpModule::amend(HookCtx::BeforeReviewPrompt {
        run_id: "r",
        prompt: "Review AuthorSeat Acme-Model sid-1234",
        identities: &identities,
        prereg: false,
        structured: false,
        layers: &[SmdpLayer::L0],
    }) else {
        return Err("no amendment".into());
    };
    let original = b"+ Acme-Model\n".repeat(4096);
    let name = "diff 原文未脱敏-1.patch";
    let assembled = store.assemble(AssembleRequest {
        budget: ContextBudget {
            window_tokens: 32768,
            delivery_max_bytes: 1024,
            audience: ContextAudience::ReviewerSanitized,
        },
        task: data["task"].as_str().ok_or("no task")?.into(),
        materials: vec![
            ContextMaterial {
                path: "AuthorSeat.md".into(),
                kind: EntryKind::Doc,
                bytes: b"sid-1234".to_vec(),
                author: Some("AuthorSeat".into()),
                conversation: true,
            },
            ContextMaterial {
                path: name.into(),
                kind: EntryKind::Diff,
                bytes: original.clone(),
                author: None,
                conversation: false,
            },
        ],
        rules: None,
        base_sha: None,
    })?;
    let work = root.join("work");
    std::fs::create_dir(&work)?;
    let path = store.materialize(&assembled.bundle.ok_or("not materialized")?, &work)?;
    for file in ["TASK.md", "MANIFEST.md", "manifest.json"] {
        let body = std::fs::read_to_string(path.join(file))?;
        assert!(identities.iter().all(|id| !body.contains(id)), "{file}");
    }
    assert!(std::fs::read_to_string(path.join("MANIFEST.md"))?.contains("diff 原文未脱敏"));
    assert_eq!(std::fs::read(path.join(name))?, original);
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
    assert_eq!(commands.len(), 123);
    assert_eq!(
        commands.join(" "),
        "app_info app_mark_ready settings_get settings_update project_list project_register \
         project_update project_unregister project_files session_list session_create session_update \
         session_detail run_start run_cancel transcript_page artifact_read aliases_snapshot \
         aliases_reload aliases_preview cli_status cli_probe consent_get consent_grant \
         policy_get policy_update driver_list driver_upsert driver_delete driver_probe exe_caps_list exe_caps_probe \
         slot_seats_get slot_seats_set seat_network_get seat_network_set preflight_check \
         workflow_list workflow_get workflow_save workflow_clone workflow_delete \
         verify_profile_get verify_profile_trust card_verifications_list card_verify_override \
         harvest_findings_list harvest_findings_accept card_worktrees_list \
         plugin_list remote_job_inspect remote_job_diff remote_job_review remote_job_merge \
         remote_job_discard remote_job_cancel remote_route_preview remote_iso_gc \
         legacy_refs_preview legacy_refs_cleanup \
         device_list device_add_ssh device_pair_lan device_remove local_share_status local_share_toggle \
         node_status \
         orch_triage_preview orch_start orch_get orch_decide orch_cancel span_tool_events \
         board_snapshot sandbox_artifact_read \
         orch_interrupt audit_logs_query orch_export_bundle \
         project_write_lock_status project_worktree_list project_worktree_discard \
         sandbox_merge_outputs sandbox_merge_preview sandbox_merge_recover approval_audit_list approval_audit_verify \
         companion_status companion_gateway_set companion_settings_set companion_pair_begin \
         companion_pair_confirm companion_device_update companion_revoke companion_sessions_list merge_rollback inbox_list cli_state_import \
         trace_record_enabled_get trace_record_enabled_set trace_inspect orch_wait_and_resume run_events_page eval_report_read \
         feature_setting_set merge_queue_get merge_queue_apply evidence_report_get \
         race_start race_schedule_list race_schedule_upsert race_schedule_consent race_schedule_set_state race_schedule_fires \
         routing_suggestion_accept race_report_get race_weekly_get memory_candidates_list memory_candidate_resolve ast_grep_probe \
         memory_items_list memory_item_sync memory_retire_suggestions memory_item_retire"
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
        COMPANION_STATUS,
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
            "companion:status",
        ]
    );
    assert_eq!(
        include_str!("../../crates/arr-kernel/src/ipc/events.rs")
            .lines()
            .filter(|line| line.starts_with("pub const ") && line.contains(": &str = "))
            .count(),
        events.len()
    );
}

#[test]
fn confirmation_wire_mirrors_match_kernel() -> Result<(), serde_json::Error> {
    use ConfirmReason as R;
    use ConfirmReasonTs as M;
    for actual in [
        R::RemoteRedispatch,
        R::AcceptBlockingReview,
        R::SandboxMerge,
        R::OutOfScopeMerge,
        R::DiscardWorktree,
        R::PlacementConfirm,
        R::PolicyChange,
        R::ConsentChange,
        R::VerifyTrust,
        R::AcceptUnverified,
        R::HarvestFindings,
        R::UnverifiedSeat,
        R::UnsandboxedWrite,
        R::LegacyRefCleanup,
        R::TaskDispatch,
        R::BudgetOverride,
        R::MergeRollback,
        R::RunWeakIsolation,
        R::NetworkAccess,
    ] {
        let mirror = match actual {
            R::RemoteRedispatch => M::RemoteRedispatch,
            R::AcceptBlockingReview => M::AcceptBlockingReview,
            R::SandboxMerge => M::SandboxMerge,
            R::OutOfScopeMerge => M::OutOfScopeMerge,
            R::DiscardWorktree => M::DiscardWorktree,
            R::PlacementConfirm => M::PlacementConfirm,
            R::PolicyChange => M::PolicyChange,
            R::ConsentChange => M::ConsentChange,
            R::VerifyTrust => M::VerifyTrust,
            R::AcceptUnverified => M::AcceptUnverified,
            R::HarvestFindings => M::HarvestFindings,
            R::UnverifiedSeat => M::UnverifiedSeat,
            R::UnsandboxedWrite => M::UnsandboxedWrite,
            R::LegacyRefCleanup => M::LegacyRefCleanup,
            R::TaskDispatch => M::TaskDispatch,
            R::BudgetOverride => M::BudgetOverride,
            R::MergeRollback => M::MergeRollback,
            R::RunWeakIsolation => M::RunWeakIsolation,
            R::NetworkAccess => M::NetworkAccess,
        };
        assert_eq!(from_value::<R>(to_value(mirror)?)?, actual);
        assert_eq!(from_value::<M>(to_value(actual)?)?, mirror);
        let gate = ConfirmGate {
            reason: actual,
            digest: "a".repeat(64),
        };
        let export = ConfirmGateTs {
            reason: mirror,
            digest: gate.digest.clone(),
        };
        assert_eq!(from_value::<ConfirmGateTs>(to_value(&gate)?)?, export);
        assert_eq!(from_value::<ConfirmGate>(to_value(export)?)?, gate);
    }
    Ok(())
}

#[test]
fn placement_confirmation_details_extend_the_existing_gate_shape(
) -> Result<(), Box<dyn std::error::Error>> {
    use arrangement_studio::policy::{PlacementTarget, PolicyEngine, PolicyProfile};
    let policy = PolicyEngine::new(from_value::<PolicyProfile>(json!({
        "id": "custom", "active": true, "updatedAt": 1, "passthroughAllowlist": {},
        "rules": {"placementRules": [{
            "id": "ask", "enabled": true, "effect": "confirm", "origin": "user",
            "selector": {"deviceScope": "local"},
        }]},
    }))?);
    let target = PlacementTarget::new(Some("openai"), "codex", None, "local", true);
    let scope = json!({"operation": "cli_probe"});
    let error = policy
        .check_placement(target, &scope, None)
        .err()
        .ok_or("no challenge")?;
    let wire = to_value(error)?;
    assert_eq!(wire["code"], "CONFIRMATION_REQUIRED");
    assert_eq!(wire["detail"]["ruleId"], "ask");
    assert_eq!(wire["detail"]["tier"], "t2");
    assert_eq!(wire["detail"]["targets"][0]["executable"], "codex");
    assert_eq!(
        wire["detail"]["targets"][0]["digest"]
            .as_str()
            .map(str::len),
        Some(64)
    );
    let gate = from_value::<ConfirmGateTs>(wire["detail"].clone())?;
    assert_eq!(gate.reason, ConfirmReasonTs::PlacementConfirm);
    let gate = from_value::<ConfirmGate>(to_value(gate)?)?;
    let changed = PlacementTarget {
        model: Some("another-model"),
        ..target
    };
    let error = policy
        .check_placement(changed, &scope, Some(&gate))
        .err()
        .ok_or("gate replayed")?;
    let wire = to_value(error)?;
    assert_eq!(wire["code"], "CONFIRM_DIGEST_MISMATCH");
    assert_eq!(wire["detail"]["reason"], "placement_confirm");
    assert_eq!(wire["detail"]["diagnostic"], "scope_or_targets_changed");
    Ok(())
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
    for name in ["local", "test-remote", "lab-node"] {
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
        PATH_OUTSIDE_PROJECT FILE_TOO_LARGE EXECUTABLE_DISABLED REMOTE_UNAVAILABLE \
        REMOTE_AUTH_FAILED REMOTE_RESULT_UNKNOWN \
        REMOTE_NODE_OFFLINE ORCH_INVALID_TRANSITION DECISION_STALE PLAN_OUTPUT_INVALID \
        SANDBOX_VIOLATION EXECUTION_MODE_FORBIDDEN INTERRUPT_GUARD_TRIGGERED PROJECT_WRITE_LOCKED \
        MERGE_CONFLICT PLACEMENT_RULE_DENIED CONFIRMATION_REQUIRED CONFIRM_DIGEST_MISMATCH GUARD_FORBIDDEN \
        IDEMPOTENCY_CONFLICT SANDBOX_MERGE_STALE SANDBOX_MERGE_DUPLICATE VERIFY_FAILED VERIFY_UNTRUSTED \
        HARVEST_INTEGRITY_VIOLATION WORKTREE_PROVISION_FAILED CONTEXT_BUNDLE_INCOMPLETE \
        CNP_VERSION_UNSUPPORTED CAPABILITY_UNVERIFIED PROTOCOL_VERSION DEVICE_NOT_PROVISIONED \
        DEVICE_REVOKED SESSION_EXPIRED SIGNATURE_INVALID REQUEST_EXPIRED REQUEST_REPLAYED \
        RUN_STATE_STALE ROLLBACK_TARGET_DRIFTED SHADOW_MISSING WEBAUTHN_ALG_UNSUPPORTED RATE_LIMITED MERGE_QUEUED LEGACY";
    assert_eq!(codes.split_whitespace().count(), 69);
    assert_enum::<ErrorCode>(codes);
    for code in codes.split_whitespace() {
        assert_eq!(ErrorCode::normalize_wire(code.into()), code);
    }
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
        "pending running verifying reviewing passed fused accepted failed cancelled not_run",
    );
    assert!(OrchestrationRunView::decl(&Config::new()).contains("queuedDecisionCount: number"));
    assert_enum::<ReviewGate>("r1 r2 r3");
    assert_enum::<ReviewVerdict>("pass changes_requested blocking unparsed");
    assert_enum::<DecisionKind>(
        "d4_plan_dispute d4_taskcard_dispute r3_fuse step_failure plan_invalid app_restarted
         verify_failed verify_untrusted harvest_findings seat_confirm budget_exceeded capacity_exhausted recovery_diverged sandbox_unavailable
         merge_conflict contract_drift race_inconclusive",
    );
    assert_enum::<DecisionState>("pending resolved superseded");
    assert_enum::<DecisionChoiceKind>(
        "synthesize_with_dispute adopt_claude adopt_gemini force_dispatch revise_once authorize_extra_round
         accept_current replan retry_step resume stop authorize_extra_heal accept_unverified skip_verify
         trust_and_run accept_findings switch_seat confirm_seat raise_budget wait_and_resume run_weak_isolation
         unlimited_this_run mediate eject_card requeue_with_notice accept_drift pick_winner",
    );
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
            "features": {
                "evidenceReport": {"enabled": true},
                "routingLearning": {"suggest": true, "auto": false, "mode": "suggest"},
                "astGrep": {"source": "bundled"},
            },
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
            "modelAlias": "sol", "cliModel": "model", "effort": "high", "execNode": "local",
            "runner": "local", "state": "queued", "queuedAt": 100, "startedAt": null,
            "endedAt": null, "exitCode": null, "errorCode": null, "errorMessage": null,
            "finalText": null, "transcriptLines": 0, "transcriptSha256": null,
            "parserCaps": {"file": false, "mcp": false, "skill": false, "usage": false, "duration": false},
            "remoteJobId": null, "remoteState": null, "rev": 0,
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
        event: AgentEventDto::RemoteJob {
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
                "event": { "kind": "remoteJob", "taskId": "remote-task", "state": null }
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
    let mut run = json!({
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
    run["queuedDecisionCount"] = json!(0);
    run["routeAdjustments"] = json!([]);
    run["smdp"] = json!(null);
    assert_eq!(
        to_value(&event).assert_value(),
        json!({"v": 1, "ts": event.ts, "data": run})
    );
}

#[test]
fn project_remote_patch_distinguishes_omission_from_null() {
    for (wire, expected) in [
        (json!({ "id": "project" }), RemoteProjectPatch::Unchanged),
        (
            json!({ "id": "project", "remoteProjectId": null }),
            RemoteProjectPatch::Clear,
        ),
        (
            json!({ "id": "project", "remoteProjectId": "remote-id" }),
            RemoteProjectPatch::Set("remote-id".into()),
        ),
    ] {
        let req: ProjectUpdateReq = from_value(wire.clone()).assert_value();
        assert_eq!(req.remote_project_id, expected);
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
    assert!(from_value::<RunEventsPageReq>(json!({ "runId": "run" })).is_err());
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
        to_value(ErrorCode::PlacementRuleDenied).assert_value(),
        "PLACEMENT_RULE_DENIED"
    );
}

#[test]
fn generated_ids_are_uuid_v7() {
    let id = uuid::Uuid::parse_str(&new_id()).assert_value();
    assert_eq!(id.get_version_num(), 7);
}
