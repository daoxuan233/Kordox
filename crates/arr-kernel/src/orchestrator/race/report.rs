//! Immutable race snapshots. Both read surfaces use the same settings snapshot.
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex, Weak},
};

use arr_ccp::wire::{
    self, RaceOutcome, RaceReportEvidence, RaceReportSeat, RaceReportTests,
    RaceReportView as RaceReportV1, RaceReportWindow, RaceReportWinner, ReportState,
};
use arr_kernel_api::{ActorContext, AppError, ErrorCode, KernelEvent, TestOnly};
use arr_types::{jcs::canonical_json, ModelFamilyKey};
use jiff::{tz::TimeZone, Timestamp};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use ts_rs::TS;

use super::{invalid, schedule, stats, OrchestratorEngine, RaceSchedulePins, Storage};
use crate::{
    clock::now_utc_ms,
    ipc::dto::RaceScheduleFiresReq,
    orchestrator::{
        events::{event_payload, start_run_id, Kind, Writer},
        EngineInner,
    },
    storage::repo::{approval_audit::db_error, race as repo, run_events, settings},
};

const SCHEMA: &str = "kordox.race-report/1";
const LIMIT: usize = 16 * 1024;
const WEEK: i64 = 7 * 86_400_000;

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RaceReportGetReq {
    pub run_id: String,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RaceReportDto {
    #[serde(flatten)]
    pub view: RaceReportV1,
    // D-04: a unit value serializes as null and cannot carry an invented score.
    pub mutation_score_permille: (),
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RaceReportGetResult {
    pub report: Option<RaceReportDto>,
    #[ts(inline)]
    pub report_state: ReportState,
    pub share_text: Option<String>,
}

impl From<RaceReportGetResult> for wire::RaceReportGetResult {
    fn from(result: RaceReportGetResult) -> Self {
        Self {
            report: result.report.map(|dto| dto.view),
            report_state: result.report_state,
            share_text: result.share_text,
        }
    }
}

#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RaceWeeklyGetReq {
    pub project_id: String,
    #[ts(optional)]
    pub end_ms: Option<i64>,
}

#[derive(Debug, Serialize, TS)]
pub struct RaceWeeklyDto {
    pub from: i64,
    pub to: i64,
    pub races: u32,
    pub families: Vec<RaceWeeklyFamily>,
    pub suggestions: Vec<RaceWeeklySuggestion>,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RaceWeeklyFamily {
    pub family: String,
    pub wins: u32,
    pub ties: u32,
    pub losses: u32,
    pub gate_fails: u32,
}

#[derive(Debug, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RaceWeeklySuggestion {
    pub prefix: String,
    pub family: String,
    pub lower_bound_permille: u16,
    pub samples: u32,
}

fn corrupt() -> AppError {
    AppError::new(ErrorCode::DbError, "Invalid race report facts")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scored {
    outcome: RaceOutcome,
    winner_entry_id: Option<String>,
    valid_tests: u32,
    flaky_tests: u32,
    invalid_tests: u32,
    adversarial_insufficient: bool,
    matrix_sha256: Option<String>,
    matrix: Option<Value>,
}

fn window(tx: &Transaction<'_>, run: &str) -> Result<(Option<RaceReportWindow>, bool), AppError> {
    let (raw, ended): (Option<String>, bool) = tx
        .query_row(
            "SELECT json_extract(pins_json,'$.raceSchedule'),
            state='cancelled' AND coalesce(error_message,'')=?2
         FROM orchestration_runs WHERE id=?1",
            params![run, schedule::ENDED],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(db_error)?;
    let Some(raw) = raw else {
        return Ok((None, ended));
    };
    let pins: RaceSchedulePins = serde_json::from_str(&raw).map_err(|_| corrupt())?;
    let mut cursor = None;
    loop {
        let page = repo::fires(
            tx,
            RaceScheduleFiresReq {
                schedule_id: pins.schedule_id.clone(),
                cursor,
            },
        )?;
        if let Some(fire) = page.items.into_iter().find(|f| {
            if let Some(id) = &f.run_id {
                return id == run;
            }
            // A crash may precede B20's final claim settlement. Match only
            // the deterministic run for this claim, never the latest window.
            if f.state != "claimed" {
                return false;
            }
            let claim = repo::Claim {
                id: f.schedule_id.clone(),
                key: f.window_key.clone(),
                digest: f.schedule_digest.clone(),
            };
            start_run_id(&ActorContext::system(), &claim.request_id()) == run
        }) {
            return Ok((
                Some(RaceReportWindow {
                    schedule_id: fire.schedule_id,
                    window_key: fire.window_key,
                    window_end_ms: pins.window_end_ms,
                }),
                ended,
            ));
        }
        cursor = Some(page.next_cursor.ok_or_else(corrupt)?);
    }
}

fn assemble(
    tx: &Transaction<'_>,
    run: &str,
    score: Scored,
    at: i64,
) -> Result<RaceReportV1, AppError> {
    let (window, window_ended) = window(tx, run)?;
    let entries = repo::entries(tx, run).map_err(db_error)?;
    let winner = score
        .winner_entry_id
        .map(|entry_id| {
            let entry = entries
                .iter()
                .find(|e| e.id == entry_id)
                .ok_or_else(corrupt)?;
            Ok::<_, AppError>(RaceReportWinner {
                entry_id,
                queue_entry_id: entry.queue_entry_id.clone(),
            })
        })
        .transpose()?;
    let evidence = if let Some(id) = winner.as_ref().and_then(|w| w.queue_entry_id.as_ref()) {
        tx.query_row(
            "SELECT b.sha256,b.batch_id FROM merge_queue_entries e
             JOIN evidence_bundles b ON b.batch_id=e.batch_id WHERE e.id=?1 AND e.run_id=?2",
            params![id, run],
            |r| {
                Ok(RaceReportEvidence {
                    bundle_sha256: r.get(0)?,
                    batch_id: r.get(1)?,
                })
            },
        )
        .optional()
        .map_err(db_error)?
    } else {
        None
    };
    let seats = entries
        .into_iter()
        .map(|e| {
            Ok(RaceReportSeat {
                won: winner.as_ref().is_some_and(|w| w.entry_id == e.id),
                seat_id: e.seat_id,
                family: e.model_family,
                provider: e.provider,
                effort: e.effort,
                gate: e.gate_state,
                score_permille: e.score_permille,
                valid_opponent_tests: e.valid_opponent_tests,
                diff_lines: e
                    .diff_lines
                    .map(u32::try_from)
                    .transpose()
                    .map_err(|_| corrupt())?,
                cost_tokens: e
                    .cost_tokens
                    .map(u64::try_from)
                    .transpose()
                    .map_err(|_| corrupt())?,
                duration_ms: e
                    .duration_ms
                    .map(u64::try_from)
                    .transpose()
                    .map_err(|_| corrupt())?,
                rank: e.rank,
            })
        })
        .collect::<Result<_, AppError>>()?;
    Ok(RaceReportV1 {
        schema: SCHEMA.into(),
        date: Timestamp::from_millisecond(at)
            .map_err(|_| corrupt())?
            .to_zoned(TimeZone::UTC)
            .date()
            .to_string(),
        window,
        outcome: score.outcome,
        window_ended,
        seats,
        tests: RaceReportTests {
            valid: score.valid_tests,
            flaky: score.flaky_tests,
            invalid: score.invalid_tests,
        },
        adversarial_insufficient: score.adversarial_insufficient,
        winner,
        evidence,
        truncated: false,
    })
}

fn encode(report: &mut RaceReportV1) -> Result<String, AppError> {
    loop {
        let value = serde_json::to_value(&*report).map_err(|_| corrupt())?;
        let body = canonical_json(&value).map_err(|_| corrupt())?;
        if body.len() <= LIMIT {
            return Ok(body);
        }
        report.seats.pop().ok_or_else(corrupt)?;
        report.truncated = true;
    }
}

fn insert(tx: &Transaction<'_>, run: &str, now: i64) -> Result<bool, AppError> {
    if tx
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM race_reports WHERE run_id=?1)",
            [run],
            |r| r.get(0),
        )
        .map_err(db_error)?
    {
        return Ok(false);
    }
    // Historical imports may not carry the producer's idempotency key.
    let seq: Option<i64> = tx.query_row(
        "SELECT seq FROM run_events WHERE run_id=?1 AND kind='race.scored' ORDER BY seq LIMIT 1",
        [run], |r| r.get(0),
    ).optional().map_err(db_error)?;
    let Some(seq) = seq else {
        return Ok(false);
    };
    let event = run_events::list_after(tx, run, seq - 1, 1)?
        .pop()
        .ok_or_else(corrupt)?;
    let mut score: Scored =
        serde_json::from_value(event_payload(tx, &event)?).map_err(|_| corrupt())?;
    let writer = Writer::new(tx, run, now)?.ok_or_else(corrupt)?;
    let matrix_sha = if score.valid_tests == 0 && score.invalid_tests == 0 && score.flaky_tests == 0
    {
        None
    } else if let Some(sha) = score.matrix_sha256.take() {
        let exists: bool = tx
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM run_event_blobs WHERE run_id=?1 AND sha256=?2)",
                params![run, sha],
                |r| r.get(0),
            )
            .map_err(db_error)?;
        if !exists {
            return Err(corrupt());
        }
        Some(sha)
    } else if let Some(matrix) = score.matrix.take() {
        let bytes = canonical_json(&matrix).map_err(|_| corrupt())?;
        Some(writer.put_blob(bytes.as_bytes())?)
    } else {
        // Older producers and oversized matrices retain only totals.
        tracing::warn!(run_id = run, "Race scored without per-case results");
        None
    };
    let mut report = assemble(tx, run, score, event.created_at)?;
    let body = encode(&mut report)?;
    let digest = hex::encode(Sha256::digest(body.as_bytes()));
    let outcome = json!(report.outcome);
    let key = format!("race.report:{run}");
    let previous = run_events::by_idempotency(tx, run, &key)?;
    if previous
        .as_ref()
        .is_some_and(|e| e.kind != Kind::RaceReport.as_str() || e.payload["reportSha256"] != digest)
    {
        return Err(corrupt());
    }
    tx.execute(
        "INSERT INTO race_reports(run_id,schedule_id,window_key,winner_entry_id,outcome,
            window_ended,valid_tests,flaky_tests,invalid_tests,matrix_sha256,report_json,report_sha256,created_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
        params![
            run,
            report.window.as_ref().map(|w| &w.schedule_id),
            report.window.as_ref().map(|w| &w.window_key),
            report.winner.as_ref().map(|w| &w.entry_id),
            outcome.as_str(),
            report.window_ended,
            report.tests.valid,
            report.tests.flaky,
            report.tests.invalid,
            matrix_sha,
            body,
            digest,
            event.created_at,
        ],
    ).map_err(db_error)?;
    writer.append(
        Kind::RaceReport,
        json!({"reportSha256":digest,"outcome":outcome,"windowEnded":report.window_ended}),
        Some(&key),
    )?;
    Ok(previous.is_none())
}

// The scoring hook receives only &Storage. Keep the owning host weakly, just
// as the judge does, so two open databases never share an event bus.
static HOSTS: Mutex<Vec<Weak<EngineInner>>> = Mutex::new(Vec::new());

pub(super) async fn write(db: &Storage, run: &str, now: i64) -> Result<(), AppError> {
    let host = HOSTS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter_map(Weak::upgrade)
        .find(|h| std::ptr::eq(&h.db, db));
    let Some(host) = host else {
        // A score committed before the report service starts is covered by its sweep.
        return Ok(());
    };
    let id = run.to_owned();
    if repo::write(db, move |tx| insert(tx, &id, now)).await? {
        if let Some(sink) = host.kernel_events.get() {
            if let Err(error) = sink
                .publish(KernelEvent::RaceReportReady { run_id: run.into() })
                .await
            {
                tracing::warn!(code=?error.code, "Race report notification failed");
            }
        }
    }
    Ok(())
}

impl OrchestratorEngine {
    /// Register before enumerating committed scores: a concurrent score is
    /// handled by the hook, the startup sweep, or both under the same PK.
    pub async fn start_race_reports(&self) -> Result<(), AppError> {
        let db = &self.services.db;
        {
            let host = Arc::downgrade(&self.services);
            let mut hosts = HOSTS.lock().unwrap_or_else(|e| e.into_inner());
            hosts.retain(|h| h.strong_count() != 0 && !h.ptr_eq(&host));
            hosts.push(host);
        }
        let missing = db
            .read(|conn| {
                let mut stmt = conn
                    .prepare(
                        "SELECT e.run_id FROM run_events e WHERE e.kind='race.scored'
                 AND NOT EXISTS (SELECT 1 FROM race_reports r WHERE r.run_id=e.run_id)
                 ORDER BY e.created_at,e.run_id",
                    )
                    .map_err(db_error)?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(0))
                    .map_err(db_error)?;
                rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_error)
            })
            .await?;
        let mut first = None;
        for run in missing {
            if let Err(error) = write(db, &run, now_utc_ms()).await {
                first.get_or_insert(error);
            }
        }
        first.map_or(Ok(()), Err)
    }

    #[doc(hidden)]
    pub async fn after_scored_for_test(&self, _: TestOnly, run: &str) -> Result<(), AppError> {
        super::after_scored(&self.services.db, run, now_utc_ms()).await
    }
}

// A family can be a user-supplied alias. Only display model identifiers, not
// free-form prose or markup; retain a stable identifier for custom families.
fn share_family(family: &str) -> String {
    if family.split(['-', '_', '.']).all(|token| {
        token.bytes().all(|c| c.is_ascii_alphanumeric())
            && (token.len() <= 4
                || token.bytes().all(|c| c.is_ascii_digit())
                || matches!(
                    token.to_ascii_lowercase().as_str(),
                    "claude"
                        | "sonnet"
                        | "gemini"
                        | "codex"
                        | "deepseek"
                        | "mistral"
                        | "flash"
                        | "haiku"
                        | "llama"
                        | "preview"
                ))
    }) {
        family.into()
    } else {
        format!("族 {}", &hex::encode(Sha256::digest(family))[..8])
    }
}

fn share_text(report: &RaceReportV1) -> String {
    let mut text = format!(
        "{}，有效用例 {}，变异测试：未启用",
        report.date, report.tests.valid
    );
    if report.adversarial_insufficient {
        text.push_str("，对抗证据不足");
    }
    if report.winner.is_none() {
        text.push_str("，无胜者");
    }
    for seat in &report.seats {
        let family = share_family(&seat.family);
        let score = seat
            .score_permille
            .map_or_else(|| "未计分".into(), |n| format!("{n}/1000"));
        let won = if seat.won { "，胜者" } else { "" };
        let line = format!("\n{family}：{score}{won}");
        if text.len() + line.len() > 1024 {
            break;
        }
        text.push_str(&line);
    }
    text
}

fn assemble_result(
    tx: &Transaction<'_>,
    run: &str,
    render: impl FnOnce(&RaceReportV1) -> String,
) -> Result<RaceReportGetResult, AppError> {
    if run.trim().is_empty() {
        return Err(invalid("runId"));
    }
    let row: Option<(String, String)> = tx
        .query_row(
            "SELECT report_json,report_sha256 FROM race_reports WHERE run_id=?1",
            [run],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(db_error)?;
    let report = row
        .map(|(body, hash)| {
            let view: RaceReportV1 = serde_json::from_str(&body).map_err(|_| corrupt())?;
            if view.schema != SCHEMA
                || hash != hex::encode(Sha256::digest(body.as_bytes()))
                || view.date.parse::<jiff::civil::Date>().is_err()
            {
                return Err(corrupt());
            }
            Ok(RaceReportDto {
                view,
                mutation_score_permille: (),
            })
        })
        .transpose()?;
    let enabled = settings::feature_settings_tx(tx)?.evidence_report.enabled;
    let share_text = report
        .as_ref()
        .filter(|_| enabled)
        .map(|dto| render(&dto.view));
    Ok(RaceReportGetResult {
        report,
        report_state: if enabled {
            ReportState::Enabled
        } else {
            ReportState::Disabled
        },
        share_text,
    })
}

pub(crate) fn read(tx: &Transaction<'_>, run: &str) -> Result<RaceReportGetResult, AppError> {
    assemble_result(tx, run, share_text)
}

#[doc(hidden)]
pub fn render_count_for_test(
    _: TestOnly,
    tx: &Transaction<'_>,
    run: &str,
) -> Result<usize, AppError> {
    let mut count = 0;
    assemble_result(tx, run, |report| {
        count += 1;
        share_text(report)
    })?;
    Ok(count)
}

impl Storage {
    pub async fn race_report_get(&self, run: String) -> Result<RaceReportGetResult, AppError> {
        self.read(move |conn| {
            let tx = conn.unchecked_transaction().map_err(db_error)?;
            read(&tx, &run)
        })
        .await
    }

    pub async fn race_weekly_get(
        &self,
        project: String,
        end_ms: Option<i64>,
    ) -> Result<RaceWeeklyDto, AppError> {
        if project.trim().is_empty() {
            return Err(invalid("projectId"));
        }
        let to = end_ms.unwrap_or_else(now_utc_ms);
        let from = to.checked_sub(WEEK).ok_or_else(|| invalid("endMs"))?;
        if from < -9_007_199_254_740_991 || to > 9_007_199_254_740_991 {
            return Err(invalid("endMs"));
        }
        self.read(move |conn| {
            let tx = conn.unchecked_transaction().map_err(db_error)?;
            let races = tx
                .query_row(
                    "SELECT count(*) FROM race_reports r JOIN orchestration_runs o ON o.id=r.run_id
                 WHERE o.project_id=?1 AND r.created_at>?2 AND r.created_at<=?3",
                    params![project, from, to],
                    |r| r.get(0),
                )
                .map_err(db_error)?;
            let mut stmt = tx.prepare(
                "SELECT model_family,sum(outcome='win'),sum(outcome='tie'),sum(outcome='loss'),
                    sum(outcome='gate_fail') FROM model_race_stats WHERE project_id=?1
                 AND recorded_at>?2 AND recorded_at<=?3 GROUP BY model_family ORDER BY model_family"
            ).map_err(db_error)?;
            let families = stmt
                .query_map(params![project, from, to], |r| {
                    Ok(RaceWeeklyFamily {
                        family: r.get(0)?,
                        wins: r.get(1)?,
                        ties: r.get(2)?,
                        losses: r.get(3)?,
                        gate_fails: r.get(4)?,
                    })
                })
                .map_err(db_error)?
                .collect::<rusqlite::Result<_>>()
                .map_err(db_error)?;
            let suggestions = if settings::feature_settings_tx(&tx)?.routing_learning.suggest {
                suggestions(&tx, &project, from, to)?
            } else {
                vec![]
            };
            Ok(RaceWeeklyDto {
                from,
                to,
                races,
                families,
                suggestions,
            })
        })
        .await
    }
}

fn suggestions(
    tx: &Transaction<'_>,
    project: &str,
    from: i64,
    to: i64,
) -> Result<Vec<RaceWeeklySuggestion>, AppError> {
    // The estimator reads full history. Don't leak future samples into a historical view.
    let mut stmt = tx.prepare(
        "SELECT DISTINCT path_prefix,provider,model_family FROM model_race_stats s
         WHERE project_id=?1 AND recorded_at>?2 AND recorded_at<=?3 AND NOT EXISTS (
            SELECT 1 FROM model_race_stats newer WHERE newer.project_id=s.project_id
            AND newer.provider=s.provider AND newer.model_family=s.model_family AND newer.recorded_at>?3)
         ORDER BY path_prefix,provider,model_family"
    ).map_err(db_error)?;
    let keys = stmt
        .query_map(params![project, from, to], |r| {
            Ok((
                r.get::<_, String>(0)?,
                ModelFamilyKey {
                    provider: r.get(1)?,
                    model_family: r.get(2)?,
                },
            ))
        })
        .map_err(db_error)?;
    let mut best = BTreeMap::<String, (String, stats::FamilyEstimate)>::new();
    for row in keys {
        let (prefix, key) = row.map_err(db_error)?;
        let e = stats::estimate(tx, project, &prefix, &key, to)?;
        if e.n >= 3.
            && best
                .get(&e.prefix)
                .is_none_or(|(_, prev)| e.compare(prev).is_lt())
        {
            best.insert(e.prefix.clone(), (key.model_family, e));
        }
    }
    Ok(best
        .into_iter()
        .map(|(prefix, (family, e))| RaceWeeklySuggestion {
            prefix,
            family,
            lower_bound_permille: (1000. * e.lower).floor() as u16,
            samples: e.n.floor() as u32,
        })
        .collect())
}
