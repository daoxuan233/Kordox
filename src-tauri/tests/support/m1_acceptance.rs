//! Run the acceptance flows with the actual optional modules at the composition root.
use super::*;
use arr_kernel::storage::repo::card_worktrees::State;
use arr_kernel_api::{ConfirmGate, ConfirmReason};
use rusqlite::{params, Connection};
use std::collections::BTreeMap;

async fn checkpoint(lab: &Lab, run: &str, kind: DecisionKind) -> TestResult<OrchestrationRunView> {
    let view = lab
        .until(run, |v| {
            matches!(
                v.state,
                OrchestrationState::AwaitingDecision
                    | OrchestrationState::Completed
                    | OrchestrationState::Failed
                    | OrchestrationState::Cancelled
            )
        })
        .await?;
    let pending = view
        .decisions
        .iter()
        .find(|d| d.state == DecisionState::Pending);
    assert_eq!(
        pending.map(|d| d.kind),
        Some(kind),
        "{}",
        lab.diagnostics(run).await
    );
    Ok(view)
}

#[tokio::test]
async fn gemini_heals_once_with_audited_consent_and_l0() -> TestResult {
    // The fake CLI speaks the existing JSONL test protocol. Provider, model,
    // edit proof and the absence of a native sandbox are independent inputs.
    let (mut lab, _) = verify_fixture(
        r#"version = 1
[defaults]
mode = "required"
self_heal_max = 1
[[check]]
id = "canary"
level = "unit"
run = ["git", "grep", "--fixed-strings", "repaired", "--", "source.txt"]
"#,
    )
    .await?;
    // Keep the pinned built-in executable ID so BE-N3 catalog verification passes;
    // provider, model, edit proof and the absence of a native sandbox stay independent.
    let mut driver = lab.base["executables"]["codex"].take();
    driver["supportsProviders"] = json!(["google"]);
    lab.base["executables"] = json!({"codex": driver});
    let mut alias = lab.base["aliases"]["carbon"].take();
    alias["executable"] = json!("codex");
    lab.base["aliases"] = json!({"carbon": alias});
    let defaults = lab.base["roles"]["gemini"].clone();
    for role in require(lab.base["roles"].as_object_mut())?.values_mut() {
        *role = defaults.clone();
    }
    let sql = Connection::open(&lab.paths.db_path)?;
    let mut caps = ExeCaps::default();
    caps.headless_edit.declared = Some(true);
    caps.headless_edit.verified = Some(serde_json::from_value(json!({
        "via": "probe:local", "at": 1, "probeVersion": ExeCaps::PROBE_VERSION
    }))?);
    caps.sandbox.declared = Some(serde_json::from_value(json!({"kind": "wrappable"}))?);
    caps.sandbox.verified = caps.headless_edit.verified.clone();
    assert!(!caps.sandboxed("local"));
    sql.execute(
        "INSERT OR REPLACE INTO exe_caps(executable_id,device_id,caps_json,probe_version,verified_via,verified_at)
         VALUES ('codex','local',?1,?2,'probe:local',1)",
        params![serde_json::to_string(&caps)?, ExeCaps::PROBE_VERSION],
    )?;
    let seat = ExecutionSeat {
        executable_id: "codex".into(),
        alias_id: "carbon".into(),
        device_id: "local".into(),
        effort: Effort::High,
    };
    let mut graph = builtin_layout_design_template();
    graph.id = "single-vendor".into();
    graph.builtin = false;
    graph
        .nodes
        .retain(|n| matches!(n.id.as_str(), "executor" | "r3" | "summarize"));
    for n in &mut graph.nodes {
        n.binding = Some(NodeBinding {
            seats: vec![seat.clone()],
            ..Default::default()
        });
    }
    graph.edges.retain(|edge| {
        graph.nodes.iter().any(|n| n.id == edge.from) && graph.nodes.iter().any(|n| n.id == edge.to)
    });
    graph.gates.retain(|g| g.id == "r3");
    // Auto proposes all layers for a single family, not just L0.
    let doc = lab
        .db
        .save_workflow_document(WorkflowSaveTemplate {
            graph,
            smdp: Some(SmdpConfig {
                mode: SmdpMode::Custom,
                layers: vec![SmdpLayer::L0],
                ..Default::default()
            }),
        })
        .await?;
    let reply = include_str!("../fixtures/orch_scripts/codex.jsonl");
    for (attempt, body) in [(1, "broken\n"), (2, "repaired\n")] {
        let name = format!("version-{attempt}.txt");
        fs::write(lab.script.join(&name), body)?;
        fs::write(
            lab.script.join(format!("gemini.{attempt}.ops")),
            format!("write\tsource.txt\t{name}\n"),
        )?;
        fs::write(lab.script.join(format!("gemini.{attempt}.jsonl")), reply)?;
    }
    let verdict = "```json arrangement-review/v1\n{\"verdict\":\"pass\",\"points\":[]}\n```";
    let review = json!({"type":"item.completed","item":{
        "id":"review","type":"agent_message","text":verdict
    }});
    fs::write(
        lab.script.join("gemini-review.1.jsonl"),
        format!("{review}\n{{\"type\":\"turn.completed\"}}\n"),
    )?;
    fs::write(lab.script.join("gemini-review.2.jsonl"), reply)?;
    let kernel = lab
        .kernel_builder()
        .with_module(Arc::new(arr_mod_isolation::IsolationModule))
        .with_module(Arc::new(arr_mod_smdp::SmdpModule))
        .build()?;
    let exec = runner::ExecServices::from_capabilities(kernel.capabilities());
    let runs = RunService::new(&lab.paths, |_| {}).with_kernel(&kernel);
    #[cfg(feature = "mod-sandbox")]
    let runs = lab.sandboxed_runs(runs, &exec)?;
    kernel.execution_hooks().bind_reviews(&runs);
    let engine = OrchestratorEngine::new(lab.db.clone(), runs, runner::local_with_exec(exec))
        .with_write_locks(lab.locks.clone());
    let mut req = lab.request(&doc.graph.id);
    req.refs = vec!["source.txt".into()];
    let id = engine.start(lab.config()?, req).await?.run_id;
    let trust = checkpoint(&lab, &id, DecisionKind::VerifyUntrusted).await?;
    confirmed_decision(&lab, &engine, &trust, DecisionChoiceKind::TrustAndRun).await?;
    let consent = checkpoint(&lab, &id, DecisionKind::SeatConfirm).await?;
    let mut answer = decision(&consent, DecisionChoiceKind::ConfirmSeat)?;
    let challenge = require(
        engine
            .decide_as(desktop_owner(), Some(lab.config()?), answer.clone())
            .await
            .err(),
    )?;
    assert_eq!(challenge.code, ErrorCode::ConfirmationRequired);
    let gate: ConfirmGate = serde_json::from_value(require(challenge.detail)?)?;
    assert_eq!(gate.reason, ConfirmReason::UnsandboxedWrite);
    assert!(!lab.script.join("calls.log").exists());
    answer.confirm = Some(gate);
    let request_id = answer.request_id.clone();
    engine
        .decide_as(desktop_owner(), Some(lab.config()?), answer)
        .await?;
    let done = lab.completed(&id).await?;
    let card = require(done.task_cards.iter().find(|c| c.verify_round == Some(1)))?;
    assert_eq!(card.exec_state, CardExecState::Passed);
    assert_eq!(card.verify_state, Some(VerifyState::Passed));
    assert_eq!(card.attempts, 2);
    assert!(done
        .reviews
        .iter()
        .any(|r| r.verdict == Some(ReviewVerdict::Pass)));
    assert!(done.route.iter().all(|r| r.seat.as_ref() == Some(&seat)));
    let spans: (u32, u32) = sql.query_row(
        "SELECT count(*),sum(provider='google' AND cli_model='gemini'
                AND executable='codex' AND state='done')
         FROM execution_spans WHERE turn_id=?1",
        [&done.turn_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(spans, (4, 4));
    let mut checks = sql.prepare(
        "SELECT attempt,verify_round,state,exit_code FROM card_verifications
         WHERE task_card_id=?1 AND check_id='canary' ORDER BY verify_round",
    )?;
    let rows = checks
        .query_map([&card.id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get::<_, String>(2)?, r.get(3)?))
        })?
        .collect::<rusqlite::Result<Vec<(i32, i32, String, i32)>>>()?;
    assert_eq!(
        rows,
        [
            (1, 0, "failed".to_owned(), 1),
            (2, 1, "passed".to_owned(), 0)
        ]
    );
    let calls = fs::read_to_string(lab.script.join("calls.log"))?;
    let heal: Value = serde_json::from_str(require(calls.lines().nth(1))?)?;
    assert_eq!(heal["role"], "gemini");
    assert!(require(heal["prompt"].as_str())?.contains("Check canary"));
    let score: String = sql.query_row(
        "SELECT smdp_json FROM orchestration_runs WHERE id=?1",
        [&id],
        |r| r.get(0),
    )?;
    let score: SmdpView = serde_json::from_str(&score)?;
    assert_eq!(score.level, Some(SmdpLayer::L0));
    assert_eq!(score.family_count, 1);
    assert!(score.same_family && !score.reason.trim().is_empty());
    assert_eq!(done.smdp.as_ref(), Some(&score));
    let grants: u32 = sql.query_row(
        "SELECT count(*) FROM approval_audit WHERE request_id=?1 AND tier='t2'
         AND action='run.unsandboxed_write' AND outcome='succeeded'
         AND json_extract(detail_json,'$.runId')=?2",
        params![request_id, id],
        |r| r.get(0),
    )?;
    assert_eq!(grants, 1);
    assert_eq!(fs::read(lab.project.join("source.txt"))?, b"seed\n");
    engine.shutdown().await;
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
struct Snapshot {
    refs: BTreeMap<String, String>,
    head: Vec<u8>,
    status: Vec<u8>,
}

fn snapshot(project: &Path) -> TestResult<Snapshot> {
    let refs = git_stdout(
        project,
        &["for-each-ref", "--format=%(refname) %(objectname)"],
    )?;
    let mut map = BTreeMap::new();
    for line in std::str::from_utf8(&refs)?.lines() {
        let (name, sha) = require(line.split_once(' '))?;
        map.insert(name.into(), sha.into());
    }
    Ok(Snapshot {
        refs: map,
        head: git_stdout(project, &["rev-parse", "HEAD"])?,
        status: git_stdout(project, &["status", "--porcelain=v2"])?,
    })
}

async fn writer(ops: &str) -> TestResult<Lab> {
    let mut lab = Lab::new().await?;
    lab.codex()?;
    let mut edit = node("write", WorkflowNodeKind::Execute, Some("codex"));
    edit.write_permission = WriteScope::SandboxWrite;
    lab.db
        .save_workflow_template(template("boundary", vec![edit], vec![]))
        .await?;
    fs::write(lab.script.join("codex.1.ops"), ops)?;
    fs::write(
        lab.script.join("codex.1.jsonl"),
        include_str!("../fixtures/orch_scripts/codex.jsonl"),
    )?;
    Ok(lab)
}

async fn risk(outside: bool) -> TestResult<ConfirmGate> {
    use sha2::{Digest, Sha256};
    let mut ops = String::from("write\tsource.txt\tentropy.txt\n");
    if outside {
        ops.push_str("write\tsrc/outside.rs\tupdated.txt\n");
        ops.push_str("write\t.github/workflows/ci.yml\tupdated.txt\n");
        ops.push_str("write\tCargo.lock\tupdated.txt\n");
    }
    let lab = writer(&ops).await?;
    let token = ["Q8fXzM1h", "YtJs5LUv", "b2cWdZp6", "T0nGk7ER"].concat();
    fs::write(lab.script.join("entropy.txt"), format!("{token}\n"))?;
    let engine = lab.engine()?;
    let mut req = lab.request("boundary");
    req.refs = vec!["source.txt".into()];
    let id = engine.start(lab.config()?, req).await?.run_id;
    let view = checkpoint(&lab, &id, DecisionKind::HarvestFindings).await?;
    let trees = lab.db.card_worktrees(&id).await?;
    assert_eq!(trees.len(), 1);
    let tree = &trees[0];
    assert_eq!(tree.state, State::Harvested);
    let risks = lab.db.harvest_findings(&tree.id).await?;
    assert!(risks
        .iter()
        .all(|f| f.class == "risk" && f.resolution == "open"));
    let fingerprint = hex::encode(Sha256::digest(token.as_bytes()));
    assert!(risks
        .iter()
        .any(|f| f.check_id == "secret" && f.fingerprint == fingerprint));
    if outside {
        for (check, path) in [
            ("write_scope", "src/outside.rs"),
            ("ci_lockfile", ".github/workflows/ci.yml"),
            ("ci_lockfile", "Cargo.lock"),
        ] {
            assert!(risks
                .iter()
                .any(|f| f.check_id == check && f.path.as_deref() == Some(path)));
        }
    } else {
        assert_eq!(risks.len(), 1);
    }
    let mut accept = decision(&view, DecisionChoiceKind::AcceptFindings)?;
    let mut before = snapshot(&lab.project)?;
    let err = require(
        engine
            .decide_as(desktop_owner(), Some(lab.config()?), accept.clone())
            .await
            .err(),
    )?;
    assert_eq!(err.code, ErrorCode::ConfirmationRequired);
    assert_eq!(before, snapshot(&lab.project)?);
    assert_eq!(lab.db.card_worktrees(&id).await?[0].state, State::Harvested);
    let detail = require(err.detail)?;
    let tier = if outside { "t3" } else { "t2" };
    assert_eq!(detail["tier"], tier);
    assert_eq!(detail["harvest"]["cardWorktreeId"], tree.id);
    assert_eq!(detail["harvest"]["findings"], json!(risks));
    assert!(!detail.to_string().contains(&token));
    let gate: ConfirmGate = serde_json::from_value(detail)?;
    assert_eq!(gate.reason, ConfirmReason::HarvestFindings);
    accept.confirm = Some(gate.clone());
    engine
        .decide_as(desktop_owner(), Some(lab.config()?), accept)
        .await?;
    lab.completed(&id).await?;
    assert_eq!(
        lab.db.card_worktrees(&id).await?[0].state,
        State::MergedToRun
    );
    let sql = Connection::open(&lab.paths.db_path)?;
    let accepted: i64 = sql.query_row(
        "SELECT count(*) FROM harvest_findings f JOIN approval_audit a ON a.seq=f.approval_audit_seq
         WHERE f.card_worktree_id=?1 AND f.resolution='accepted' AND a.tier=?2
           AND a.action='harvest.findings_accepted' AND a.outcome='succeeded'
           AND instr(a.detail_json,?3)=0",
        params![tree.id, tier, token],
        |r| r.get(0),
    )?;
    assert_eq!(usize::try_from(accepted)?, risks.len());
    let target: String = sql.query_row(
        "SELECT 'refs/heads/' || branch FROM project_worktrees WHERE run_id=?1",
        [&id],
        |r| r.get(0),
    )?;
    let mut after = snapshot(&lab.project)?;
    let parent = require(before.refs.remove(&target))?;
    let merged = require(after.refs.remove(&target))?;
    assert_ne!(parent, merged);
    assert_eq!(before, after);
    assert_eq!(
        git_stdout(&lab.project, &["rev-parse", &format!("{merged}^")])?,
        format!("{parent}\n").as_bytes()
    );
    assert_eq!(
        git_stdout(&lab.project, &["show", &format!("{merged}:source.txt")])?,
        format!("{token}\n").as_bytes()
    );
    if outside {
        for path in ["src/outside.rs", ".github/workflows/ci.yml", "Cargo.lock"] {
            assert_eq!(
                git_stdout(&lab.project, &["show", &format!("{merged}:{path}")])?,
                b"updated\n"
            );
        }
    }
    engine.shutdown().await;
    Ok(gate)
}

#[tokio::test]
async fn in_scope_entropy_requires_t2() -> TestResult {
    risk(false).await?;
    Ok(())
}

#[tokio::test]
async fn scope_escalates_to_t3_but_hook_integrity_cannot_be_approved() -> TestResult {
    let risk_gate = risk(true).await?;
    // The fake CLI cannot traverse out of a linked checkout. Mutate only the
    // disposable repo's common hook while the child is held inside the edit.
    let lab = writer("wait\trelease\n").await?;
    let hook = lab.project.join(".git/hooks/pre-commit");
    fs::create_dir_all(require(hook.parent())?)?;
    fs::write(&hook, b"original\n")?;
    let engine = lab.engine()?;
    let mut req = lab.request("boundary");
    req.refs = vec!["source.txt".into()];
    let id = engine.start(lab.config()?, req).await?.run_id;
    lab.wait_for(&id, "writer entered checkout", || async {
        Ok(lab.script.join("calls.log").is_file().then_some(()))
    })
    .await?;
    let before = snapshot(&lab.project)?;
    fs::write(&hook, b"tampered\n")?;
    fs::write(lab.script.join("release"), b"")?;
    let view = checkpoint(&lab, &id, DecisionKind::StepFailure).await?;
    assert_eq!(fs::read(&hook)?, b"original\n");
    let trees = lab.db.card_worktrees(&id).await?;
    assert_eq!(trees[0].state, State::Failed);
    let findings = lab.db.harvest_findings(&trees[0].id).await?;
    let hook_finding = require(findings.iter().find(|f| {
        f.class == "integrity"
            && f.check_id == "git_integrity"
            && f.path.as_deref() == Some("common/hooks/pre-commit")
    }))?;
    assert_eq!(hook_finding.resolution, "auto_restored");
    let mut req = decision(&view, DecisionChoiceKind::AcceptFindings)?;
    // No integrity digest is issued. Even a real server-issued T3 risk
    // confirmation must be refused before digest validation.
    req.confirm = Some(risk_gate);
    let err = require(
        engine
            .decide_as(desktop_owner(), Some(lab.config()?), req)
            .await
            .err(),
    )?;
    assert_eq!(err.code, ErrorCode::GuardForbidden);
    let sql = Connection::open(&lab.paths.db_path)?;
    let blocked: bool = sql.query_row(
        "SELECT EXISTS(SELECT 1 FROM harvest_findings f JOIN approval_audit a
         ON a.seq=f.approval_audit_seq WHERE f.id=?1 AND f.resolution='auto_restored'
         AND a.action='harvest.integrity' AND a.outcome='forbidden')",
        [&hook_finding.id],
        |r| r.get(0),
    )?;
    assert!(blocked);
    let copy = lab.paths.data_dir.join("integrity.db");
    sql.execute("VACUUM INTO ?1", [require(copy.to_str())?])?;
    let err = Connection::open(copy)?
        .execute(
            "UPDATE harvest_findings SET resolution='accepted' WHERE id=?1",
            [&hook_finding.id],
        )
        .err()
        .ok_or("SQLite accepted an integrity finding")?;
    assert_eq!(
        err.sqlite_error().map(|e| e.extended_code),
        Some(rusqlite::ffi::SQLITE_CONSTRAINT_CHECK)
    );
    assert_eq!(before, snapshot(&lab.project)?);
    engine.shutdown().await;
    Ok(())
}
