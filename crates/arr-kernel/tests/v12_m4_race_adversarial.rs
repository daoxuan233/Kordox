#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[path = "fixtures/v12_m4/race_adversarial/mod.rs"]
mod fixture;
#[allow(dead_code)]
#[path = "fixtures/v12_m4/race_schedule/mod.rs"]
mod race;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use fixture::{Match, DIR};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{fs, sync::atomic::Ordering};
use support::Result;

#[tokio::test]
async fn three_seats_mean_by_author_and_round_half_up_on_scheduler_tick() -> Result {
    let m = Match::launch(false, true).await?;
    race::tick(&m.rig).await?;
    tokio::time::timeout(Duration::from_secs(45), async {
        while m.event().is_err() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await?;
    // A: (3/3 + 0/1)/2; B: (1/3 + 0/1)/2; C: (3/3 + 3/3)/2.
    assert_eq!(
        m.count("SELECT score_permille FROM race_entries WHERE seat_id='a'")?,
        500
    );
    assert_eq!(
        m.count("SELECT score_permille FROM race_entries WHERE seat_id='b'")?,
        167
    );
    assert_eq!(
        m.count("SELECT score_permille FROM race_entries WHERE rank=1 AND seat_id='c'")?,
        1000
    );
    assert_eq!(m.probe.launcher.calls.load(Ordering::SeqCst), 12);
    m.rig.engine.stop().await;
    Ok(())
}

#[tokio::test]
async fn previous_winner_tests_are_neither_frozen_nor_overlaid() -> Result {
    let m = Match::with_seats(
        false,
        &["w", "x"],
        &[
            ("w/old.txt", "old"),
            (".gitkeep", ""),
            ("x/edge.txt", "old-x"),
        ],
    )
    .await?;
    // The live target can advance between launch and scoring.
    let tests = m.lab.root.join(DIR);
    fs::write(tests.join("w/fresh.txt"), "w")?;
    engine::git(&m.lab.root, None, &["add", "."])?;
    engine::git(&m.lab.root, None, &["commit", "-m", "advance target"])?;

    m.tick().await?;
    assert_eq!(m.event()?["outcome"], "winner");
    assert_eq!(m.probe.calls.load(Ordering::SeqCst), 8);
    let entries = arr_kernel::storage::repo::race::entries(&m.lab.sql, &m.id)?;
    let w = entries
        .iter()
        .find(|e| e.seat_id == "w")
        .ok_or("missing w")?;
    let x = entries
        .iter()
        .find(|e| e.seat_id == "x")
        .ok_or("missing x")?;
    assert_eq!(w.frozen_tests_count, Some(1));
    let manifest =
        json!([{"path":format!("{DIR}/w/fresh.txt"),"sha256":hex::encode(Sha256::digest(b"w"))}]);
    let digest = hex::encode(Sha256::digest(arr_types::jcs::canonical_json(&manifest)?));
    assert_eq!(w.frozen_tests_sha256.as_ref(), Some(&digest));
    assert_eq!(x.frozen_tests_count, Some(2)); // modified edge.txt and new z.txt
    assert_eq!(
        (w.score_permille, x.score_permille),
        (Some(1000), Some(1000))
    );
    assert_eq!(fs::read(tests.join("w/old.txt"))?, b"old");
    assert!(tests.join(".gitkeep").is_file());
    Ok(())
}

#[tokio::test]
async fn rejected_test_tree_does_not_suppress_opponent_scoring() -> Result {
    let m = Match::start(false).await?;
    let harvest: String = m.lab.sql.query_row(
        "SELECT harvest_sha FROM card_worktrees WHERE task_card_id IN (SELECT id FROM task_cards WHERE title='a')",
        [],
        |r| r.get(0),
    )?;
    // Use Git modes so this exercises a real symlink even without Windows link privileges.
    let dir = tempfile::tempdir()?;
    let index = dir.path().join("index");
    let git = |args: &[&str]| engine::git(&m.lab.root, Some(&index), args);
    git(&["read-tree", &harvest])?;
    let blob = engine::oid(git(&["rev-parse", &format!("{harvest}:{DIR}/a/edge.txt")])?)?;
    git(&[
        "update-index",
        "--add",
        "--cacheinfo",
        &format!("120000,{blob},{DIR}/a/nested/link"),
    ])?;
    let tree = engine::oid(git(&["write-tree"])?)?;
    let commit = engine::oid(git(&["commit-tree", &tree, "-p", &harvest, "-m", "link"])?)?;
    m.lab.sql.execute(
        "UPDATE card_worktrees SET harvest_sha=?1 WHERE harvest_sha=?2",
        params![commit, harvest],
    )?;

    m.tick().await?;
    let event = m.event()?;
    assert_eq!(event["degraded"], true);
    assert_eq!(event["validTests"], 3);
    assert_eq!(m.probe.calls.load(Ordering::SeqCst), 4);
    assert_eq!(
        m.count("SELECT frozen_tests_count FROM race_entries WHERE seat_id='a'")?,
        0
    );
    assert_eq!(
        m.count("SELECT frozen_tests_count FROM race_entries WHERE seat_id='b'")?,
        2
    );
    assert_eq!(
        m.count("SELECT score_permille FROM race_entries WHERE seat_id='a'")?,
        1000
    );
    Ok(())
}

#[tokio::test]
async fn missing_pinned_head_is_not_an_empty_suite() -> Result {
    let m = Match::start(false).await?;
    m.lab.sql.execute(
        "UPDATE orchestration_runs SET origin_json=json_set(origin_json,'$.race.targetHead',?1) WHERE id=?2",
        params!["0".repeat(40), m.id],
    )?;
    assert!(m.tick().await.is_err());
    assert_eq!(m.count("SELECT count(*) FROM race_entries")?, 0);
    assert_eq!(
        m.count("SELECT count(*) FROM run_events WHERE kind='race.scored'")?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn frozen_suites_validity_scoring_and_sandbox_bound() -> Result {
    let m = Match::start(false).await?;
    fs::write(m.lab.root.join(".kordox/verify.toml"), "wrong profile")?;
    engine::git(&m.lab.root, None, &["commit", "-am", "advance"])?;
    m.tick().await?;
    let event = m.event()?;
    assert_eq!(event["outcome"], "winner");
    assert_eq!(event["validTests"], 6);
    assert_eq!(event["flakyTests"], 2);
    assert_eq!(event["invalidTests"], 4);
    assert_eq!(
        event["tests"],
        json!({"valid":3,"passed":3,"flaky":1,"invalid":2})
    );
    assert_eq!(m.count("SELECT count(*) FROM race_entries WHERE valid_opponent_tests=3 AND frozen_tests_count=2")?,2);
    assert_eq!(m.count("SELECT count(*) FROM race_entries WHERE seat_id='a' AND rank=1 AND score_permille=1000")?,1);
    assert_eq!(
        m.count(
            "SELECT count(*) FROM race_entries WHERE seat_id='b' AND rank=2 AND score_permille=333"
        )?,
        1
    );
    assert_eq!(m.count("SELECT count(*) FROM race_entries x JOIN merge_queue_entries q ON x.queue_entry_id=q.id WHERE q.source='race_winner' AND x.seat_id='a'")?,1);
    let manifest = json!([
        {"path":format!("{DIR}/a/edge.txt"),"sha256":hex::encode(Sha256::digest(b"a"))},
        {"path":format!("{DIR}/a/z.txt"),"sha256":hex::encode(Sha256::digest(b"last"))}
    ]);
    let expected = hex::encode(Sha256::digest(arr_types::jcs::canonical_json(&manifest)?));
    let digest = || {
        m.lab.sql.query_row(
            "SELECT frozen_tests_sha256 FROM race_entries WHERE seat_id='a'",
            [],
            |r| r.get::<_, String>(0),
        )
    };
    assert_eq!(digest()?, expected);
    let path = m.lab.root.join(DIR).join("a");
    fs::create_dir_all(&path)?;
    fs::write(path.join("edge.txt"), b"edited")?;
    m.tick().await?;
    assert_eq!(digest()?, expected);
    assert_eq!(m.probe.calls.load(Ordering::SeqCst), 8);
    assert_eq!(m.probe.launcher.calls.load(Ordering::SeqCst), 8);
    assert_eq!(m.probe.direct.load(Ordering::SeqCst), 0);
    Ok(())
}

use arr_kernel::{
    clock::now_utc_ms,
    companion::outbox::spawn_outbox_projector,
    ids::new_id,
    orchestrator::{events::KernelEventSink, OrchestratorEngine},
};
use arr_kernel_api::{ActorContext, ErrorCode, EventBus, KernelEvent, TestOnly, TopicPattern};
use rusqlite::params;
use std::{sync::Arc, time::Duration};

#[tokio::test]
async fn race_scored_single_write() -> Result {
    let m = Match::start(false).await?;
    // Closed gate keeps the real B12 scheduler from producing unrelated batch projections.
    let gate = |state: &str| {
        m.lab.sql.execute(
            "INSERT INTO run_events(run_id,seq,kind,schema_version,payload_json,created_at)
        SELECT ?1,(SELECT max(seq)+1 FROM run_events WHERE run_id=?1),'contract.gate',1,
            json_object('taskCardId',id,'attempt',attempts,'state',?2),1000
        FROM task_cards WHERE title='a' AND run_id=?1",
            params![m.id, state],
        )
    };
    gate("stopped")?;
    let mut stream = m.kernel.events().subscribe(TopicPattern::new("*"));
    let projector =
        spawn_outbox_projector(m.kernel.events(), m.lab.db.clone(), Arc::new(now_utc_ms));
    let kernel = Arc::new(tokio::sync::Mutex::new(m.kernel));
    let sink = KernelEventSink::new(tokio::runtime::Handle::current(), {
        let kernel = kernel.clone();
        move |request| {
            let kernel = kernel.clone();
            async move { request.dispatch(kernel.lock().await.events()).await }
        }
    });
    let engine = OrchestratorEngine::new(m.lab.db.clone(), m.runs, m.runners)
        .with_kernel_events(sink.clone());
    let outbox = || race::count(&m.lab, "SELECT count(*) FROM companion_outbox");
    let baseline = outbox()?;
    for _ in 0..2 {
        engine
            .reconcile_races_for_test(TestOnly::new(), 1000, false)
            .await?;
        assert_eq!(
            m.lab.sql.query_row(
                "SELECT count(*) FROM run_events WHERE run_id=?1 AND idempotency_key=?2",
                params![m.id, format!("race.scored:{}", m.id)],
                |r| r.get::<_, i64>(0)
            )?,
            1
        );
        assert_eq!(outbox()?, baseline);
        assert_eq!(
            race::count(&m.lab, "SELECT count(*) FROM merge_queue_entries")?,
            0
        );
    }
    assert_eq!(m.probe.calls.load(Ordering::SeqCst), 8);
    let mut received = vec![];
    while let Ok(Some(msg)) = tokio::time::timeout(Duration::from_millis(200), stream.recv()).await
    {
        if matches!(&msg.payload,KernelEvent::RaceScored{run_id,outcome,..} if run_id==&m.id && outcome=="winner")
        {
            received.push(msg.payload);
        }
    }
    assert_eq!(received.len(), 1);
    sink.publish(received.pop().ok_or("missing event")?).await?;
    engine.shutdown().await;
    drop(sink);
    drop(kernel);
    tokio::time::timeout(Duration::from_secs(10), projector).await??;
    assert_eq!(outbox()?, baseline);
    gate("clean")?;
    for _ in 0..2 {
        m.rig
            .engine
            .reconcile_races_for_test(TestOnly::new(), 2000, false)
            .await?;
    }
    assert_eq!(
        race::count(
            &m.lab,
            "SELECT count(*) FROM merge_queue_entries WHERE source='race_winner'"
        )?,
        1
    );
    assert_eq!(
        race::count(
            &m.lab,
            "SELECT count(*) FROM race_entries WHERE queue_entry_id IS NOT NULL"
        )?,
        1
    );
    Ok(())
}

fn no_suite(m: &Match) -> Result {
    m.lab.sql.execute("UPDATE orchestration_runs SET origin_json=json_remove(origin_json,'$.race.adversarial') WHERE id=?1",[&m.id])?;
    Ok(())
}

#[tokio::test]
async fn terminal_pick_winner_checks_ownership_and_enqueues_once() -> Result {
    let m = Match::start(false).await?;
    no_suite(&m)?;
    m.tick().await?;
    assert_eq!(m.event()?["outcome"], "inconclusive");
    assert_eq!(m.count("SELECT count(*) FROM race_entries WHERE gate_state='passed' AND valid_opponent_tests=0 AND score_permille IS NULL")?,2);
    assert_eq!(m.count("SELECT count(*) FROM decisions WHERE kind='race_inconclusive' AND task_card_id IS NULL AND json_array_length(context_json,'$.entries')=2")?,1);
    let before = m.lab.db.get_run_view(&m.id).await?;
    let mut req = engine::decision(&before, "pick_winner")?;
    m.lab.sql.execute("INSERT INTO race_entries(id,run_id,seat_id,node_id,provider,model_family,created_at,updated_at)
        VALUES('foreign',?1,'s','n','p','m',1,1)",[&m.lab.runs[1]])?;
    for id in [None, Some("foreign")] {
        req.request_id = new_id();
        req.options = Some(serde_json::from_value(json!({"entryId":id}))?);
        let err = m
            .rig
            .engine
            .decide_as(ActorContext::desktop(), None, req.clone())
            .await
            .err()
            .ok_or("invalid pick accepted")?;
        assert_eq!(err.code, ErrorCode::InvalidArgument);
    }
    let id = m
        .lab
        .sql
        .query_row("SELECT id FROM race_entries WHERE seat_id='b'", [], |r| {
            r.get::<_, String>(0)
        })?;
    req.options = Some(serde_json::from_value(json!({"entryId":id}))?);
    req.request_id = new_id();
    let state = || {
        m.lab.sql.query_row(
            "SELECT state,pins_json,rev,ended_at FROM orchestration_runs WHERE id=?1",
            [&m.id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            },
        )
    };
    let initial = state()?;
    for _ in 0..2 {
        let view = m
            .rig
            .engine
            .decide_as(ActorContext::desktop(), None, req.clone())
            .await?;
        assert_eq!(before.state, view.state);
        m.tick().await?;
        assert_eq!(initial, state()?);
    }
    assert_eq!(m.count("SELECT count(*) FROM merge_queue_entries")?, 1);
    assert_eq!(m.count("SELECT count(*) FROM race_entries x JOIN merge_queue_entries q ON q.id=x.queue_entry_id WHERE x.seat_id='b' AND q.source='race_winner'")?,1);
    Ok(())
}

#[tokio::test]
async fn scheduler_reconciles_pending_winner_after_cold_restart() -> Result {
    let mut m = Match::start(false).await?;
    no_suite(&m)?;
    m.tick().await?;
    assert_eq!(m.event()?["outcome"], "inconclusive");

    let view = m.lab.db.get_run_view(&m.id).await?;
    let mut req = engine::decision(&view, "pick_winner")?;
    let winner: String = m.lab.sql.query_row(
        "SELECT id FROM race_entries WHERE run_id=?1 AND seat_id='b'",
        [&m.id],
        |r| r.get(0),
    )?;
    req.options = Some(serde_json::from_value(json!({"entryId":winner}))?);
    m.rig
        .engine
        .decide_as(ActorContext::desktop(), None, req)
        .await?;
    assert_eq!(
        m.count("SELECT count(*) FROM decisions WHERE state='resolved' AND choice='pick_winner'")?,
        1
    );
    assert_eq!(m.count("SELECT count(*) FROM merge_queue_entries")?, 0);

    m.rig.engine.stop().await;
    m.rig.engine = Arc::new(OrchestratorEngine::new(
        m.lab.db.clone(),
        m.runs.clone(),
        m.runners.clone(),
    ));
    m.rig.engine.start_race_scheduler();
    race::tick(&m.rig).await?;

    let queued = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let count: i64 = m.lab.sql.query_row(
                "SELECT count(*) FROM race_entries x JOIN merge_queue_entries q ON q.id=x.queue_entry_id
                 WHERE x.id=?1 AND q.source='race_winner'",
                [&winner],
                |r| r.get(0),
            )?;
            if count == 1 {
                return Ok::<_, rusqlite::Error>(());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await;
    m.rig.engine.stop().await;
    queued.expect("scheduler did not reconcile the persisted pick_winner after restart")?;
    Ok(())
}

#[tokio::test]
async fn no_gate_passes_and_stop_never_queues() -> Result {
    let m = Match::start(false).await?;
    m.lab.sql.execute("UPDATE task_cards SET verify_state=CASE title WHEN 'a' THEN 'failed' ELSE 'skipped' END WHERE run_id=?1",[&m.id])?;
    m.tick().await?;
    assert_eq!(m.event()?["outcome"], "inconclusive");
    assert_eq!(m.count("SELECT count(*) FROM race_entries WHERE gate_state IN ('failed','not_run') AND rank IS NULL")?,2);
    let before = m.lab.db.get_run_view(&m.id).await?;
    let view = m.rig.decide(engine::decision(&before, "stop")?).await?;
    assert_eq!(view.state, before.state);
    m.tick().await?;
    assert_eq!(m.count("SELECT count(*) FROM merge_queue_entries")?, 0);
    Ok(())
}

#[tokio::test]
async fn observation_failure_rolls_back_all_scores() -> Result {
    let m = Match::start(false).await?;
    let err = m
        .rig
        .engine
        .reconcile_races_for_test(TestOnly::new(), 1000, true)
        .await
        .expect_err("injected error");
    assert!(err.message.contains("injected observation"));
    assert_eq!(m.count("SELECT count(*) FROM race_entries WHERE rank IS NULL AND score_permille IS NULL AND valid_opponent_tests IS NULL")?,2);
    assert_eq!(
        m.count("SELECT count(*) FROM run_events WHERE kind='race.scored'")?,
        0
    );
    assert_eq!(m.count("SELECT count(*) FROM merge_queue_entries")?, 0);
    assert_eq!(
        m.count("SELECT count(*) FROM decisions WHERE kind='race_inconclusive'")?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn bad_junit_is_not_partial_credit() -> Result {
    let m = Match::start(true).await?;
    m.tick().await?;
    let fact = m.event()?;
    assert_eq!(fact["degraded"], true);
    assert_eq!(m.count("SELECT count(*) FROM race_entries WHERE seat_id='b' AND score_permille IS NULL AND valid_opponent_tests=0")?,1);
    assert_eq!(m.probe.calls.load(Ordering::SeqCst), 8);
    Ok(())
}

#[tokio::test]
async fn window_end_scores_just_the_harvested_seat() -> Result {
    let m = Match::start(false).await?;
    m.lab.sql.execute("UPDATE orchestration_runs SET state='cancelled',error_message='race_window_ended' WHERE id=?1",[&m.id])?;
    m.lab.sql.execute("UPDATE card_worktrees SET harvest_sha=NULL WHERE task_card_id IN (SELECT id FROM task_cards WHERE title='b')",[])?;
    m.tick().await?;
    assert_eq!(m.count("SELECT count(*) FROM race_entries")?, 1);
    assert_eq!(m.event()?["outcome"], "winner");
    assert_eq!(m.event()?["adversarialInsufficient"], true);
    assert_eq!(m.count("SELECT count(*) FROM race_entries WHERE queue_entry_id IS NOT NULL AND score_permille IS NULL AND rank=1")?,1);
    Ok(())
}

#[tokio::test]
async fn user_stop_with_no_harvest() -> Result {
    let m = Match::start(false).await?;
    m.lab.sql.execute(
        "UPDATE orchestration_runs SET state='cancelled',error_message='user stopped' WHERE id=?1",
        [&m.id],
    )?;
    m.lab
        .sql
        .execute("UPDATE card_worktrees SET harvest_sha=NULL", [])?;
    m.tick().await?;
    assert_eq!(m.event()?["outcome"], "stopped");
    assert_eq!(m.count("SELECT count(*) FROM race_entries")?, 0);
    assert_eq!(m.count("SELECT count(*) FROM merge_queue_entries")?, 0);
    assert_eq!(
        m.count("SELECT count(*) FROM decisions WHERE kind='race_inconclusive'")?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn peer_directory_already_in_base_is_rejected() -> Result {
    let m = Match::start(false).await?;
    let dir = m.lab.root.join(DIR).join("b");
    fs::create_dir_all(&dir)?;
    fs::write(dir.join("edge.txt"), "implementation")?;
    engine::git(&m.lab.root, None, &["add", "."])?;
    engine::git(&m.lab.root, None, &["commit", "-m", "peer collision"])?;
    let oid = engine::oid(engine::git(&m.lab.root, None, &["rev-parse", "HEAD"])?)?;
    m.lab.sql.execute("UPDATE card_worktrees SET harvest_sha=?1 WHERE task_card_id IN (SELECT id FROM task_cards WHERE title='a')",[oid])?;
    let err = m
        .rig
        .engine
        .reconcile_races_for_test(TestOnly::new(), 1000, false)
        .await
        .expect_err("overlay collision");
    assert_eq!(err.code, ErrorCode::SandboxViolation);
    assert_eq!(fs::read_to_string(dir.join("edge.txt"))?, "implementation");
    assert_eq!(
        m.count("SELECT count(*) FROM run_events WHERE kind='race.scored'")?,
        0
    );
    Ok(())
}

// Both contestants pass the gate, neither has adversarial evidence. Set
// later keys against the deciding key to check precedence as well as order.
async fn tie(rule: &str, expected: &str) -> Result {
    let m = Match::start(false).await?;
    no_suite(&m)?;
    let sql = &m.lab.sql;
    let first = match rule {
        "time" => "b",
        "tokens" => "a",
        _ => "",
    };
    sql.execute("INSERT INTO run_events(run_id,seq,kind,schema_version,payload_json,created_at)
        SELECT ?1,(SELECT max(seq) FROM run_events WHERE run_id=?1)+c.seq,'harvest.recorded',1,
           json_object('card',c.id,'harvestSha',w.harvest_sha),CASE WHEN c.title=?2 THEN 5 ELSE 10 END
        FROM task_cards c JOIN card_worktrees w ON w.task_card_id=c.id WHERE c.run_id=?1",params![m.id,first])?;
    sql.execute("UPDATE span_usage SET tokens_in=1,tokens_out=1", [])?;
    if rule == "tokens" || rule == "diff" {
        let cheaper = if rule == "tokens" { "b" } else { "a" };
        assert_eq!(sql.execute("UPDATE span_usage SET tokens_in=0 WHERE span_id IN
            (SELECT s.span_id FROM orchestration_steps s JOIN task_cards c ON c.id=s.task_card_id WHERE c.title=?1)",[cheaper])?,1);
    }
    if rule == "diff" || rule == "risk" {
        let smaller = if rule == "diff" { "b" } else { "a" };
        sql.execute("UPDATE card_worktrees SET base_sha=harvest_sha WHERE task_card_id IN (SELECT id FROM task_cards WHERE title=?1)",[smaller])?;
    }
    if rule == "risk" {
        sql.execute("INSERT INTO harvest_findings(id,card_worktree_id,check_id,class,fingerprint,created_at)
            SELECT 'unresolved',w.id,'write_scope','risk',lower(hex(zeroblob(32))),1
            FROM card_worktrees w JOIN task_cards c ON c.id=w.task_card_id WHERE c.title='a'",[])?;
    }
    m.tick().await?;
    assert_eq!(
        sql.query_row("SELECT seat_id FROM race_entries WHERE rank=1", [], |r| {
            r.get::<_, String>(0)
        })?,
        expected
    );
    Ok(())
}

#[tokio::test]
async fn open_risk_before_diff() -> Result {
    tie("risk", "b").await
}
#[tokio::test]
async fn diff_before_tokens() -> Result {
    tie("diff", "b").await
}
#[tokio::test]
async fn tokens_before_harvest_time() -> Result {
    tie("tokens", "b").await
}
#[tokio::test]
async fn harvest_time_before_seat() -> Result {
    tie("time", "b").await
}
#[tokio::test]
async fn lexical_seat_breaks_last_tie() -> Result {
    tie("seat", "a").await
}

#[tokio::test]
async fn active_harvest_ignores_dirty_worktree_and_retires_only_after_deadline() -> Result {
    let m = Match::start(false).await?;
    // Model a still-retained checkout, since the generic DAG eagerly
    // retires its own fixtures before returning a terminal run.
    let (path,base):(String,String)=m.lab.sql.query_row(
        "SELECT w.path,w.base_sha FROM card_worktrees w JOIN task_cards c ON c.id=w.task_card_id WHERE c.title='b'",
        [], |r| Ok((r.get(0)?,r.get(1)?)))?;
    engine::git(
        &m.lab.root,
        None,
        &["worktree", "add", "--detach", &path, &base],
    )?;
    m.lab.sql.execute(
        "UPDATE card_worktrees SET state='harvested',discarded_at=NULL WHERE path=?1",
        [&path],
    )?;
    m.lab.sql.execute(
        "UPDATE orchestration_runs SET state='execution',ended_at=NULL WHERE id=?1",
        [&m.id],
    )?;
    m.tick().await?;
    let entries = || arr_kernel::storage::repo::race::entries(&m.lab.sql, &m.id);
    let first = entries()?;
    assert_eq!(first.len(), 2);
    assert!(first
        .iter()
        .all(|e| e.rank.is_none() && e.valid_opponent_tests.is_none()));
    assert_eq!(m.probe.calls.load(Ordering::SeqCst), 0);
    let tree = std::path::Path::new(&path);
    let dir = tree.join(DIR).join("b");
    fs::create_dir_all(&dir)?;
    fs::write(dir.join("edge.txt"), "not harvested")?;
    fs::write(dir.join("third.txt"), "also not harvested")?;
    m.lab.sql.execute(
        "UPDATE orchestration_runs SET state='completed',ended_at=updated_at WHERE id=?1",
        [&m.id],
    )?;
    m.tick().await?;
    let scored = entries()?;
    assert_eq!(scored.len(), 2);
    assert_eq!(scored[1].id, first[1].id);
    assert_eq!(scored[1].frozen_tests_sha256, first[1].frozen_tests_sha256);
    assert_eq!(scored[1].frozen_tests_count, Some(2));
    assert_eq!(scored[1].rank, Some(2));
    let deadline = 1000 + 7 * 86_400_000;
    m.rig
        .engine
        .reconcile_races_for_test(TestOnly::new(), deadline - 1, false)
        .await?;
    assert!(tree.is_dir());
    m.rig
        .engine
        .reconcile_races_for_test(TestOnly::new(), deadline, false)
        .await?;
    assert!(!tree.exists());
    assert_eq!(m.count("SELECT count(*) FROM card_worktrees WHERE state='discarded' AND discarded_at IS NOT NULL")?,1);
    Ok(())
}
