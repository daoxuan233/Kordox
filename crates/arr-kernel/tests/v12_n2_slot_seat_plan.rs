#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[path = "support/policy.rs"]
mod policy_fixture;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use std::sync::Arc;

use arr_kernel::{
    aliases::model::AliasConfig,
    approval::guard::desktop_owner,
    error::ErrorCode,
    ids::new_id,
    ipc::dto::*,
    orchestrator::{
        workflow::{builtin_layout_design_template, NodeBinding},
        OrchestratorEngine,
    },
    policy::{
        DeviceScope, PlacementEffect, PlacementRule, PlacementSelector, PolicyEngine, RuleOrigin,
    },
    runner::{self, contract::RunProfile},
    runs::RunService,
    storage::Storage,
};
use policy_fixture::PolicyFixture as _;
use serde_json::{json, Value};
use support::{Lab, Result as Test};

fn config() -> Test<AliasConfig> {
    let mut raw: Value =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    raw["routing"]["seatMode"] = json!("neutral");
    for driver in ["codex", "agy"] {
        raw["executables"][driver]["command"] = json!(std::env::current_exe()?);
    }
    Ok(serde_json::from_value(raw)?)
}

fn seat(alias: &str) -> ExecutionSeat {
    ExecutionSeat {
        executable_id: if alias == "sol" { "codex" } else { "agy" }.into(),
        alias_id: alias.into(),
        device_id: "local".into(),
        effort: if alias == "hydrogen" {
            Effort::Low
        } else {
            Effort::High
        },
    }
}

fn request(slot: WorkflowSlot, seats: Vec<ExecutionSeat>) -> SlotSeatsSetReq {
    SlotSeatsSetReq {
        request_id: new_id(),
        expected_revision: 0,
        slots: vec![SlotSeats { slot, seats }],
        confirm: None,
    }
}

async fn confirm(
    db: &Storage,
    base: &AliasConfig,
    mut req: SlotSeatsSetReq,
) -> Test<SlotSeatsSetReq> {
    let challenge = db
        .slot_seats_set(desktop_owner(), req.clone(), base)
        .await
        .err()
        .ok_or("missing approval challenge")?;
    assert_eq!(challenge.code, ErrorCode::ConfirmationRequired);
    let detail = challenge.detail.ok_or("missing detail")?;
    assert_eq!(detail["tier"], "t2");
    assert_eq!(detail["reason"], "policy_change");
    req.confirm = Some(serde_json::from_value(detail)?);
    Ok(req)
}

#[test]
fn export_bindings() -> Result<(), ts_rs::ExportError> {
    use std::path::PathBuf;
    use ts_rs::{Config, TS};
    let dir = std::env::var_os("TS_RS_EXPORT_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src/ipc/bindings")
        });
    let cfg = Config::new().with_out_dir(dir).with_large_int("number");
    SlotSeatsSetReq::export_all(&cfg)?;
    SlotSeatsView::export_all(&cfg)
}

#[tokio::test]
async fn ordered_plan_is_confirmed_persisted_and_audited_without_grants() -> Test {
    let lab = Lab::new()?;
    let db = &lab.db;
    let base = config()?;
    let policy = db.active_policy().await?;
    let empty = db.slot_seats_get(&base).await?;
    assert_eq!(empty.revision, 0);
    assert_eq!(
        json!(empty.slots.iter().map(|s| s.slot).collect::<Vec<_>>()),
        json!([
            "controller",
            "planner",
            "reviewer",
            "synthesizer",
            "executor",
            "verifier"
        ])
    );
    assert!(empty
        .slots
        .iter()
        .all(|s| s.seats.is_empty() && s.issues.is_empty()));
    let seats = vec![seat("sol"), seat("carbon"), seat("hydrogen")];
    let req = request(WorkflowSlot::Executor, seats.clone());
    let wire = json!(req);
    assert_eq!(wire["expectedRevision"], 0);
    assert!(wire.get("confirm").is_none());
    let req = confirm(db, &base, serde_json::from_value(wire)?).await?;
    let denied = db
        .slot_seats_set(arr_kernel_api::ActorContext::system(), req.clone(), &base)
        .await;
    assert_eq!(
        denied.err().map(|e| e.code),
        Some(ErrorCode::GuardForbidden)
    );
    let mut changed = req.clone();
    changed.slots[0].seats.swap(0, 1);
    let denied = db.slot_seats_set(desktop_owner(), changed, &base).await;
    assert_eq!(
        denied.err().map(|e| e.code),
        Some(ErrorCode::ConfirmDigestMismatch)
    );
    assert_eq!(db.slot_seats_get(&base).await?, empty);

    let id = req.request_id.clone();
    let saved = db.slot_seats_set(desktop_owner(), req, &base).await?;
    assert_eq!(saved.revision, 1);
    assert_eq!(saved.slots[4].seats, seats);
    assert!(
        saved.slots[4].issues.is_empty(),
        "{:?}",
        saved.slots[4].issues
    );
    let reopened = Storage::attach(&lab.paths.db_path)?;
    assert_eq!(reopened.slot_seats_get(&base).await?, saved);
    let raw: String = lab.sql.query_row(
        "SELECT value_json FROM app_settings WHERE key='routing.slot_seats.v1'",
        [],
        |r| r.get(0),
    )?;
    assert_eq!(
        serde_json::from_str::<Value>(&raw)?,
        json!(db.slot_seat_plan().await?)
    );
    assert!(!raw.contains("issues"));
    assert_eq!(db.active_policy().await?, policy);
    assert!(db.exe_caps_list().await?.is_empty());
    for reason in [
        ConfirmReason::UnsandboxedWrite,
        ConfirmReason::UnverifiedSeat,
    ] {
        assert!(db.seat_grant(&seats[0], reason).await?.is_none());
    }
    let runtime = PolicyEngine::seat_config(db, &base).await?;
    let write = runtime.resolve_with_profile(
        Role::Codex,
        Some("sol"),
        Some(Effort::High),
        Some("local"),
        RunProfile::SandboxWrite,
    );
    assert_eq!(
        write.err().map(|e| e.code),
        Some(ErrorCode::ExecutionModeForbidden)
    );
    let audit = db.list_approval_audit(Default::default(), None, 20).await?;
    let mut successful = audit
        .iter()
        .map(|r| &r.entry)
        .filter(|e| e.request_id.as_ref() == Some(&id) && e.outcome == "succeeded");
    let entry = successful.next().ok_or("no success audit")?;
    assert_eq!(entry.action, "policy.update");
    assert_eq!(entry.target_id, "routing.slot_seats.v1");
    assert_eq!(entry.tier, "t2");
    assert_eq!(entry.detail["new_value"]["revision"], 1);
    assert!(successful.next().is_none());
    assert_eq!(
        db.verify_approval_audit_chain().await?.first_broken_seq,
        None
    );
    Ok(())
}

#[tokio::test]
async fn failed_success_audit_rolls_back_the_plan() -> Test {
    let lab = Lab::new()?;
    let base = config()?;
    let req = request(WorkflowSlot::Controller, vec![seat("sol")]);
    let req = confirm(&lab.db, &base, req).await?;
    lab.sql.execute_batch(
        "CREATE TRIGGER fail_seat_audit BEFORE INSERT ON approval_audit
         WHEN NEW.outcome='succeeded' AND NEW.target_id='routing.slot_seats.v1'
         BEGIN SELECT RAISE(ABORT, 'audit fault'); END;",
    )?;
    let result = lab.db.slot_seats_set(desktop_owner(), req, &base).await;
    assert_eq!(result.err().map(|e| e.code), Some(ErrorCode::DbError));
    assert_eq!(lab.db.slot_seat_plan().await?.revision, 0);
    assert_eq!(
        lab.db.verify_approval_audit_chain().await?.first_broken_seq,
        None
    );
    Ok(())
}

#[tokio::test]
async fn concurrent_confirmations_have_one_cas_winner_and_clear_advances_revision() -> Test {
    let lab = Lab::new()?;
    let db = &lab.db;
    let other = Storage::attach(&lab.paths.db_path)?;
    let base = config()?;
    let a = confirm(db, &base, request(WorkflowSlot::Planner, vec![seat("sol")])).await?;
    let b = confirm(
        &other,
        &base,
        request(WorkflowSlot::Planner, vec![seat("carbon")]),
    )
    .await?;
    let results = tokio::join!(
        db.slot_seats_set(desktop_owner(), a, &base),
        other.slot_seats_set(desktop_owner(), b, &base),
    );
    let (saved, stale) = match results {
        (Ok(view), Err(err)) | (Err(err), Ok(view)) => (view, err),
        _ => return Err("expected exactly one writer to commit".into()),
    };
    assert_eq!(saved.revision, 1);
    assert_eq!(db.slot_seats_get(&base).await?, saved);
    assert_eq!(stale.code, ErrorCode::DecisionStale);
    let detail = stale.detail.ok_or("missing conflict detail")?;
    assert_eq!(detail["expectedRevision"], 0);
    assert_eq!(detail["actualRevision"], 1);
    let clear = SlotSeatsSetReq {
        request_id: new_id(),
        slots: vec![],
        expected_revision: 1,
        confirm: None,
    };
    let clear = confirm(db, &base, clear).await?;
    let cleared = db.slot_seats_set(desktop_owner(), clear, &base).await?;
    assert_eq!(cleared.revision, 2);
    assert!(cleared.slots.iter().all(|s| s.seats.is_empty()));
    assert_eq!(
        db.verify_approval_audit_chain().await?.first_broken_seq,
        None
    );
    Ok(())
}

#[tokio::test]
async fn invalid_plans_are_rejected_and_corruption_is_not_a_reset() -> Test {
    let lab = Lab::new()?;
    let db = &lab.db;
    let base = config()?;
    let slot = WorkflowSlot::Controller;
    let mut duplicate = request(slot, vec![]);
    duplicate.slots.push(duplicate.slots[0].clone());
    let mut other_effort = seat("sol");
    other_effort.effort = Effort::Max;
    for req in [
        duplicate,
        request(slot, vec![seat("sol"), seat("sol")]),
        request(slot, vec![seat("sol"), other_effort]),
        request(slot, ["a", "b", "c", "d", "e"].map(seat).to_vec()),
        request(slot, vec![seat(" ")]),
    ] {
        let result = db.slot_seats_set(desktop_owner(), req, &base).await;
        assert_eq!(
            result.err().map(|e| e.code),
            Some(ErrorCode::InvalidArgument)
        );
    }
    for wire in [
        json!({"requestId":new_id(),"slots":[]}),
        json!({"requestId":new_id(),"expectedRevision":0,"slots":[],"allowNetwork":true}),
    ] {
        assert!(serde_json::from_value::<SlotSeatsSetReq>(wire).is_err());
    }
    assert_eq!(db.slot_seat_plan().await?.revision, 0);
    lab.sql.execute(
        "INSERT INTO app_settings(key,value_json,updated_at)
                     VALUES ('routing.slot_seats.v1','{}',1)",
        [],
    )?;
    assert_eq!(
        db.slot_seats_get(&base).await.err().map(|e| e.code),
        Some(ErrorCode::DbError)
    );
    Ok(())
}

#[tokio::test]
async fn live_issues_preserve_seats_and_check_placement_without_authorizing_it() -> Test {
    let lab = Lab::new()?;
    let db = &lab.db;
    let base = config()?;
    let mut offline = seat("sol");
    offline.device_id = "missing-device".into();
    let seats = vec![seat("missing"), offline, seat("sol"), seat("carbon")];
    let req = confirm(db, &base, request(WorkflowSlot::Verifier, seats.clone())).await?;
    let initial = db.slot_seats_set(desktop_owner(), req, &base).await?;
    assert_eq!(initial.slots[5].issues.len(), 2);
    let rule = |id: &str, effect| PlacementRule {
        id: id.into(),
        enabled: true,
        selector: PlacementSelector {
            provider: None,
            executable: Some(id.into()),
            model: None,
            device_scope: DeviceScope::Local,
        },
        effect,
        origin: RuleOrigin::User,
        reason: None,
    };
    db.confirm_policy(PolicyUpdateReq {
        id: PolicyPresetId::Custom,
        rules: Some(PolicyRules {
            placement_rules: vec![
                rule("codex", PlacementEffect::Deny),
                rule("agy", PlacementEffect::Confirm),
            ],
            ..Default::default()
        }),
        passthrough_allowlist: None,
        confirm: None,
    })
    .await?;
    let view = db.slot_seats_get(&base).await?;
    assert_eq!(initial.revision, view.revision);
    assert_eq!(view.slots[5].seats, seats);
    let issues = &view.slots[5].issues;
    assert_eq!(issues.len(), 3);
    for (i, code) in [
        ErrorCode::AliasNotFound,
        ErrorCode::NodeUnavailable,
        ErrorCode::PlacementRuleDenied,
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(issues[i].code, code);
        assert_eq!(issues[i].seat, seats[i].reference());
        assert!(!issues[i].message.is_empty());
    }
    assert!(db
        .list_approval_audit(Default::default(), None, 20)
        .await?
        .iter()
        .all(|r| r.entry.action != "placement.confirm"));
    Ok(())
}

fn start_request(workflow_id: Option<String>) -> OrchStartReq {
    OrchStartReq {
        session_id: "p1".into(),
        workflow_id,
        prompt: "Summarize.".into(),
        refs: vec![],
        review: None,
        mode: RouteMode::Auto,
        pins: Default::default(),
        execution: ExecutionMode::PlanOnly,
        write_isolation: None,
        isolation: None,
        budget: None,
        confirm: None,
    }
}

fn engine(lab: &Lab) -> OrchestratorEngine {
    OrchestratorEngine::new(
        lab.db.clone(),
        RunService::new(&lab.paths, |_| {}),
        runner::local_with_exec(fake_exec::fake()),
    )
}

#[tokio::test]
async fn standard_preview_and_start_each_load_the_current_plan() -> Test {
    let lab = Lab::new()?;
    let db = &lab.db;
    let base = Arc::new(config()?);
    let engine = engine(&lab);
    let start = start_request(None);
    let slot = WorkflowSlot::Planner;
    let req = confirm(db, &base, request(slot, vec![seat("carbon")])).await?;
    let saved = db.slot_seats_set(desktop_owner(), req, &base).await?;
    let preview = engine
        .triage_preview(
            &base,
            OrchTriagePreviewReq {
                session_id: start.session_id.clone(),
                prompt: start.prompt.clone(),
                refs: start.refs.clone(),
            },
        )
        .await?;
    let mut req = request(slot, vec![seat("sol")]);
    req.expected_revision = saved.revision;
    let req = confirm(db, &base, req).await?;
    db.slot_seats_set(desktop_owner(), req, &base).await?;
    let id = engine.start(base, start).await?.run_id;
    let view = db.get_run_view(&id).await?;
    engine.shutdown().await;
    for (route, alias) in [(preview.route, "carbon"), (view.route, "sol")] {
        let entry = route
            .iter()
            .find(|r| r.slot == Some(slot))
            .ok_or("missing planner")?;
        assert_eq!(entry.seat, Some(seat(alias)));
        assert_eq!(entry.source, RouteSource::Default);
    }
    Ok(())
}

#[tokio::test]
async fn standard_pins_override_the_ordered_database_snapshot() -> Test {
    for pinned in [false, true] {
        let lab = Lab::new()?;
        let db = &lab.db;
        let base = Arc::new(config()?);
        let mut req = request(
            WorkflowSlot::Planner,
            vec![seat("missing"), seat("sol"), seat("carbon")],
        );
        req.slots.push(SlotSeats {
            slot: WorkflowSlot::Reviewer,
            seats: vec![seat("sol")],
        });
        let req = confirm(db, &base, req).await?;
        db.slot_seats_set(desktop_owner(), req, &base).await?;
        let mut start = start_request(None);
        if pinned {
            start.pins.claude = Some(RolePin {
                alias: Some("carbon".into()),
                effort: Some(Effort::High),
                node: Some("local".into()),
            });
        }
        let wire_pins = json!(start.pins);
        start.pins = db.planned_route_pins(start.pins).await?;
        assert_eq!(json!(start.pins), wire_pins);
        let engine = engine(&lab);
        let id = engine.start(base, start).await?.run_id;
        let view = db.get_run_view(&id).await?;
        engine.shutdown().await;
        let entry = view
            .route
            .iter()
            .find(|r| r.slot == Some(WorkflowSlot::Planner))
            .ok_or("missing planner")?;
        assert_eq!(
            entry.seat,
            Some(seat(if pinned { "carbon" } else { "sol" }))
        );
        assert_eq!(
            entry.source,
            if pinned {
                RouteSource::Pin
            } else {
                RouteSource::Default
            }
        );
        assert!(!entry
            .adjustments
            .iter()
            .any(|a| matches!(a, RouteAdjustment::CrossVendorFallback { .. })));
        assert!(view
            .route
            .iter()
            .any(|r| r.slot == Some(WorkflowSlot::Reviewer) && r.seat == Some(seat("sol"))));
    }
    Ok(())
}

#[tokio::test]
async fn dag_prefers_explicit_order_then_the_plan_without_cross_vendor_fallback() -> Test {
    let mut missing = seat("carbon");
    missing.device_id = "missing-device".into();
    for (bound, planned, expected) in [
        (vec![], seat("sol"), seat("sol")),
        (vec![missing.clone()], seat("sol"), seat("sol")),
        (vec![seat("carbon")], seat("sol"), seat("carbon")),
        (
            vec![missing.clone(), seat("sol")],
            seat("carbon"),
            seat("sol"),
        ),
    ] {
        let lab = Lab::new()?;
        let db = &lab.db;
        let base = Arc::new(config()?);
        let choices = vec![missing.clone(), planned, seat("hydrogen")];
        let req = confirm(db, &base, request(WorkflowSlot::Synthesizer, choices)).await?;
        db.slot_seats_set(desktop_owner(), req, &base).await?;
        let mut spec = builtin_layout_design_template();
        spec.id = "planned-synthesis".into();
        spec.builtin = false;
        spec.edges.clear();
        spec.gates.clear();
        spec.dispatcher.enabled = false;
        spec.nodes.retain(|n| n.id == "summarize");
        spec.nodes[0].role_slot = Some("synthesizer".into());
        spec.nodes[0].binding = (!bound.is_empty()).then_some(NodeBinding {
            seats: bound,
            ..Default::default()
        });
        let spec = db.save_workflow_template(spec).await?;
        let engine = engine(&lab);
        let id = engine
            .start(base, start_request(Some(spec.id)))
            .await?
            .run_id;
        let view = db.get_run_view(&id).await?;
        engine.shutdown().await;
        assert_eq!(view.route[0].slot, Some(WorkflowSlot::Synthesizer));
        assert_eq!(view.route[0].seat.as_ref(), Some(&expected));
        assert!(!view.route[0]
            .adjustments
            .iter()
            .any(|a| matches!(a, RouteAdjustment::CrossVendorFallback { .. })));
        assert!(!db
            .list_approval_audit(Default::default(), None, 30)
            .await?
            .iter()
            .any(|row| row.entry.action == "route.cross_vendor_fallback"));
    }
    Ok(())
}
