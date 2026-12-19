#[allow(dead_code)]
#[path = "fixtures/v12_m4/race_adversarial/mod.rs"]
mod adversarial;
#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[path = "fixtures/v12_m4/race_report/mod.rs"]
mod fixture;
#[allow(dead_code)]
#[path = "fixtures/v12_m4/race_schedule/mod.rs"]
mod race;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

// B15 keeps its golden assertion private to the integration target.
mod b15 {
    include!("v12_m4_evidence_bundle.rs");
    pub(super) fn assert_clean(text: &str) {
        clean(text);
    }
}

use arr_kernel::{
    companion::{admin, outbox, router::M4_FAIL_CLOSED},
    kernel::KernelBuilder,
    orchestrator::{
        events::{self, race_report::render_count_for_test, KernelEventSink},
        OrchestratorEngine,
    },
    storage::repo::{run_event_blobs, run_events},
};
use arr_kernel_api::{
    exec::ProcessLauncher,
    verify::{
        VerifierProvider, VerifyCheckOutcome, VerifyCheckStatus, VerifyInvocation, VerifyLogSink,
        VerifyProfileSpec, CAP_VERIFIER,
    },
    AppError, EventBus, KernelEvent, KernelModule, ModuleManifest, Registrar, TestOnly,
    TopicPattern,
};
use arr_types::{jcs::canonical_json, runner::contract::RawLine, types::TranscriptStream};
use engine::{Barrier, Rig};
use fixture::{counts, seed_score};
use race::count;
use rusqlite::params;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use support::{Lab, Result};

fn stored_matrix(m: &adversarial::Match) -> Result<Value> {
    let sha: String = m.lab.sql.query_row(
        "SELECT matrix_sha256 FROM race_reports WHERE run_id=?1 AND matrix_sha256 IS NOT NULL",
        [&m.id],
        |r| r.get(0),
    )?;
    let event = m.event()?;
    assert!(event.get("matrix").is_none());
    assert_eq!(event["matrixSha256"], sha);
    let body = run_event_blobs::get(&m.lab.sql, &m.id, &sha)?.ok_or("missing matrix blob")?;
    let matrix = serde_json::from_slice(&body)?;
    assert_eq!(body, canonical_json(&matrix)?.as_bytes());
    assert_eq!(sha, hex::encode(Sha256::digest(&body)));
    assert_eq!(matrix["seats"], json!(["a", "b", "c"]));
    Ok(matrix)
}

#[tokio::test]
async fn three_seat_race_end_to_end() -> Result {
    let mut m = adversarial::Match::launch(false, true).await?;
    m.rig.engine.start_race_reports().await?;
    m.tick().await?;
    m.tick().await?;
    assert_eq!(
        m.count("SELECT count(*) FROM merge_queue_entries WHERE source='race_winner'")?,
        1
    );
    assert_eq!(m.count("SELECT count(*) FROM model_race_stats")?, 3);
    assert_eq!(
        m.count("SELECT count(*) FROM run_events WHERE kind='race.report'")?,
        1
    );
    let matrix = stored_matrix(&m)?;
    let cases = matrix["cases"].as_array().ok_or("matrix cases")?;
    let pass = ["pass", "pass"];
    let fail = ["fail", "fail"];
    let error = ["error", "error"];
    let unstable = ["pass", "fail"];
    let expected = [
        ("a", "bad expectation", [fail, pass, pass]),
        ("a", "collection", [error; 3]),
        ("a", "two", [pass, fail, pass]),
        ("a", "unstable", [pass, unstable, unstable]),
        ("a", "zero", [pass; 3]),
        ("a", "one", [pass, fail, pass]),
        ("b", "bad expectation", [pass, fail, pass]),
        ("b", "collection", [error; 3]),
        ("b", "two", [pass; 3]),
        ("b", "unstable", [unstable, pass, unstable]),
        ("b", "zero", [pass; 3]),
        ("b", "one", [pass; 3]),
        ("c", "single", [fail, fail, pass]),
    ];
    assert_eq!(cases.len(), expected.len());
    for (row, (author, name, verdicts)) in cases.iter().zip(expected) {
        assert_eq!(row["author"], author);
        assert_eq!(row["case"]["name"], name);
        assert_eq!(row["verdicts"], json!(verdicts));
        assert_eq!(row["flaky"], name == "unstable");
        assert_eq!(
            row["valid"],
            matches!(name, "zero" | "one" | "two" | "single")
        );
    }
    assert_eq!(
        m.count(
            "SELECT count(*) FROM companion_outbox WHERE kind='run.state'
        AND json_extract(summary_json,'$.raceReport')=1"
        )?,
        1
    );
    let pending = admin::status_snapshot(&m.lab.db).await?.pending_count;
    let wake = serde_json::to_vec(&json!({"n": pending}))?;
    assert!(wake.len() <= 64);
    assert_eq!(wake, format!("{{\"n\":{pending}}}").as_bytes());

    m.lab.seed()?;
    m.lab.sql.execute(
        "UPDATE companion_devices SET scopes_json=json_array(
        (SELECT project_id FROM orchestration_runs WHERE id=?1))",
        [&m.id],
    )?;
    let session = m.lab.open().await?;
    let reply = m
        .lab
        .call(session, "race.report.get", json!({"runId":m.id}))
        .await?;
    let result = &reply["result"];
    let report = &result["report"];
    assert_eq!(report["schema"], "kordox.race-report/1", "{reply}");
    assert_eq!(report["tests"], json!({"valid":7,"flaky":2,"invalid":4}));
    assert_eq!(report["seats"].as_array().ok_or("seats")?.len(), 3);
    assert_eq!(report["seats"][0]["seatId"], "c");
    assert_eq!(report["seats"][0]["won"], true);
    assert_eq!(report["seats"][0]["scorePermille"], 1000);
    assert!(report["winner"]["queueEntryId"].is_string());
    let share = result["shareText"].as_str().ok_or("share")?;
    b15::assert_clean(share);
    assert!(
        share.contains("1000/1000") && share.contains("胜者") && share.contains("变异测试：未启用")
    );
    assert!(share.len() <= 1024);
    let desktop = m.lab.db.race_report_get(m.id.clone()).await?;
    assert_eq!(
        json!(desktop)["report"]["mutationScorePermille"],
        Value::Null
    );
    assert_eq!(
        json!(arr_ccp::wire::RaceReportGetResult::from(desktop)),
        *result
    );
    m.rig.engine.stop().await;
    Ok(())
}

const CASES_PER_SEAT: usize = 48;

#[derive(Clone)]
struct LargeSuite {
    probe: Arc<adversarial::Probe>,
    padding: usize,
}

impl KernelModule for LargeSuite {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "large-suite",
            version: "1",
            api: arr_kernel_api::API_REQ,
            requires: &[],
            provides: &[CAP_VERIFIER],
        }
    }

    fn register(&self, r: &mut dyn Registrar) -> std::result::Result<(), AppError> {
        let verifier: Arc<dyn VerifierProvider> = Arc::new(self.clone());
        r.provide_typed(CAP_VERIFIER, Arc::new(verifier))
    }
}

#[async_trait::async_trait]
impl VerifierProvider for LargeSuite {
    fn parse_profile(&self, config: &str) -> std::result::Result<VerifyProfileSpec, AppError> {
        self.probe.parse_profile(config)
    }

    async fn run_check(
        &self,
        _: &dyn ProcessLauncher,
        request: VerifyInvocation<'_>,
        log: &mut VerifyLogSink<'_>,
    ) -> std::result::Result<VerifyCheckOutcome, AppError> {
        let root = request.worktree;
        let padding = "x".repeat(self.padding);
        let mut xml = String::from("<testsuites>");
        for author in ["a", "b", "c"] {
            if !root.join(adversarial::DIR).join(author).exists() {
                continue;
            }
            let verdict =
                if root.join("impl-c").exists() || root.join(format!("impl-{author}")).exists() {
                    ""
                } else {
                    "<failure/>"
                };
            xml.push_str(&format!("<testsuite name='{author}'>"));
            for i in 0..CASES_PER_SEAT {
                xml.push_str(&format!(
                    "<testcase name='case-{i}-{padding}'>{verdict}</testcase>"
                ));
            }
            xml.push_str("</testsuite>");
        }
        xml.push_str("</testsuites>");
        assert!(xml.len() < 8 * 1024 * 1024);
        log(RawLine {
            stream: TranscriptStream::Stdout,
            bytes: xml.into_bytes(),
            received_at: 1,
        })?;
        Ok(VerifyCheckOutcome {
            status: VerifyCheckStatus::Passed,
            exit_code: Some(0),
        })
    }
}

fn winner_gate(m: &adversarial::Match, state: &str) -> Result {
    assert_eq!(
        m.lab.sql.execute(
            "INSERT INTO run_events(run_id,seq,kind,schema_version,payload_json,created_at)
         SELECT ?1,(SELECT max(seq)+1 FROM run_events WHERE run_id=?1),'contract.gate',1,
            json_object('taskCardId',id,'attempt',attempts,'state',?2),1000
         FROM task_cards WHERE title='c' AND run_id=?1",
            params![m.id, state],
        )?,
        1
    );
    Ok(())
}

async fn deferred_race(padding: usize) -> Result<(adversarial::Match, String)> {
    let mut m = adversarial::Match::launch(false, true).await?;
    m.rig.engine.stop().await;
    m.kernel = KernelBuilder::new(m.lab.db.clone())
        .with_module(Arc::new(m.rig.fixture.clone()))
        .with_module(Arc::new(LargeSuite {
            probe: m.probe.clone(),
            padding,
        }))
        .build()?;
    m.rig.engine = Arc::new(OrchestratorEngine::new(
        m.lab.db.clone(),
        m.runs.clone().with_kernel(&m.kernel),
        m.runners.clone(),
    ));
    winner_gate(&m, "stopped")?;
    m.rig.engine.start_race_reports().await?;
    m.tick().await?;
    let winner: String = m.lab.sql.query_row(
        "SELECT id FROM race_entries WHERE run_id=?1 AND seat_id='c' AND rank=1 AND queue_entry_id IS NULL",
        [&m.id], |r| r.get(0),
    )?;
    let (stored, payload): (String, String) = m.lab.sql.query_row(
        "SELECT json_extract(payload_json,'$.winnerEntryId'),payload_json
         FROM run_events WHERE run_id=?1 AND kind='race.scored'",
        [&m.id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(stored, winner);
    assert!(payload.len() < run_events::MAX_PAYLOAD_BYTES / 4);
    assert_eq!(
        OrchestratorEngine::race_followup_for_test(TestOnly::new(), &m.lab.sql, &m.id, 1000)?,
        (true, Some(winner.clone()))
    );
    assert_eq!(m.event()?["validTests"], 3 * CASES_PER_SEAT);
    Ok((m, winner))
}

#[tokio::test]
async fn large_matrix_keeps_deferred_winner_retryable() -> Result {
    let (m, winner) = deferred_race(64).await?;
    let matrix = stored_matrix(&m)?;
    assert!(canonical_json(&matrix)?.len() > run_events::MAX_PAYLOAD_BYTES);
    let cases = matrix["cases"].as_array().ok_or("matrix cases")?;
    assert_eq!(cases.len(), 3 * CASES_PER_SEAT);
    for author in ["a", "b", "c"] {
        assert_eq!(
            cases.iter().filter(|c| c["author"] == author).count(),
            CASES_PER_SEAT
        );
    }
    winner_gate(&m, "clean")?;
    m.tick().await?;
    let queued: String = m.lab.sql.query_row(
        "SELECT x.id FROM race_entries x JOIN merge_queue_entries q ON q.id=x.queue_entry_id
         WHERE x.run_id=?1 AND q.source='race_winner'",
        [&m.id],
        |r| r.get(0),
    )?;
    assert_eq!(queued, winner);
    m.rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn oversized_matrix_does_not_abort_scoring_or_reporting() -> Result {
    // Each JUnit document contains at most two authors (6 MiB of names),
    // but the combined matrix contains all three (9 MiB of names alone).
    let (m, winner) = deferred_race(64 * 1024).await?;
    let event = m.event()?;
    assert!(event.get("matrix").is_none() && event.get("matrixSha256").is_none());
    let valid: u32 = m.lab.sql.query_row(
        "SELECT valid_tests FROM race_reports WHERE run_id=?1 AND winner_entry_id=?2
         AND matrix_sha256 IS NULL",
        params![m.id, winner],
        |r| r.get(0),
    )?;
    assert_eq!(valid as usize, 3 * CASES_PER_SEAT);
    m.rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn matrix_reference_must_belong_to_scored_run_even_with_inline_fallback() -> Result {
    let lab = Lab::new()?;
    let rig = Rig::new(&lab, Barrier::None)?;
    let run = &lab.runs[0];
    let tx = lab.sql.unchecked_transaction()?;
    tx.execute(
        "UPDATE orchestration_runs SET event_authority='primary', events_schema=1 WHERE id=?1",
        [run],
    )?;
    let sha = run_event_blobs::put(&tx, &lab.runs[1], br#"{"cases":[]}"#)?;
    let score = json!({
        "outcome":"inconclusive", "validTests":0, "invalidTests":0, "flakyTests":1,
        "adversarialInsufficient":false, "matrixSha256":sha, "matrix":{"cases":[{}]}
    });
    run_events::append(&tx, run, "race.scored", 1, &score, None, 1000)?;
    tx.commit()?;
    let error = rig.engine.start_race_reports().await.unwrap_err();
    assert_eq!(error.message, "Invalid race report facts");
    assert_eq!(count(&lab, "SELECT count(*) FROM race_reports")?, 0);
    Ok(())
}

#[tokio::test]
async fn race_report_single_write() -> Result {
    let lab = Lab::new()?;
    let services = Rig::new(&lab, Barrier::None)?.services(&lab);
    let kernel = KernelBuilder::new(lab.db.clone()).build()?;
    let mut stream = kernel
        .events()
        .subscribe(TopicPattern::new("kernel.race.report"));
    let projector =
        outbox::spawn_outbox_projector(kernel.events(), lab.db.clone(), lab.clock.clone());
    let kernel = Arc::new(tokio::sync::Mutex::new(kernel));
    let sink = KernelEventSink::new(tokio::runtime::Handle::current(), {
        let kernel = kernel.clone();
        move |request| {
            let kernel = kernel.clone();
            async move { request.dispatch(kernel.lock().await.events()).await }
        }
    });
    let engine = OrchestratorEngine::new(lab.db.clone(), services.runs, services.runners)
        .with_kernel_events(sink.clone());
    engine.start_race_reports().await?;
    let run = &lab.runs[0];
    engine.after_scored_for_test(TestOnly::new(), run).await?;
    assert_eq!(count(&lab, "SELECT count(*) FROM race_reports")?, 0);
    seed_score(&lab, 2, None)?;
    let before = count(&lab, "SELECT count(*) FROM companion_outbox")?;
    for _ in 0..2 {
        engine.after_scored_for_test(TestOnly::new(), run).await?;
    }
    // Simulate restoring an older projection without rewinding the event stream.
    lab.sql
        .execute("DELETE FROM race_reports WHERE run_id=?1", [run])?;
    engine.start_race_reports().await?;
    let ready = tokio::time::timeout(Duration::from_secs(2), stream.recv())
        .await?
        .ok_or("missing ready")?;
    assert!(matches!(&ready.payload,KernelEvent::RaceReportReady{run_id} if run_id==run));
    assert!(outbox::project_event(&ready.payload).is_none());
    assert!(
        tokio::time::timeout(Duration::from_millis(100), stream.recv())
            .await
            .is_err()
    );
    let events = run_events::list_after(&lab.sql, run, 0, 10)?;
    assert_eq!(events.len(), 2);
    let report = &events[1];
    assert_eq!(report.kind, "race.report");
    assert_eq!(report.idempotency_key, Some(format!("race.report:{run}")));
    let digest: String =
        lab.sql
            .query_row("SELECT report_sha256 FROM race_reports", [], |row| {
                row.get(0)
            })?;
    assert_eq!(
        report.payload,
        json!({"reportSha256":digest,"outcome":"inconclusive","windowEnded":false})
    );
    let summary: String =
        lab.sql
            .query_row("SELECT summary_json FROM companion_outbox", [], |row| {
                row.get(0)
            })?;
    assert_eq!(
        events::project(report).ok_or("projection")?.summary_json,
        summary
    );
    assert_eq!(
        serde_json::from_str::<Value>(&summary)?,
        json!({"type":"run.state","runId":run,"raceReport":true})
    );
    sink.publish(ready.payload).await?;
    engine.shutdown().await;
    drop(sink);
    drop(kernel);
    tokio::time::timeout(Duration::from_secs(10), projector).await??;
    assert_eq!(
        count(&lab, "SELECT count(*) FROM companion_outbox")?,
        before + 1
    );
    assert_eq!(
        count(
            &lab,
            "SELECT count(*) FROM race_reports WHERE matrix_sha256 IS NULL"
        )?,
        1
    );
    Ok(())
}

#[tokio::test]
async fn failed_append_rolls_back_and_startup_repairs_only_missing_reports() -> Result {
    let lab = Lab::new()?;
    let rig = Rig::new(&lab, Barrier::None)?;
    rig.engine.start_race_reports().await?;
    let matrix = json!({"seats":["s0","s1"],"cases":[{"name":"case","results":["pass","fail"]}]});
    seed_score(&lab, 2, Some(matrix.clone()))?;
    lab.sql.execute_batch(
        "CREATE TRIGGER fail_report BEFORE INSERT ON run_events WHEN NEW.kind='race.report'
        BEGIN SELECT RAISE(ABORT,'forced failure'); END;",
    )?;
    assert!(rig
        .engine
        .after_scored_for_test(TestOnly::new(), &lab.runs[0])
        .await
        .is_err());
    let failed = counts(&lab)?;
    assert_eq!(failed["race_reports"], 0);
    assert_eq!(failed["run_event_blobs"], 0);
    assert_eq!(failed["companion_outbox"], 0);
    lab.sql.execute_batch("DROP TRIGGER fail_report")?;
    rig.engine.stop().await;
    let cold = Rig::new(&lab, Barrier::None)?;
    let (a, b) = tokio::join!(
        cold.engine.start_race_reports(),
        cold.engine.start_race_reports()
    );
    a?;
    b?;
    cold.engine
        .after_scored_for_test(TestOnly::new(), &lab.runs[0])
        .await?;
    let repaired = counts(&lab)?;
    assert_eq!(repaired["race_reports"], 1);
    assert_eq!(repaired["run_events"], 2);
    assert_eq!(repaired["companion_outbox"], 1);
    assert_eq!(repaired["run_event_blobs"], 1);
    let sha: String = lab
        .sql
        .query_row("SELECT matrix_sha256 FROM race_reports", [], |r| r.get(0))?;
    let body = run_event_blobs::get(&lab.sql, &lab.runs[0], &sha)?.ok_or("matrix")?;
    assert_eq!(body, canonical_json(&matrix)?.as_bytes());
    assert_eq!(sha, hex::encode(Sha256::digest(body)));
    Ok(())
}

#[tokio::test]
async fn startup_preserves_pending_decision_and_bounds_the_replay_marker() -> Result {
    let m = adversarial::Match::start(false).await?;
    m.lab.sql.execute(
        "UPDATE orchestration_runs SET origin_json=json_remove(origin_json,'$.race.adversarial') WHERE id=?1",
        [&m.id],
    )?;
    m.tick().await?;
    assert_eq!(m.event()?["outcome"], "inconclusive");
    let event = m.event()?;
    assert!(event.get("matrix").is_none() && event.get("matrixSha256").is_none());
    m.rig.engine.start_race_reports().await?;
    assert_eq!(
        m.count("SELECT count(*) FROM race_reports WHERE matrix_sha256 IS NULL")?,
        1
    );
    let mut event = run_events::list_after(&m.lab.sql, &m.id, 0, 200)?
        .into_iter()
        .find(|e| e.kind == "race.report")
        .ok_or("missing report")?;
    let saved: String = m.lab.sql.query_row(
        "SELECT summary_json FROM companion_outbox WHERE run_id=?1 AND json_extract(summary_json,'$.raceReport')=1",
        [&m.id], |r| r.get(0),
    )?;
    assert!(saved.len() <= 2048);
    assert_eq!(
        events::project(&event).ok_or("projection")?.summary_json,
        saved
    );
    let summary: Value = serde_json::from_str(&saved)?;
    assert_eq!(summary["kind"], "race_inconclusive");
    assert_eq!(summary["raceReport"], true);
    assert!(summary["decisionId"].is_string());
    event.payload["companionSummary"]["raceReport"] = json!("not a boolean");
    let fallback = events::project(&event).ok_or("projection")?;
    assert_eq!(
        serde_json::from_str::<Value>(&fallback.summary_json)?,
        json!({"type":"run.state","runId":m.id,"raceReport":true})
    );
    event.kind = "run.changed".into();
    event.payload["companionSummary"] = summary;
    let other = events::project(&event).ok_or("projection")?;
    assert!(!other.summary_json.contains("raceReport"));
    Ok(())
}

#[tokio::test]
async fn truncation_hashes_the_final_jcs_bytes() -> Result {
    let lab = Lab::new()?;
    let rig = Rig::new(&lab, Barrier::None)?;
    seed_score(&lab, 100, None)?;
    rig.engine.start_race_reports().await?;
    let (body,digest):(String,String)=lab.sql.query_row(
        "SELECT report_json,report_sha256 FROM race_reports WHERE schedule_id IS NULL AND window_key IS NULL",
        [],|r|Ok((r.get(0)?,r.get(1)?)))?;
    assert!(body.len() <= 16384);
    assert_eq!(hex::encode(Sha256::digest(&body)), digest);
    let report: Value = serde_json::from_str(&body)?;
    assert_eq!(report["truncated"], true);
    assert_eq!(body, canonical_json(&report)?);
    let seats = report["seats"].as_array().ok_or("seats")?;
    assert!(!seats.is_empty() && seats.len() < 100);
    for (i, s) in seats.iter().enumerate() {
        assert_eq!(s["seatId"], format!("s{i}"));
    }
    let share = lab
        .db
        .race_report_get(lab.runs[0].clone())
        .await?
        .share_text
        .ok_or("text")?;
    b15::assert_clean(&share);
    assert!(share.len() <= 1024);
    Ok(())
}

#[tokio::test]
async fn window_is_the_persisted_fire_not_the_current_clock() -> Result {
    let lab = Lab::new()?;
    let rig = Rig::new(&lab, Barrier::None)?;
    let s = rig.engine.race_schedule_upsert(race::request()?).await?;
    let pins = json!({"raceSchedule":{"scheduleId":s.id,"windowEndMs":42,"consentAuditSeq":1}});
    lab.sql.execute("UPDATE orchestration_runs SET pins_json=?1,state='cancelled',error_message='race_window_ended'
        WHERE id=?2",params![pins.to_string(),lab.runs[0]])?;
    lab.sql.execute("INSERT INTO race_schedule_fires(schedule_id,window_key,schedule_digest,run_id,state,created_at,fired_at)
        VALUES (?1,?2,?3,?4,'fired',0,1)",params![s.id,race::KEY,s.schedule_digest,lab.runs[0]])?;
    seed_score(&lab, 0, None)?;
    rig.engine.start_race_reports().await?;
    let report = lab
        .db
        .race_report_get(lab.runs[0].clone())
        .await?
        .report
        .ok_or("report")?;
    assert!(report.view.window_ended);
    assert_eq!(
        json!(report.view.window),
        json!({"scheduleId":s.id,"windowKey":race::KEY,"windowEndMs":42})
    );
    assert_eq!(count(&lab,"SELECT count(*) FROM race_reports WHERE window_ended=1 AND schedule_id IS NOT NULL AND window_key IS NOT NULL")?,1);
    Ok(())
}

#[tokio::test]
async fn ccp_checks_project_and_preserves_the_card_when_sharing_is_disabled() -> Result {
    let mut lab = Lab::new()?;
    let rig = Rig::new(&lab, Barrier::None)?;
    lab.seed()?;
    let session = lab.open().await?;
    let request = json!({"runId":lab.runs[0]});
    let foreign = json!({"runId":lab.runs[1]});
    let denied = lab.call(session, "race.report.get", foreign).await?;
    assert_eq!(
        denied["error"]["data"]["code"], "GUARD_FORBIDDEN",
        "{denied}"
    );
    let reply = lab
        .call(session, "race.report.get", request.clone())
        .await?;
    assert_eq!(
        reply["result"],
        json!({"report":null,"reportState":"enabled","shareText":null})
    );
    seed_score(&lab, 2, None)?;
    rig.engine.start_race_reports().await?;
    let on = lab
        .call(session, "race.report.get", request.clone())
        .await?;
    let text = on["result"]["shareText"].as_str().ok_or("shareText")?;
    b15::assert_clean(text);
    assert!(text.contains("gpt-6.2-sol"));
    let render_calls = |lab: &Lab| -> Result<usize> {
        let tx = lab.sql.unchecked_transaction()?;
        Ok(render_count_for_test(TestOnly::new(), &tx, &lab.runs[0])?)
    };
    assert_eq!(render_calls(&lab)?, 1);
    lab.db
        .feature_setting_set("evidence.report", json!({"v":1,"enabled":false}))
        .await?;
    let off = lab.call(session, "race.report.get", request).await?;
    assert_eq!(
        off["result"],
        json!({"report":on["result"]["report"],"reportState":"disabled","shareText":null})
    );
    assert_eq!(render_calls(&lab)?, 0);
    let desktop = lab.db.race_report_get(lab.runs[0].clone()).await?;
    assert!(desktop.report.is_some() && desktop.share_text.is_none());
    assert_eq!(
        json!(arr_ccp::wire::RaceReportGetResult::from(desktop)),
        off["result"]
    );
    Ok(())
}

#[tokio::test]
async fn memory_methods_reject_invalid_params_without_writes() -> Result {
    assert!(M4_FAIL_CLOSED.is_empty());
    let mut lab = Lab::new()?;
    lab.seed()?;
    let id = lab.open().await?;
    let before = counts(&lab)?;
    for name in ["memory.candidates.list", "memory.candidate.resolve"] {
        let result = lab.call(id, name, json!({"invalid":true})).await?;
        assert_eq!(result["error"]["code"], arr_ccp::wire::INVALID_PARAMS);
    }
    assert_eq!(counts(&lab)?, before);
    Ok(())
}

#[tokio::test]
async fn weekly_is_read_only_and_project_scoped() -> Result {
    let lab = Lab::new()?;
    let rig = Rig::new(&lab, Barrier::None)?;
    seed_score(&lab, 2, None)?;
    rig.engine.start_race_reports().await?;
    for (i, (outcome, project, at)) in [
        ("win", "p1", 1000),
        ("win", "p1", 1000),
        ("win", "p1", 1000),
        ("tie", "p1", 1000),
        ("loss", "p1", 1000),
        ("gate_fail", "p1", 1000),
        ("loss", "p1", 1000 - 604800000),
        ("win", "p2", 1000),
    ]
    .into_iter()
    .enumerate()
    {
        lab.sql.execute(
            "INSERT INTO model_race_stats(id,project_id,path_prefix,provider,model_family,outcome,valid_tests,recorded_at)
             VALUES(?1,?2,'src/','test','fam',?3,1,?4)",params![i.to_string(),project,outcome,at])?;
    }
    let before = counts(&lab)?;
    let version = || count(&lab, "PRAGMA data_version");
    let stamp = version()?;
    let week = lab.db.race_weekly_get("p1".into(), Some(1000)).await?;
    assert_eq!(
        (week.from, week.to, week.races),
        (1000 - 604800000, 1000, 1)
    );
    assert_eq!(
        json!(week.families),
        json!([{"family":"fam","wins":3,"ties":1,"losses":1,"gateFails":1}])
    );
    let (prefix, samples, _, lower) = lab
        .db
        .race_estimate_for_test(
            TestOnly::new(),
            "p1".into(),
            &["src/main.rs".into()],
            arr_types::ModelFamilyKey {
                provider: "test".into(),
                model_family: "fam".into(),
            },
            1000,
        )
        .await?;
    assert_eq!(
        json!(week.suggestions),
        json!([{"family":"fam","prefix":prefix,"samples":samples,"lowerBoundPermille":lower}])
    );
    let other = lab.db.race_weekly_get("p2".into(), Some(1000)).await?;
    assert_eq!(other.races, 0);
    assert!(other.suggestions.is_empty());
    assert_eq!(counts(&lab)?, before);
    assert_eq!(version()?, stamp);
    Ok(())
}
