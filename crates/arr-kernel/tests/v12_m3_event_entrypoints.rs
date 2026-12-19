#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use std::{
    collections::BTreeSet,
    fs,
    path::Path,
    process::Command,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

use arr_kernel::{
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{
        Effort, ExecutionMode, OrchestrationState, ParserCapabilities, Role, RunnerKind, SpanState,
    },
    orchestrator::OrchestratorEngine,
    sandbox::{FilesystemSandboxStore, HarvestCtx, SandboxSeed, SandboxStore},
    storage::{
        repo::{
            orchestration::{NewRun, RunPatch},
            run_events,
            spans::{NewSpan, SpanCompletion, SpanUsage},
        },
        Storage,
    },
};
use arr_kernel_api::TestOnly;
use rusqlite::{params, Connection, TransactionBehavior};
use serde_json::json;
use support::{Lab, Result};

// SQL outside the B11 whitelist remains visible in the inventory. These are
// delegate writes, legacy helpers or side tables that B11 does not own.
const WRITES: &[(&str, &str, &str)] = &[
    (
        "W1",
        "storage/repo/orchestration.rs",
        "create_run_with_isolation",
    ),
    ("W10", "storage/repo/orchestration.rs", "import_legacy_run"),
    ("W2", "storage/repo/orchestration.rs", "apply_transition"),
    ("W2", "storage/repo/orchestration.rs", "patch_run"),
    (
        "W2",
        "storage/repo/orchestration.rs",
        "fence_workflow_cleanup",
    ),
    (
        "W2",
        "storage/repo/orchestration.rs",
        "confirm_shutdown_cleanup",
    ),
    ("W2", "storage/repo/orchestration.rs", "write_steps"),
    ("W2", "storage/repo/task_cards.rs", "write"),
    ("W3", "storage/repo/decisions.rs", "finish"),
    ("W3", "storage/repo/decisions.rs", "write"),
    ("W3", "storage/repo/decisions.rs", "write_attributed"),
    ("W3", "storage/repo/decisions.rs", "activate_next"),
    ("W3", "storage/repo/decisions.rs", "resolve_inner"),
    ("W3", "storage/repo/decisions.rs", "begin_replan_cleanup"),
    ("W4", "storage/repo/span_usage.rs", "upsert"),
    ("W4", "orchestrator/budget.rs", "evaluate"),
    ("W4", "orchestrator/budget.rs", "store"),
    ("W5", "storage/repo/spans.rs", "admit_span"),
    ("W5", "orchestrator/events/capacity.rs", "withheld"),
    ("W3", "orchestrator/events/capacity.rs", "resolved"),
    ("W6", "storage/repo/spans.rs", "create_span"),
    ("W6", "storage/repo/spans.rs", "set_span_remote"),
    ("W6", "storage/repo/spans.rs", "touch_span_heartbeat"),
    ("W6", "storage/repo/spans.rs", "update_span"),
    ("W6", "storage/repo/transcripts.rs", "append_transcript"),
    ("W7", "storage/repo/spans.rs", "bind_span_session"),
    ("W7", "storage/repo/spans.rs", "create_resumed_span"),
    ("W8", "storage/recovery.rs", "recover"),
    ("W8", "storage/recovery.rs", "recover_runs"),
    (
        "W9",
        "storage/repo/card_verifications.rs",
        "insert_card_verification",
    ),
    (
        "W9",
        "storage/repo/harvest_findings.rs",
        "record_harvest_findings",
    ),
    ("W9", "storage/repo/harvest_findings.rs", "accept"),
    ("W9", "storage/repo/sandbox_outputs.rs", "record_outputs"),
    ("W9", "storage/repo/sandbox_merges.rs", "finish"),
    ("W5", "storage/repo/spans.rs", "advance_remote_sandbox"),
    (
        "W5",
        "storage/repo/spans.rs",
        "withdraw_rejected_remote_span",
    ),
    (
        "W5",
        "orchestrator/events/sandbox.rs",
        "withdraw_remote_sandbox",
    ),
    // M4 additions, each reviewed as a single-transaction or side-table write:
    // preconsent/promote resolve or open decisions through the Writer;
    // disable and accept_suggestion only patch UI options or audited lane pins
    // without advancing rev; delete_run is a single-run cascade cleanup helper
    // with no product delete entrypoint; finish_batch records
    // MergeBatchApplied in the same transaction.
    ("W3", "orchestrator/events/capacity.rs", "preconsent"),
    ("W3", "orchestrator/merge_queue/mediate.rs", "disable"),
    ("W2", "orchestrator/race/routing.rs", "accept_suggestion"),
    ("W3", "storage/repo/decisions.rs", "promote"),
    ("W2", "storage/repo/m4_cleanup.rs", "delete_run"),
    ("W9", "storage/repo/merge_queue.rs", "finish_batch"),
];

fn scan(root: &Path, dir: &Path, writes: &mut BTreeSet<(String, String)>) -> Result {
    const TABLES: &[&str] = &[
        "orchestration_runs",
        "orchestration_steps",
        "decisions",
        "task_cards",
        "execution_spans",
        "span_usage",
        "card_verifications",
        "harvest_findings",
    ];
    for file in fs::read_dir(dir)? {
        let path = file?.path();
        if path.is_dir() {
            scan(root, &path, writes)?;
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
            let body = fs::read_to_string(&path)?;
            let words: Vec<_> = body
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .filter(|w| !w.is_empty())
                .collect();
            let mut function = "";
            let name = path
                .strip_prefix(root)?
                .to_string_lossy()
                .replace('\\', "/");
            for (index, word) in words.iter().enumerate() {
                let tail = &words[index + 1..];
                if *word == "fn" {
                    function = tail.first().copied().unwrap_or_default();
                    continue;
                }
                if !matches!(*word, "INSERT" | "UPDATE" | "DELETE" | "REPLACE") {
                    continue;
                }
                let mut sql = tail;
                if sql.first() == Some(&"OR") {
                    sql = sql.get(2..).unwrap_or_default();
                }
                if matches!(sql.first(), Some(&("INTO" | "FROM"))) {
                    sql = &sql[1..];
                }
                if sql.first().is_some_and(|table| TABLES.contains(table)) {
                    assert!(!function.is_empty(), "{name}: {word} outside a function");
                    writes.insert((name.clone(), function.to_owned()));
                }
            }
        }
    }
    Ok(())
}

#[test]
fn every_projection_write_is_registered_including_format_sql() -> Result {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut writes = BTreeSet::new();
    for dir in ["storage", "orchestrator"] {
        scan(&src, &src.join(dir), &mut writes)?;
    }
    let registered = WRITES
        .iter()
        .map(|(_, path, name)| (path.to_string(), name.to_string()))
        .collect();
    assert_eq!(writes, registered);
    for required in ["W1", "W2", "W3", "W4", "W5", "W6", "W7", "W8", "W9", "W10"] {
        assert!(
            WRITES.iter().any(|(key, _, _)| *key == required),
            "missing {required}"
        );
    }
    // W11 writes the separate quota ledger, not one of the eight W1-W9
    // projections scanned above. Require its transactional event entrypoint.
    let quota = fs::read_to_string(src.join("storage/repo/quota_cooldowns.rs"))?;
    let clear = quota
        .split_once("fn clear_confirmed(")
        .ok_or("W11 clear")?
        .1;
    assert!(clear.contains("DELETE FROM quota_cooldowns"));
    assert!(clear.contains("Kind::QuotaCleared"));
    assert!(clear.contains("fn clear_probed("));
    let capacity = fs::read_to_string(src.join("orchestrator/events/capacity.rs"))?;
    assert!(capacity.contains("fn clear_success("));
    assert!(capacity.contains("quota_cooldowns::clear_confirmed("));
    let service = fs::read_to_string(src.join("runs/service.rs"))?;
    let admitted = service
        .rsplit_once("launch_gate(")
        .ok_or("W5 launch gate")?
        .1;
    let before_invoke = admitted.split_once("runner::invoke").ok_or("invoke")?.0;
    assert_eq!(before_invoke.matches(".await").count(), 2);
    Ok(())
}

async fn span(lab: &Lab, turn: &str) -> Result<String> {
    Ok(lab
        .db
        .create_span(NewSpan {
            turn_id: turn.into(),
            parent_span_id: None,
            role: Role::Codex,
            slot: None,
            seat: None,
            provider: "demo".into(),
            executable: "demo".into(),
            model_alias: "demo".into(),
            cli_model: "demo".into(),
            effort: Effort::High,
            exec_node: "local".into(),
            runner: RunnerKind::Local,
            aliases_revision: "demo".into(),
            parser_caps: ParserCapabilities::default(),
        })
        .await?
        .view
        .id)
}

#[tokio::test]
async fn w11_only_matching_live_probe_and_event_can_clear_an_indefinite_strike() -> Result {
    use arr_kernel::storage::repo::quota_cooldowns;

    let lab = Lab::new()?;
    lab.sql.execute("UPDATE orchestration_runs SET state='execution',ended_at=NULL,event_authority='shadow',events_schema=1 WHERE id=?1",[&lab.runs[0]])?;
    let strike = |source: &str, scope: &str| -> Result {
        lab.sql.execute(
            "UPDATE execution_spans SET state='failed',quota_scope=?2 WHERE id=?1",
            params![source, scope],
        )?;
        lab.sql.execute(
            "INSERT INTO quota_cooldowns VALUES (?2,'demo','quota_exhausted',NULL,1,1,?1)",
            params![source, scope],
        )?;
        Ok(())
    };
    let probe = |id: &str, live: bool, alias: &str, scope: Option<&str>| {
        let mut check = json!({"alias":alias,"ok":true});
        if let Some(scope) = scope {
            check["quotaScope"] = json!(scope);
        }
        let detail = json!({"aliasesRevision":"demo","liveChecks":[check]});
        lab.sql.execute(
            "INSERT INTO cli_probes(id,executable,ok,live,detail_json,probed_at)
          VALUES(?1,'demo',1,?2,?3,2)",
            params![id, live, detail.to_string()],
        )
    };
    let queue = |id: &str, scope: &str| -> Result {
        lab.sql.execute(
            "UPDATE execution_spans SET quota_scope=?2 WHERE id=?1",
            params![id, scope],
        )?;
        lab.sql.execute(
            "UPDATE orchestration_steps SET state='running',span_id=?1 WHERE id=?2",
            params![id, lab.steps[0]],
        )?;
        Ok(())
    };
    let team = "label:team";
    strike(&span(&lab, "p1").await?, team)?;
    probe("passive", false, "demo", Some(team))?;
    probe("unrelated", true, "other", Some(team))?;
    for (id, scope) in [("missing", None), ("other-account", Some("label:other"))] {
        probe(id, true, "demo", scope)?;
        let first = span(&lab, "p1").await?;
        queue(&first, team)?;
        assert!(
            !lab.db
                .budget_admission_for_test(TestOnly::new(), &first, true)
                .await?,
            "{id}"
        );
        assert!(quota_cooldowns::get(&lab.sql, team)?.is_some());
    }
    probe("live", true, "demo", Some(team))?;
    let second = span(&lab, "p1").await?;
    queue(&second, team)?;
    lab.sql.execute_batch(
        "CREATE TRIGGER reject_clear BEFORE INSERT ON run_events WHEN NEW.kind='quota.cleared'
        BEGIN SELECT RAISE(ABORT,'rollback'); END;",
    )?;
    assert!(lab
        .db
        .budget_admission_for_test(TestOnly::new(), &second, true)
        .await
        .is_err());
    assert!(quota_cooldowns::get(&lab.sql, team)?.is_some());
    lab.sql.execute_batch("DROP TRIGGER reject_clear")?;
    assert!(
        lab.db
            .budget_admission_for_test(TestOnly::new(), &second, true)
            .await?
    );
    assert!(quota_cooldowns::get(&lab.sql, team)?.is_none());

    let unknown = "unknown:demo";
    strike(&span(&lab, "p1").await?, unknown)?;
    probe("unknown", true, "demo", Some(unknown))?;
    let third = span(&lab, "p1").await?;
    queue(&third, unknown)?;
    assert!(
        !lab.db
            .budget_admission_for_test(TestOnly::new(), &third, true)
            .await?
    );
    assert!(quota_cooldowns::get(&lab.sql, unknown)?.is_some());
    let events = lab.db.events_since(&lab.runs[0], 0, 100).await?;
    let mut cleared = events.iter().filter(|e| e.kind == "quota.cleared");
    let event = cleared.next().ok_or("missing quota.cleared")?;
    assert_eq!(event.payload["scope_key"], team);
    assert_eq!(event.payload["reason"], "live_probe");
    assert!(cleared.next().is_none());
    Ok(())
}

#[tokio::test]
async fn create_and_transition_fail_together_with_projection() -> Result {
    let lab = Lab::new()?;
    let input = || NewRun {
        session_id: "p1".into(),
        user_prompt: "test".into(),
        refs: vec![],
        mode: Default::default(),
        execution: ExecutionMode::PlanOnly,
        pins: Default::default(),
        review: Default::default(),
        aliases_revision: "test".into(),
        triage: None,
        route: vec![],
    };
    lab.sql.execute_batch(
        "CREATE TRIGGER abort_outbox BEFORE INSERT ON companion_outbox
        BEGIN SELECT RAISE(ABORT,'injected'); END;",
    )?;
    assert!(lab.db.create_run(input()).await.is_err());
    let count = |table| {
        lab.sql
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| {
                r.get::<_, i64>(0)
            })
    };
    assert_eq!(count("turns")?, 2);
    assert_eq!(count("run_events")?, 0);
    lab.sql.execute_batch("DROP TRIGGER abort_outbox")?;
    let created = lab.db.create_run(input()).await?;
    assert_eq!(count("run_events")?, 1);
    assert_eq!(count("companion_outbox")?, 1);
    let run = &created.view.id;
    lab.sql.execute_batch(
        "CREATE TRIGGER abort_outbox BEFORE INSERT ON companion_outbox
        BEGIN SELECT RAISE(ABORT,'injected'); END;",
    )?;
    let patch = || RunPatch {
        state: Some(OrchestrationState::Cancelled),
        ..Default::default()
    };
    assert!(lab
        .db
        .apply_transition(
            run,
            created.view.rev,
            patch(),
            vec![],
            vec![],
            vec![],
            vec![]
        )
        .await
        .is_err());
    let current = lab.db.get_run_view(run).await?;
    assert_eq!(current.rev, created.view.rev);
    assert_eq!(current.state, OrchestrationState::Planning);
    assert_eq!(count("run_events")?, 1);
    lab.sql.execute_batch("DROP TRIGGER abort_outbox")?;
    lab.db
        .apply_transition(run, current.rev, patch(), vec![], vec![], vec![], vec![])
        .await?;
    assert_eq!(count("run_events")?, 3);
    assert_eq!(count("companion_outbox")?, 2);
    Ok(())
}

fn fail_commit_on_event(lab: &Lab, kind: &str) -> Result {
    lab.sql.execute_batch(&format!(
        "CREATE TABLE failed_commit(run TEXT REFERENCES orchestration_runs(id) DEFERRABLE INITIALLY DEFERRED);
         CREATE TRIGGER fail_event_commit AFTER INSERT ON run_events
         WHEN NEW.kind='{kind}' BEGIN INSERT INTO failed_commit VALUES ('missing-run'); END;"
    ))?;
    Ok(())
}

#[tokio::test]
async fn w7_session_binding_and_shadow_event_commit_together() -> Result {
    use arr_kernel::storage::repo::spans::SessionBinding;
    let lab = Lab::new()?;
    let run = &lab.runs[0];
    lab.sql.execute(
        "UPDATE orchestration_runs SET event_authority='shadow',events_schema=1 WHERE id=?1",
        [run],
    )?;
    let id = span(&lab, "p1").await?;
    let binding = SessionBinding {
        driver_id: "demo".into(),
        device_id: "local".into(),
        quota_scope: "label:demo".into(),
        state_dir: "sha:identity".into(),
    };
    fail_commit_on_event(&lab, "step.session_bound")?;
    assert!(lab
        .db
        .bind_span_session(&id, Some("first"), &binding)
        .await
        .is_err());
    assert!(lab.sql.query_row(
        "SELECT cli_session_ref IS NULL AND cli_session_binding_json IS NULL FROM execution_spans WHERE id=?1",
        [&id], |r| r.get::<_,bool>(0))?);
    let plain = span(&lab, "p2").await?;
    assert!(
        lab.db
            .bind_span_session(&plain, Some("plain"), &binding)
            .await?
    );
    assert!(lab.db.events_since(&lab.runs[1], 0, 10).await?.is_empty());
    lab.sql.execute_batch("DROP TRIGGER fail_event_commit")?;
    for empty in [None, Some(""), Some(" ")] {
        assert!(!lab.db.bind_span_session(&id, empty, &binding).await?);
    }
    assert!(
        lab.db
            .bind_span_session(&id, Some("first"), &binding)
            .await?
    );
    assert!(
        !lab.db
            .bind_span_session(&id, Some("second"), &binding)
            .await?
    );
    let events = lab.db.events_since(run, 0, 10).await?;
    let mut bound = events.iter().filter(|e| e.kind == "step.session_bound");
    let event = bound.next().ok_or("missing W7")?;
    assert_eq!(
        event.payload,
        json!({"span_id":id, "session_ref":"first", "binding":binding})
    );
    assert!(bound.next().is_none());
    assert!(arr_kernel::orchestrator::events::project(event).is_none());
    Ok(())
}

#[tokio::test]
async fn failed_transition_commit_does_not_broadcast_in_either_host() -> Result {
    for dag in [false, true] {
        let lab = Lab::new()?;
        let mut rig = engine::Rig::new(&lab, engine::Barrier::Summary)?;
        let broadcasts = Arc::new(AtomicUsize::new(0));
        let sink = broadcasts.clone();
        let services = rig.services(&lab);
        rig.engine = Arc::new(
            OrchestratorEngine::new(lab.db.clone(), services.runs, services.runners).with_emitter(
                move |_| {
                    sink.fetch_add(1, Ordering::Relaxed);
                },
            ),
        );
        fail_commit_on_event(&lab, "transition.recorded")?;
        let result = rig.start(&lab, dag, false, false).await;
        rig.engine.stop().await;
        let error = result.expect_err("the first W2 commit must fail");
        assert_eq!(
            error
                .downcast_ref::<AppError>()
                .ok_or("storage error")?
                .code,
            ErrorCode::DbError,
        );
        assert_eq!(broadcasts.load(Ordering::Relaxed), 0, "dag={dag}");
        let mut stmt = lab
            .sql
            .prepare("SELECT kind FROM run_events ORDER BY seq")?;
        let kinds = stmt
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(kinds, ["run.started"], "only W1 committed (dag={dag})");
    }
    Ok(())
}

#[tokio::test]
async fn standalone_usage_commits_with_shadow_event_without_evaluating_budget() -> Result {
    let lab = Lab::new()?;
    let run = &lab.runs[0];
    let budget = json!({"v":1, "maxTokens":1, "warnRatio":0.8, "raised":[]}).to_string();
    lab.sql.execute(
        "UPDATE orchestration_runs SET state='execution',ended_at=NULL,event_authority='shadow',
         events_schema=1,budget_json=?2 WHERE id=?1",
        params![run, budget],
    )?;
    let shadow = span(&lab, "p1").await?;
    let none = span(&lab, "p2").await?;
    lab.sql.execute(
        "UPDATE execution_spans SET quota_scope='demo' WHERE id=?1",
        [&shadow],
    )?;
    let usage = || SpanUsage {
        input: Some(10),
        output: Some(2),
        cached: None,
        source_seq: 7,
        occurred_at: 42,
    };
    let before = lab.db.events_since(run, 0, 100).await?.len();
    fail_commit_on_event(&lab, "usage.recorded")?;
    assert!(lab.db.upsert_usage(&shadow, usage()).await.is_err());
    assert!(lab
        .db
        .usage_for(std::slice::from_ref(&shadow))
        .await?
        .is_empty());
    assert_eq!(lab.db.events_since(run, 0, 100).await?.len(), before);

    lab.db.upsert_usage(&none, usage()).await?;
    assert!(lab.db.events_since(&lab.runs[1], 0, 100).await?.is_empty());
    lab.sql.execute_batch("DROP TRIGGER fail_event_commit")?;
    lab.db.upsert_usage(&shadow, usage()).await?;
    let saved = lab.db.usage_for(&[shadow.clone(), none.clone()]).await?;
    for id in [&shadow, &none] {
        assert_eq!(saved[id].tokens_in, Some(10));
        assert_eq!(saved[id].source_seq, Some(7));
    }
    let events = lab.db.events_since(run, 0, 100).await?;
    assert_eq!(events.len(), before + 1);
    let event = &events[before];
    assert_eq!(event.kind, "usage.recorded");
    assert_eq!(event.created_at, 42);
    assert_eq!(
        event.payload,
        json!({"span":shadow, "quota_scope":"demo", "input":10, "output":2,
               "cached":null, "sourceSeq":7, "occurredAt":42}),
    );
    let saved_budget: String = lab.sql.query_row(
        "SELECT budget_json FROM orchestration_runs WHERE id=?1",
        [run],
        |row| row.get(0),
    )?;
    assert_eq!(saved_budget, budget);
    Ok(())
}

#[tokio::test]
async fn sandbox_manifest_and_workflow_diff_commit_with_shadow_event() -> Result {
    let lab = Lab::new()?;
    lab.sql.execute(
        "UPDATE orchestration_runs SET event_authority='shadow',events_schema=1 WHERE id=?1",
        [&lab.runs[0]],
    )?;
    let store = FilesystemSandboxStore::new(&lab.paths);
    let initial = json!({"workflowNodeId":"executor"}).to_string();
    fail_commit_on_event(&lab, "harvest.recorded")?;
    // Exercise 'none' with the failing trigger still installed.
    for (i, root) in [(1, lab.outside()), (0, lab.root.clone())] {
        let (run, card, step) = (&lab.runs[i], &lab.cards[i], &lab.steps[i]);
        lab.sql.execute(
            "UPDATE orchestration_steps SET output_json=?2 WHERE id=?1",
            params![step, initial],
        )?;
        let stored_output = || {
            lab.sql.query_row(
                "SELECT output_json FROM orchestration_steps WHERE id=?1",
                [step],
                |row| row.get::<_, String>(0),
            )
        };
        let work = lab.paths.span_sandbox_dir(&new_id())?.join("work");
        fs::create_dir_all(&work)?;
        fs::write(root.join("edit.txt"), "before\n")?;
        let seed = store.seed(
            &SandboxSeed {
                base_head: None,
                project_root: root,
                run_id: run.clone(),
                card_key: "TC-01".into(),
                attempt: 1,
                write_scope: vec!["edit.txt".into()],
            },
            &work,
        )?;
        fs::write(work.join("edit.txt"), "after\n")?;
        let report = store.harvest(
            &HarvestCtx {
                seed,
                task_card_id: card.clone(),
                step_id: step.clone(),
            },
            &work,
        )?;
        assert_eq!(report.outputs.len(), 1);
        assert!(!report.diff.is_empty());
        if i == 0 {
            assert!(lab.db.record_outputs(&report).await.is_err());
            assert!(lab.db.outputs_for_card(card).await?.is_empty());
            assert_eq!(stored_output()?, initial);
            assert!(lab.db.events_since(run, 0, 100).await?.is_empty());
            lab.sql.execute_batch("DROP TRIGGER fail_event_commit")?;
        }
        lab.db.record_outputs(&report).await?;
        assert_eq!(lab.db.outputs_for_card(card).await?.len(), 1);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&stored_output()?)?,
            json!({"workflowNodeId":"executor", "diff":report.diff, "diffArchive":null}),
        );
        let events = lab.db.events_since(run, 0, 100).await?;
        if i == 0 {
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].kind, "harvest.recorded");
            assert_eq!(
                events[0].payload,
                json!({"taskCardId":card, "cardKey":"TC-01", "stepId":step,
                       "attempt":1, "outputCount":1}),
            );
        } else {
            assert!(events.is_empty());
        }
    }
    Ok(())
}

#[tokio::test]
async fn shadow_span_budget_admission_and_recovery_share_transactions() -> Result {
    let lab = Lab::new()?;
    let run = &lab.runs[0];
    lab.sql.execute(
        "UPDATE orchestration_runs SET state='execution',ended_at=NULL,event_authority='shadow',
         events_schema=1,budget_json=json_object('v',1,'maxTokens',10,'warnRatio',0.8,'raised',json('[]')) WHERE id=?1",
        [run],
    )?;
    let first = span(&lab, "p1").await?;
    let withheld = span(&lab, "p1").await?;
    let recovery = span(&lab, "p1").await?;
    lab.sql.execute(
        "UPDATE orchestration_steps SET state='running',span_id=?1 WHERE id=?2",
        params![first, lab.steps[0]],
    )?;
    assert!(
        lab.db
            .budget_admission_for_test(TestOnly::new(), &first, true)
            .await?
    );
    lab.sql.execute(
        "UPDATE orchestration_steps SET state='running',span_id=?1 WHERE id=?2",
        params![withheld, lab.steps[0]],
    )?;

    let before = lab.db.events_since(run, 0, 100).await?.len();
    lab.db
        .set_span_remote(&first, "task", Some("running"))
        .await?;
    let rev = lab.db.get_span(&first).await?.ok_or("span")?.view.rev;
    lab.db
        .set_span_remote(&first, "task", Some("running"))
        .await?;
    assert_eq!(lab.db.get_span(&first).await?.ok_or("span")?.view.rev, rev);
    assert_eq!(
        lab.db
            .set_span_remote(&first, "task", Some("changed"))
            .await
            .expect_err("conflict")
            .code,
        ErrorCode::IdempotencyConflict
    );
    assert_eq!(lab.db.events_since(run, 0, 100).await?.len(), before + 1);

    let finish = || SpanCompletion {
        state: SpanState::Done,
        exit_code: Some(0),
        error_code: None,
        external_approval_only: false,
        error_message: None,
        final_text: Some("finished".into()),
    };
    let usage = || SpanUsage {
        input: Some(10),
        output: None,
        cached: None,
        source_seq: 1,
        occurred_at: 1,
    };
    lab.sql.execute_batch(
        "CREATE TRIGGER abort_budget BEFORE INSERT ON companion_outbox
        WHEN NEW.kind='budget.exceeded' BEGIN SELECT RAISE(ABORT,'injected'); END;",
    )?;
    assert!(lab
        .db
        .complete_span(&first, finish(), [0; 32], Some(usage()))
        .await
        .is_err());
    assert_eq!(
        lab.db.get_span(&first).await?.ok_or("span")?.view.state,
        SpanState::Queued
    );
    assert_eq!(lab.db.events_since(run, 0, 100).await?.len(), before + 1);
    let rows: i64 = lab
        .sql
        .query_row("SELECT count(*) FROM companion_outbox", [], |row| {
            row.get(0)
        })?;
    assert_eq!(rows, 0);
    lab.sql.execute_batch("DROP TRIGGER abort_budget")?;
    lab.db
        .complete_span(&first, finish(), [0; 32], Some(usage()))
        .await?;
    assert!(
        !lab.db
            .budget_admission_for_test(TestOnly::new(), &withheld, true)
            .await?
    );
    let reopened = Storage::init(&lab.paths)?;
    let events = reopened.events_since(run, before as i64, 100).await?;
    for kind in [
        "usage.recorded",
        "budget.warned",
        "budget.exceeded",
        "step.completed",
        "step.withheld",
        "run.interrupted",
    ] {
        assert!(events.iter().any(|e| e.kind == kind), "missing {kind}");
    }
    let interrupted = events
        .iter()
        .find(|e| e.kind == "run.interrupted")
        .ok_or("interrupt")?;
    assert_eq!(interrupted.payload["spans"], serde_json::json!([recovery]));

    let none = span(&lab, "p2").await?;
    lab.db.finish_span(&none, finish()).await?;
    assert_eq!(
        lab.db.get_span(&none).await?.ok_or("span")?.view.state,
        SpanState::Done
    );
    assert!(lab.db.events_since(&lab.runs[1], 0, 100).await?.is_empty());
    Ok(())
}

#[test]
fn writer_crash_child() -> Result {
    let Some(path) = std::env::var_os("M3_B11_CRASH_DB") else {
        return Ok(());
    };
    let mut conn = Connection::open(path)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let run = std::env::var("M3_B11_CRASH_RUN")?;
    tx.execute(
        "UPDATE orchestration_runs SET rev=rev+1 WHERE id=?1",
        [&run],
    )?;
    run_events::append(
        &tx,
        &run,
        "transition.recorded",
        1,
        &serde_json::json!({"rev":1}),
        None,
        1,
    )?;
    if std::env::var("M3_B11_CRASH_COMMIT")? == "yes" {
        tx.commit()?;
        std::process::exit(92);
    }
    // Do not run Transaction::drop: the next reader must rely on SQLite recovery.
    std::process::exit(91);
}

#[tokio::test]
async fn process_exit_before_and_after_commit_keeps_projection_and_event_in_sync() -> Result {
    let lab = Lab::new()?;
    let run = &lab.runs[0];
    for (commit, code, expected) in [("no", 91, 0), ("yes", 92, 1)] {
        let child = Command::new(std::env::current_exe()?)
            .args(["--exact", "writer_crash_child"])
            .env("M3_B11_CRASH_DB", &lab.paths.db_path)
            .env("M3_B11_CRASH_RUN", run)
            .env("M3_B11_CRASH_COMMIT", commit)
            .output()?;
        assert_eq!(child.status.code(), Some(code), "{child:?}");
        let reopened = Storage::init(&lab.paths)?;
        assert_eq!(reopened.get_run_view(run).await?.rev, expected);
        assert_eq!(
            reopened.events_since(run, 0, 10).await?.len(),
            expected as usize
        );
    }
    Ok(())
}

#[tokio::test]
async fn writer_keeps_pending_budget_actions_and_preserves_plain_projections() -> Result {
    use arr_kernel::{
        approval::confirm,
        orchestrator::events::project,
        storage::repo::{
            approval_audit::{self, AuditEntry},
            card_verifications::CardVerification,
            verify_profiles::{mark_trusted, VerifyProfileSource},
        },
    };
    use arr_kernel_api::{
        verify::{VerifyCheckStatus, VerifyLevel},
        ActorContext, ConfirmReason, Tier,
    };

    let mut lab = Lab::new()?;
    let run = &lab.runs[0];
    let card = &lab.cards[0];
    let profile = lab
        .db
        .insert_verify_profile_snapshot("p1", VerifyProfileSource::RepoFile, "version = 1")
        .await?;
    let actor = ActorContext::desktop().fill_request_id("writer-trust".into());
    let gate = confirm::issue(
        ConfirmReason::VerifyTrust,
        Tier::T2,
        &json!({"decisionId":"verify-trust","rev":"0","profileId":profile.id,
            "configSha256":profile.config_sha256,"commandDetails":"Verify","channel":"desktop"}),
    )?;
    let tx = lab.sql.transaction()?;
    tx.execute(
        "UPDATE orchestration_runs SET state='planning',ended_at=NULL,event_authority='shadow',
         events_schema=1,verify_profile_id=?2,budget_json=?3 WHERE id=?1",
        params![
            run,
            profile.id,
            r#"{"v":1,"maxTokens":10,"warnRatio":0.8,"raised":[]}"#
        ],
    )?;
    tx.execute(
        "UPDATE task_cards SET attempts=1,exec_state='running',verify_state='running' WHERE id=?1",
        [card],
    )?;
    tx.execute(
        "INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,choice,
            choice_json,actor,actor_channel,request_id,created_at,resolved_at,rev)
         VALUES ('verify-trust',?1,'verify_untrusted','resolved','Confirm',json_quote('Verify'),'[]',
            'trust_and_run',?2,'user','desktop','writer-trust',1,2,1)",
        params![run, json!({"confirm":gate}).to_string()],
    )?;
    let audit_seq = approval_audit::append(
        &tx,
        &AuditEntry {
            action: "verify.trust".into(),
            target_id: profile.id.clone(),
            tier: "t2".into(),
            actor_kind: "user".into(),
            channel: "desktop".into(),
            actor_device_id: None,
            webauthn_used: false,
            request_id: Some("writer-trust".into()),
            outcome: "succeeded".into(),
            detail: json!({"config_sha256":profile.config_sha256,"runId":run,
                "decisionId":"verify-trust","confirm":gate}),
            occurred_at: 2,
        },
    )?;
    mark_trusted(&tx, "p1", &profile.id, &actor, audit_seq)?;
    tx.commit()?;

    let latest_outbox = || -> rusqlite::Result<(String, String)> {
        lab.sql.query_row(
            "SELECT kind,summary_json FROM companion_outbox WHERE run_id=?1 ORDER BY seq DESC LIMIT 1",
            [run],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
    };
    lab.db
        .apply_transition(
            run,
            0,
            RunPatch {
                state: Some(OrchestrationState::Execution),
                ..Default::default()
            },
            vec![],
            vec![],
            vec![],
            vec![],
        )
        .await?;
    let events = lab.db.events_since(run, 0, 100).await?;
    let changed = events
        .iter()
        .find(|e| e.kind == "run.changed")
        .ok_or("run change")?;
    let plain = project(changed).ok_or("plain run projection")?;
    assert_eq!(latest_outbox()?, ("run.state".into(), plain.summary_json));

    let completed = span(&lab, "p1").await?;
    lab.db
        .complete_span(
            &completed,
            SpanCompletion {
                state: SpanState::Done,
                exit_code: Some(0),
                error_code: None,
                external_approval_only: false,
                error_message: None,
                final_text: None,
            },
            [0; 32],
            Some(SpanUsage {
                input: Some(12),
                output: None,
                cached: None,
                source_seq: 1,
                occurred_at: 1,
            }),
        )
        .await?;
    span(&lab, "p1").await?;
    // Recovery writes a newer run.state without replacing the pending budget decision.
    let reopened = Storage::init(&lab.paths)?;
    let events = reopened.events_since(run, 0, 100).await?;
    let event = |kind| events.iter().find(|e| e.kind == kind).ok_or(kind);
    let opened = event("decision.opened")?;
    let exceeded = event("budget.exceeded")?;
    assert_eq!(exceeded.payload["dims"], json!(["tokens"]));
    assert_eq!(exceeded.payload["exceededDims"], json!(["tokens"]));
    assert_eq!(exceeded.payload["used"]["tokens"], 12);
    assert_eq!(exceeded.payload["limits"]["maxTokens"], 10);
    let interrupted = event("run.interrupted")?;
    assert!(opened.seq < interrupted.seq && exceeded.seq < interrupted.seq);
    let (kind, raw) = latest_outbox()?;
    assert_eq!(kind, "run.state");
    assert_eq!(
        raw,
        project(interrupted)
            .ok_or("replayed run projection")?
            .summary_json
    );
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&raw)?,
        json!({"type":"run.state","runId":run,"interrupted":1,"state":"pending",
        "kind":"budget_exceeded","decisionId":opened.payload["decision"],
        "rev":opened.payload["rev"],"opens":"budget","tier":"t2",
        "maxTokens":10,"consumedTokens":12,"options":[
            {"id":"raise_budget","title":"raise_budget","recommended":false},
                {"id":"accept_current","title":"accept_current","recommended":false},
                {"id":"stop","title":"stop","recommended":false}
        ]}),
    );

    reopened
        .insert_card_verification(CardVerification {
            id: String::new(),
            task_card_id: card.clone(),
            attempt: 1,
            round: 0,
            profile_id: profile.id,
            harvest_sha: None,
            check_id: "test".into(),
            level: Some(VerifyLevel::Unit),
            status: VerifyCheckStatus::Passed,
            exit_code: Some(0),
            duration_ms: Some(0),
            log_sha256: None,
            log_bytes: None,
            excerpt: None,
            full_artifact_id: None,
            started_at: interrupted.created_at,
            ended_at: Some(interrupted.created_at),
        })
        .await?;
    let events = reopened.events_since(run, interrupted.seq, 100).await?;
    let verified = events
        .iter()
        .find(|e| e.kind == "verify.finished")
        .ok_or("verify event")?;
    let plain = project(verified).ok_or("verify projection")?;
    assert_eq!(
        latest_outbox()?,
        ("verify.result".into(), plain.summary_json)
    );
    Ok(())
}

#[tokio::test]
async fn w5_sandbox_withdrawal_never_sets_dispatched_at() -> Result {
    let lab = Lab::new()?;
    let rig = engine::Rig::new(&lab, engine::Barrier::None)?;
    lab.sql.execute("UPDATE exe_caps SET caps_json=json_set(caps_json,'$.sandbox.declared',json_object('kind','wrappable'))",[])?;
    let run = rig.start(&lab, true, false, false).await?;
    let view = rig
        .until(&run, |v| {
            v.ended_at.is_some() || v.state == OrchestrationState::AwaitingDecision
        })
        .await?;
    let events = lab.db.events_since(&run, 0, 100).await?;
    assert!(events.iter().any(|e| e.kind == "step.withheld"
        && e.payload["reason"] == "sandbox"
        && e.payload["step"] == view.steps[0].id));
    assert!(!events.iter().any(|e| e.kind == "step.dispatched"));
    let span = lab
        .db
        .get_span(view.steps[0].span_id.as_deref().ok_or("span")?)
        .await?
        .ok_or("span")?;
    assert_eq!(span.view.state, SpanState::Interrupted);
    assert!(span.dispatched_at.is_none());
    rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn w10_startup_import_is_atomic_and_repeatable() -> Result {
    use arr_kernel::{ipc::dto::*, runner::contract::RunnerSet, runs::RunService};
    for source in ["none", "shadow"] {
        let lab = Lab::new()?;
        let triage = TriageView {
            level: TriageLevel::L1,
            score_x10: 6,
            band: TriageBand::Clear,
            reasons: vec![],
            llm_reviewed: false,
            llm_span_id: None,
        };
        let saved=json!({"_runtime":{"version":1,"initial":triage,"decision_ids":[],"events":[{"at":1,"max_allowed":false,"max_verified":null,"action":"Start"}]},"diff":"preserve me"}).to_string();
        let run = lab
            .db
            .create_run(NewRun {
                session_id: "p1".into(),
                user_prompt: "takeover".into(),
                refs: vec![],
                mode: Default::default(),
                execution: ExecutionMode::PlanOnly,
                pins: Default::default(),
                review: Default::default(),
                aliases_revision: "test".into(),
                triage: Some(triage),
                route: vec![],
            })
            .await?
            .view
            .id;
        lab.sql.execute(
            "UPDATE orchestration_runs SET event_authority=?1 WHERE id=?2",
            params![source, run],
        )?;
        lab.sql.execute("INSERT INTO orchestration_steps(id,run_id,seq,phase,kind,role,state,output_json,created_at)
            VALUES (?1,?2,1,'planning','proposal',?3,'pending',?4,1)",
            params![new_id(),run,arr_kernel::storage::lane::lane_code(Slot::Planner),saved])?;
        let db = Storage::init(&lab.paths)?;
        let recover = || async {
            let engine = OrchestratorEngine::new(
                db.clone(),
                RunService::new(&lab.paths, |_| {}),
                RunnerSet::default(),
            );
            engine
                .recover_active_dags(Arc::new(serde_json::from_str(include_str!(
                    "../../../config/model-aliases.e2e.json"
                ))?))
                .await?;
            engine.shutdown().await;
            Ok::<_, Box<dyn std::error::Error>>(())
        };
        let authority = || {
            lab.sql.query_row(
                "SELECT event_authority FROM orchestration_runs WHERE id=?1",
                [&run],
                |r| r.get::<_, String>(0),
            )
        };
        let before = db.events_since(&run, 0, 100).await?.len();
        lab.sql.execute_batch(
            "CREATE TRIGGER reject_snapshot BEFORE INSERT ON run_events WHEN NEW.kind='snapshot'
            BEGIN SELECT RAISE(ABORT, 'before commit'); END;",
        )?;
        recover().await?;
        assert_eq!(authority()?, source);
        assert_eq!(db.events_since(&run, 0, 100).await?.len(), before);
        assert_eq!(
            lab.sql.query_row(
                "SELECT count(*) FROM run_event_blobs WHERE run_id=?1",
                [&run],
                |r| r.get::<_, u32>(0)
            )?,
            0
        );
        lab.sql.execute_batch("DROP TRIGGER reject_snapshot")?;
        recover().await?;
        assert_eq!(authority()?, "primary");
        recover().await?;
        let events = db.events_since(&run, 0, 100).await?;
        assert_eq!(events.len(), before + 2);
        let imported = &events[before];
        assert_eq!(imported.kind, "run.imported");
        assert_eq!(imported.payload["source"], "journal.v1");
        assert_eq!(
            imported.payload["source_sha256"]
                .as_str()
                .ok_or("sha")?
                .len(),
            64
        );
        assert_eq!(events[before + 1].kind, "snapshot");
        let raw: String = lab.sql.query_row(
            "SELECT output_json FROM orchestration_steps WHERE run_id=?1 AND seq=1",
            [&run],
            |r| r.get(0),
        )?;
        assert_eq!(raw, saved);
        assert_eq!(db.legacy_run_outputs(&run).await?.diffs[&1], "preserve me");
        assert!(db
            .get_run_view(&run)
            .await?
            .decisions
            .iter()
            .any(|d| d.kind == DecisionKind::AppRestarted && d.state == DecisionState::Pending));
    }
    Ok(())
}
