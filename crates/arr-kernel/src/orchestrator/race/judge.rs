use std::{
    collections::BTreeSet,
    sync::{Arc, Mutex, Weak},
};

use arr_kernel_api::{AppError, KernelEvent, TestOnly};
use arr_types::jcs::canonical_json;
use rusqlite::Transaction;
use serde_json::json;

use super::{invalid, OrchestratorEngine, Storage};
use crate::{
    ids::new_id,
    ipc::dto::{DecisionChoiceKind, DecisionKind, DecisionOption},
    orchestrator::{
        events::{Kind, Writer},
        merge_queue::{model::EnqueueOutcome, scheduler::enqueue},
        EngineInner,
    },
    sandbox::VerificationSource,
    storage::repo::{
        card_worktrees::State,
        decisions::{self, DecisionWrite, NewDecision},
        race::{self as repo, RaceEntry, RaceRun},
        run_events,
    },
    verification::race::{Results, Suite, Verdict},
};

// Match the private, inclusive limit in storage::repo::run_event_blobs::put.
const MAX_BLOB_BYTES: usize = 8 * 1024 * 1024;

// B20's tick is synchronous and only borrows EngineInner.db. Never use another
// host's sandbox or bus, or keep a stopped host alive between ticks.
struct Host {
    engine: Weak<EngineInner>,
    busy: Arc<tokio::sync::Mutex<()>>,
}
static HOSTS: Mutex<Vec<Host>> = Mutex::new(Vec::new());

pub(super) fn register(engine: &OrchestratorEngine) {
    let mut hosts = HOSTS.lock().unwrap_or_else(|e| e.into_inner());
    hosts.retain(|h| h.engine.strong_count() != 0);
    let engine = Arc::downgrade(&engine.services);
    if !hosts.iter().any(|h| h.engine.ptr_eq(&engine)) {
        hosts.push(Host {
            engine,
            busy: Arc::default(),
        });
    }
}

pub(super) fn reconcile(db: &Storage, now: i64) {
    let hosts = HOSTS.lock().unwrap_or_else(|e| e.into_inner());
    let Some((engine, guard)) = hosts.iter().find_map(|h| {
        let engine = h.engine.upgrade()?;
        if !std::ptr::eq(&engine.db, db) || engine.is_shutting_down() {
            return None;
        }
        Some((engine, h.busy.clone().try_lock_owned().ok()?))
    }) else {
        return;
    };
    tokio::spawn(async move {
        let _guard = guard;
        if let Err(error) = tick(&engine, now, super::record_observations).await {
            tracing::warn!(code=?error.code,"Race reconciliation deferred");
        }
    });
}

type Record = fn(&Transaction<'_>, &ScoredRace) -> Result<(), AppError>;

impl OrchestratorEngine {
    #[doc(hidden)]
    pub fn race_followup_for_test(
        _: TestOnly,
        conn: &rusqlite::Connection,
        run: &str,
        now: i64,
    ) -> Result<(bool, Option<String>), AppError> {
        repo::followups(conn, now)?
            .into_iter()
            .find(|item| item.run == run)
            .map(|item| (item.retry, item.winner))
            .ok_or_else(|| invalid("missing race followup"))
    }

    #[doc(hidden)]
    pub async fn reconcile_races_for_test(
        &self,
        _: TestOnly,
        now: i64,
        fail_observations: bool,
    ) -> Result<(), AppError> {
        let record: Record = if fail_observations {
            |_, _| Err(invalid("injected observation failure"))
        } else {
            super::record_observations
        };
        tick(&self.services, now, record).await
    }
}

async fn publish(engine: &EngineInner, event: KernelEvent) {
    if let Some(sink) = engine.kernel_events.get() {
        if let Err(error) = sink.publish(event).await {
            tracing::warn!(code=?error.code,"Race notification failed");
        }
    }
}

async fn tick(engine: &EngineInner, now: i64, record: Record) -> Result<(), AppError> {
    let db = &engine.db;
    let mut first = None;
    // Resolve earlier decisions and deferred gates before scoring: a Deferred
    // produced below must not get a second enqueue attempt in this tick.
    for item in db.read(move |c| repo::followups(c, now)).await? {
        if let Err(error) = followup(engine, item, now).await {
            first.get_or_insert(error);
        }
    }
    for run in db.read(repo::unscored).await? {
        if engine.is_shutting_down() {
            break;
        }
        if let Err(error) = process(engine, run, now, record).await {
            first.get_or_insert(error);
        }
    }
    first.map_or(Ok(()), Err)
}

async fn process(
    engine: &EngineInner,
    run: RaceRun,
    now: i64,
    record: Record,
) -> Result<(), AppError> {
    let db = &engine.db;
    let id = run.id.clone();
    let config = engine
        .options()
        .aliases
        .and_then(|registry| registry.config().ok());
    let mut entries = db
        .read(move |c| repo::harvests(c, &id, config.as_deref()))
        .await?;
    if !run.terminal && entries.is_empty() {
        return Ok(());
    }
    let mut path = String::new();
    let mut suites = Vec::new();
    let head = || {
        run.head
            .as_deref()
            .ok_or_else(|| invalid("race target HEAD"))
    };
    if !entries.is_empty() {
        path =
            VerificationSource::race_target(db, &engine.runs, &run.project, run.target.as_deref())
                .await?
                .0;
        let scratch = VerificationSource::race_checkout(&engine.runs, &path).await?;
        for entry in &mut entries {
            (entry.diff_lines, entry.paths) =
                scratch.diff(&entry.base_sha, &entry.harvest_sha).await?;
            if run.protocol.enabled {
                let tests = scratch
                    .freeze(
                        head()?,
                        &entry.harvest_sha,
                        &run.protocol.tests_dir,
                        &entry.seat_id,
                    )
                    .await?;
                if let Some(error) = &tests.rejection {
                    tracing::warn!(
                        run = %run.id, seat = %entry.seat_id, reason = %error.message,
                        "Rejected race tests; freezing an empty suite"
                    );
                }
                if entry
                    .frozen_tests_sha256
                    .as_ref()
                    .is_some_and(|hash| hash != &tests.digest)
                {
                    return Err(invalid("race test digest"));
                }
                entry.frozen_tests_count = Some(tests.files.len() as u32);
                entry.frozen_tests_sha256 = Some(tests.digest.clone());
                suites.push(tests);
            }
        }
        // A contestant writing into a peer's directory is still a collision.
        // Unmodified files inherited by both seats are not contestant writes.
        for suite in &suites {
            let prefix = format!("{}/", suite.directory);
            if entries.iter().any(|entry| {
                entry.seat_id != suite.author
                    && entry
                        .paths
                        .iter()
                        .any(|p| p == &suite.directory || p.starts_with(&prefix))
            }) {
                return Err(crate::sandbox::violation(
                    "Race overlay target already exists",
                ));
            }
        }
        let id = run.id.clone();
        entries = repo::write(db, move |tx| {
            if scored(tx, &id)? {
                return Ok(vec![]);
            }
            for entry in &mut entries {
                repo::save_harvest(tx, &id, entry, now)?;
            }
            Ok(entries)
        })
        .await?;
        if entries.is_empty() {
            return Ok(());
        }
    }
    if !run.terminal {
        return Ok(());
    }

    let rejected = suites.iter().any(|s| s.rejection.is_some());
    let results = if suites.iter().any(|s| !s.files.is_empty()) {
        let seats: Vec<_> = entries
            .iter()
            .zip(suites)
            .map(|(e, s)| (e.harvest_sha.as_str(), s))
            .collect();
        Suite {
            db,
            runs: &engine.runs,
            project: &run.project,
            path: &path,
            head: head()?,
            check_id: run
                .protocol
                .check_id
                .as_deref()
                .ok_or_else(|| invalid("race checkId"))?,
            tests_dir: &run.protocol.tests_dir,
        }
        .execute(&seats, engine.shutdown.subscribe())
        .await?
    } else {
        vec![]
    };
    let mut race = score(run, entries, results, now);
    race.degraded |= rejected;
    let id = race.run_id.clone();
    let events = repo::write(db, move |tx| commit_score(tx, &race, &path, record)).await?;
    if let Some(events) = events {
        for event in events {
            publish(engine, event).await;
        }
        super::after_scored(db, &id, now).await?;
    }
    Ok(())
}

#[derive(Default, Clone, Copy, serde::Serialize)]
struct Counts {
    valid: usize,
    flaky: usize,
    invalid: usize,
    passed: usize,
}

pub(super) struct ScoredRace {
    pub run_id: String,
    pub project_id: String,
    pub entries: Vec<RaceEntry>,
    pub outcome: &'static str,
    pub winner_entry_id: Option<String>,
    pub adversarial_insufficient: bool,
    pub scored_at: i64,
    totals: Counts,
    tests: Vec<Counts>,
    matrix: Option<serde_json::Value>,
    degraded: bool,
}

#[derive(Default, Clone)]
struct Rate {
    numerator: u128,
    denominator: u128,
    authors: u128,
}

impl Rate {
    fn add(&mut self, pass: usize, valid: usize) {
        if valid == 0 {
            return;
        }
        // At most three authors. Keep exact fractions through half-up rounding.
        let d = self.denominator.max(1);
        self.numerator = self.numerator * valid as u128 + d * pass as u128;
        self.denominator = d * valid as u128;
        self.authors += 1;
    }
    fn permille(&self) -> Option<u32> {
        let d = self.denominator * self.authors;
        (d != 0).then(|| ((self.numerator * 1000 + d / 2) / d) as u32)
    }
}

fn score(run: RaceRun, mut entries: Vec<RaceEntry>, results: Results, now: i64) -> ScoredRace {
    let n = entries.len();
    let mut rates = vec![Rate::default(); n];
    let mut tests = vec![Counts::default(); n];
    let mut totals = Counts::default();
    let mut cases = Vec::new();
    let mut degraded = false;
    for (y, rows) in results.iter().enumerate() {
        if entries[y].frozen_tests_count == Some(0) {
            continue;
        }
        let mut author = Counts::default();
        let mut passed = vec![0; n];
        let aggregate = rows.iter().flatten().any(Option::is_none);
        degraded |= aggregate;
        // R4-05: compare like with like. A broken document supplies only
        // errors, and that author's other reports reduce to one suite verdict.
        let keys = if aggregate {
            BTreeSet::from([None])
        } else {
            rows.iter()
                .flatten()
                .flatten()
                .flat_map(|cases| cases.keys().map(Some))
                .collect()
        };
        for key in keys {
            let verdicts: Vec<_> = rows
                .iter()
                .map(|pair| {
                    pair.each_ref().map(|sample| {
                        sample
                            .as_ref()
                            .and_then(|cases| match key {
                                Some(case) => cases.get(case),
                                None => cases.values().max(),
                            })
                            .copied()
                            .unwrap_or(Verdict::Error)
                    })
                })
                .collect();
            let flaky = verdicts.iter().any(|[a, b]| a != b);
            let valid = if flaky {
                author.flaky += 1;
                false
            } else if verdicts[y][0] != Verdict::Pass
                || verdicts.iter().all(|v| v[0] == Verdict::Error)
            {
                author.invalid += 1;
                false
            } else {
                author.valid += 1;
                for (x, v) in verdicts.iter().enumerate() {
                    passed[x] += usize::from(v[0] == Verdict::Pass);
                }
                true
            };
            let samples: Vec<_> = verdicts
                .into_iter()
                .map(|pair| {
                    pair.map(|v| match v {
                        Verdict::Pass => "pass",
                        Verdict::Fail => "fail",
                        Verdict::Error => "error",
                    })
                })
                .collect();
            cases.push(json!({
                "author": entries[y].seat_id,
                "case": key.map(|(file, class, name)| json!({
                    "file": file, "class": class, "name": name,
                })),
                "valid": valid, "flaky": flaky, "verdicts": samples,
            }));
        }
        totals.valid += author.valid;
        totals.invalid += author.invalid;
        totals.flaky += author.flaky;
        for x in 0..n {
            if x == y {
                continue;
            }
            tests[x].valid += author.valid;
            tests[x].passed += passed[x];
            tests[x].flaky += author.flaky;
            tests[x].invalid += author.invalid;
            rates[x].add(passed[x], author.valid);
        }
    }
    for (i, entry) in entries.iter_mut().enumerate() {
        entry.score_permille = rates[i].permille();
        entry.valid_opponent_tests = tests[i].valid as u32;
    }
    let mut ranked: Vec<_> = (0..n)
        .filter(|&i| entries[i].gate_state == "passed")
        .collect();
    ranked.sort_by_key(|&i| {
        let e = &entries[i];
        (
            std::cmp::Reverse(e.score_permille),
            e.risks,
            e.diff_lines,
            e.cost_tokens.unwrap_or(i64::MAX),
            e.harvested_at,
            &e.seat_id,
        )
    });
    for (place, &x) in ranked.iter().enumerate() {
        entries[x].rank = Some(place as u32 + 1);
    }
    let winner = ranked
        .first()
        .copied()
        .filter(|&i| ranked.len() == 1 || entries[i].valid_opponent_tests >= 3);
    let outcome = if winner.is_some() {
        "winner"
    } else if run.stopped && n == 0 {
        "stopped"
    } else {
        "inconclusive"
    };
    let matrix = (!cases.is_empty()).then(|| {
        let seats: Vec<_> = entries.iter().map(|e| &e.seat_id).collect();
        json!({"seats": seats, "cases": cases})
    });
    ScoredRace {
        run_id: run.id,
        project_id: run.project,
        winner_entry_id: winner.map(|i| entries[i].id.clone()),
        entries,
        outcome,
        adversarial_insufficient: ranked.len() == 1,
        scored_at: now,
        totals,
        tests,
        matrix,
        degraded,
    }
}

fn scored(tx: &Transaction<'_>, run: &str) -> Result<bool, AppError> {
    Ok(run_events::by_idempotency(tx, run, &format!("race.scored:{run}"))?.is_some())
}

fn queue(
    tx: &Transaction<'_>,
    run: &str,
    id: &str,
    path: &str,
    now: i64,
) -> Result<Option<KernelEvent>, AppError> {
    let Some(request) = repo::winner_request(tx, run, id, path)? else {
        return Ok(None);
    };
    let event = match enqueue(tx, request)? {
        EnqueueOutcome::Deferred => return Ok(None),
        EnqueueOutcome::AlreadyQueued => None,
        EnqueueOutcome::Inserted(event) => Some(event),
    };
    repo::link_queue(tx, run, id, now)?;
    Ok(event)
}

fn commit_score(
    tx: &Transaction<'_>,
    race: &ScoredRace,
    path: &str,
    record: Record,
) -> Result<Option<Vec<KernelEvent>>, AppError> {
    let run = &race.run_id;
    let now = race.scored_at;
    if scored(tx, run)? {
        return Ok(None);
    }
    for entry in &race.entries {
        repo::save_score(tx, run, &race.project_id, entry, now)?;
    }
    record(tx, race)?;
    let mut events = vec![];
    let seats: Vec<_> = race
        .entries
        .iter()
        .map(|e| {
            json!({
                "entryId": e.id, "seatId": e.seat_id,
                "gate_state": e.gate_state, "score_permille": e.score_permille,
            })
        })
        .collect();
    if let Some(id) = &race.winner_entry_id {
        events.extend(queue(tx, run, id, path, now)?);
    } else if race.outcome == "inconclusive" {
        let option = |choice, label: &str| DecisionOption {
            choice,
            label: label.into(),
            recommended: false,
            requires_confirm: false,
            disabled_reason: None,
        };
        decisions::write(
            tx,
            run,
            vec![DecisionWrite::Insert(NewDecision {
                id: new_id(),
                kind: DecisionKind::RaceInconclusive,
                task_card_id: None,
                step_id: None,
                anchor_span_id: None,
                title: "Race inconclusive".into(),
                context: json!({"entries":seats}).to_string(),
                options: vec![
                    option(DecisionChoiceKind::PickWinner, "Pick winner"),
                    option(DecisionChoiceKind::Stop, "Stop"),
                ],
            })],
            now,
        )?;
    }
    let winner_tests = race
        .entries
        .iter()
        .position(|e| Some(&e.id) == race.winner_entry_id.as_ref())
        .map(|x| race.tests[x]);
    let writer = Writer::new(tx, run, now)?.ok_or_else(|| invalid("race event authority"))?;
    let mut payload = json!({
        "outcome": race.outcome, "winnerEntryId": race.winner_entry_id, "seats": seats,
        "validTests": race.totals.valid, "flakyTests": race.totals.flaky, "invalidTests": race.totals.invalid,
        "tests": winner_tests, "adversarialInsufficient": race.adversarial_insufficient,
        "degraded": race.degraded,
    });
    // followups reads winnerEntryId directly from payload_json, not from an event blob.
    if let Some(matrix) = &race.matrix {
        let bytes = canonical_json(matrix).map_err(|_| invalid("race matrix"))?;
        if bytes.len() > MAX_BLOB_BYTES {
            tracing::warn!(run_id = %run, bytes = bytes.len(), "Omitting oversized race matrix");
        } else {
            payload["matrixSha256"] = writer.put_blob(bytes.as_bytes())?.into();
        }
    }
    writer.append(
        Kind::RaceScored,
        payload,
        Some(&format!("race.scored:{run}")),
    )?;
    events.push(KernelEvent::RaceScored {
        run_id: run.clone(),
        outcome: race.outcome.into(),
        winner_entry_id: race.winner_entry_id.clone(),
    });
    Ok(Some(events))
}

async fn followup(engine: &EngineInner, item: repo::Followup, now: i64) -> Result<(), AppError> {
    let db = &engine.db;
    if item.retry {
        if let Some(winner) = item.winner.clone() {
            let (path, _) = VerificationSource::race_target(
                db,
                &engine.runs,
                &item.project,
                item.target.as_deref(),
            )
            .await?;
            let run = item.run.clone();
            if let Some(event) =
                repo::write(db, move |tx| queue(tx, &run, &winner, &path, now)).await?
            {
                publish(engine, event).await;
            }
        }
    }
    if item.cleanup {
        let _lock = db.lock_project(&item.project).await?;
        let run = db.get_run_view(&item.run).await?;
        let entries = db
            .read(move |c| {
                repo::entries(c, &item.run).map_err(crate::storage::repo::approval_audit::db_error)
            })
            .await?;
        let ids: Vec<_> = entries
            .into_iter()
            .filter(|e| e.queue_entry_id.is_none() && Some(&e.id) != item.winner.as_ref())
            .filter_map(|e| e.card_worktree_id)
            .collect();
        for row in db.card_worktrees(&run.id).await? {
            if row.state != State::Harvested || row.discarded_at.is_some() || !ids.contains(&row.id)
            {
                continue;
            }
            let card = run
                .task_cards
                .iter()
                .find(|c| c.id == row.task_card_id && c.attempts == row.attempt)
                .ok_or_else(|| invalid("race loser card"))?;
            let source = engine.runs.verification_worktree(db, &run, card).await?;
            source.discard_loser(db, row).await?;
        }
    }
    Ok(())
}
