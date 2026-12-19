//! All queries share the sealing transaction. Missing data is never reconstructed
//! from the current checkout, a later attempt, or a card-level verifier result.
use std::collections::BTreeSet;

use arr_types::evidence::*;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

use crate::verification::ProfileVerifier;

const LEDGER_LIMIT: usize = 2000;

#[derive(Default)]
struct Gaps(BTreeSet<(&'static str, &'static str)>);

impl Gaps {
    fn missing(&mut self, field: &'static str, reason: &'static str) {
        self.0.insert((field, reason));
    }

    fn check(&mut self, fields: &[(&'static str, bool)]) {
        for &(field, absent) in fields {
            if absent {
                self.missing(field, "not_recorded");
            }
        }
    }
}

pub(super) fn bundle(
    conn: &Connection,
    mut subject: Subject,
    verifier: Option<&ProfileVerifier>,
    generated_at: i64,
) -> rusqlite::Result<EvidenceBundleV1> {
    let mut gaps = Gaps::default();
    gaps.check(&[
        (
            "subject.targetHeadBefore",
            subject.target_head_before.is_none(),
        ),
        (
            "subject.targetStateBefore",
            subject.target_state_before.is_none(),
        ),
    ]);
    let batch = &subject.batch_id;
    subject.cards = cards(conn, batch, &mut gaps)?;
    skipped_card_checks(conn, batch, &mut gaps)?;
    let merged_verifier = checks(conn, batch, &mut gaps)?;
    let commands = commands(conn, verifier, &merged_verifier)?;
    gaps.check(&[("repro.commands", commands.is_none())]);
    let (review_ledger, omitted) = reviews(conn, batch, &mut gaps)?;
    let harvest_gate = harvest(conn, batch, &mut gaps)?;
    let contracts = contracts(conn, &subject, &mut gaps)?;
    let bypasses = bypasses(conn, batch)?;
    let adversarial = adversarial(conn, batch, &mut gaps)?;
    let mut truncated: Vec<_> = gaps
        .0
        .into_iter()
        .map(|(field, reason)| Truncated::Missing {
            field: field.into(),
            reason: reason.into(),
        })
        .collect();
    if omitted > 0 {
        truncated.push(Truncated::Omitted {
            field: "reviewLedger".into(),
            omitted,
        });
    }
    Ok(EvidenceBundleV1 {
        schema: SCHEMA.into(),
        repro: Repro {
            commit: subject.integration_commit.clone(),
            commands,
        },
        subject,
        merged_verifier,
        adversarial,
        review_ledger,
        harvest_gate,
        contracts,
        mutation: None,
        bypasses,
        truncated,
        generated_at,
    })
}

fn cards(conn: &Connection, batch: &str, gaps: &mut Gaps) -> rusqlite::Result<Vec<SubjectCard>> {
    let mut stmt = conn.prepare(
        "SELECT e.run_id,e.task_card_id,e.attempt,e.harvest_sha,
            (SELECT json_extract(r.payload_json,'$.outputsDigest') FROM run_events r
             WHERE r.run_id=e.run_id AND r.kind IN ('harvest.recorded','merge.queued')
               AND json_extract(r.payload_json,'$.taskCardId')=e.task_card_id
               AND json_extract(r.payload_json,'$.attempt')=e.attempt
               AND json_type(r.payload_json,'$.outputsDigest')='text'
             ORDER BY r.seq DESC LIMIT 1)
         FROM merge_queue_entries e WHERE e.batch_id=?1 ORDER BY e.seq",
    )?;
    let rows = stmt.query_map([batch], |row| {
        let outputs_digest: Option<String> = row.get(4)?;
        gaps.check(&[("subject.cards[].outputsDigest", outputs_digest.is_none())]);
        Ok(SubjectCard {
            run_id: row.get(0)?,
            task_card_id: row.get(1)?,
            attempt: row.get(2)?,
            harvest_sha: row.get(3)?,
            outputs_digest,
        })
    })?;
    rows.collect()
}

// A skipped hard check is neither a merged-state check nor an audited override.
fn skipped_card_checks(conn: &Connection, batch: &str, gaps: &mut Gaps) -> rusqlite::Result<()> {
    let mut stmt = conn.prepare(
        "SELECT DISTINCT CASE WHEN json_valid(v.excerpt)
                    THEN json_extract(v.excerpt,'$.reason') ELSE v.excerpt END
         FROM card_verifications v JOIN merge_queue_entries e
              ON v.task_card_id=e.task_card_id AND v.attempt=e.attempt
         WHERE e.batch_id=?1 AND v.check_id='memory.ast_grep' AND v.state='skipped'
           AND (v.harvest_sha IS NULL OR v.harvest_sha=e.harvest_sha)",
    )?;
    let mut rows = stmt.query([batch])?;
    while let Some(row) = rows.next()? {
        let reason = match row.get_ref(0)?.as_str().ok() {
            Some("hard_check_unavailable") => "hard_check_unavailable",
            Some("executor_unavailable") => "executor_unavailable",
            Some("sandbox_unsupported") => "sandbox_unsupported",
            _ => "skipped",
        };
        gaps.missing("memory.ast_grep", reason);
    }
    Ok(())
}

fn checks(conn: &Connection, batch: &str, gaps: &mut Gaps) -> rusqlite::Result<MergedVerifier> {
    let mut stmt = conn.prepare(
        "SELECT c.profile_id,c.sandbox_json,c.check_id,c.state,c.exit_code,c.duration_ms,c.log_sha256,c.log_bytes
         FROM merge_queue_batches b JOIN merge_queue_entries e ON e.batch_id=b.id
         JOIN merge_queue_checks c ON c.queue_id=b.queue_id AND c.entry_id=e.id
         WHERE b.id=?1 AND c.integration_commit=b.integration_commit AND c.suite='profile'
         ORDER BY c.started_at,c.check_id,c.id",
    )?;
    let mut rows = stmt.query([batch])?;
    let mut checks = Vec::new();
    let mut profile_id = None;
    let mut sandbox = None;
    while let Some(row) = rows.next()? {
        let profile = row.get::<_, Option<String>>(0)?;
        let isolation = row
            .get::<_, Option<String>>(1)?
            .and_then(|s| serde_json::from_str::<VerifierSandbox>(&s).ok());
        if checks.is_empty() {
            profile_id = profile;
            sandbox = isolation;
        } else {
            // Never present one check's sandbox or profile as common to all.
            if profile_id != profile {
                profile_id = None;
            }
            if sandbox != isolation {
                sandbox = None;
            }
        }
        let check = VerifierCheck {
            check_id: row.get(2)?,
            state: row.get(3)?,
            exit_code: row.get(4)?,
            duration_ms: row.get::<_, Option<i64>>(5)?.map(|n| n as u64),
            log_sha256: row.get(6)?,
            log_bytes: row.get::<_, Option<i64>>(7)?.map(|n| n as u64),
        };
        gaps.check(&[
            (
                "mergedVerifier.checks[].exitCode",
                check.exit_code.is_none(),
            ),
            (
                "mergedVerifier.checks[].durationMs",
                check.duration_ms.is_none(),
            ),
            (
                "mergedVerifier.checks[].logSha256",
                check.log_sha256.is_none(),
            ),
            (
                "mergedVerifier.checks[].logBytes",
                check.log_bytes.is_none(),
            ),
        ]);
        checks.push(check);
    }
    gaps.check(&[
        ("mergedVerifier.profileId", profile_id.is_none()),
        ("mergedVerifier.sandbox", sandbox.is_none()),
    ]);
    if let Some(s) = &sandbox {
        gaps.check(&[
            ("mergedVerifier.sandbox.fs", s.fs.is_none()),
            ("mergedVerifier.sandbox.net", s.net.is_none()),
        ]);
    }
    Ok(MergedVerifier {
        profile_id,
        sandbox,
        checks,
    })
}

fn commands(
    conn: &Connection,
    verifier: Option<&ProfileVerifier>,
    merged: &MergedVerifier,
) -> rusqlite::Result<Option<Vec<Vec<String>>>> {
    let (Some(verifier), Some(id)) = (verifier, &merged.profile_id) else {
        return Ok(None);
    };
    let config: String = conn.query_row(
        "SELECT config_toml FROM verify_profiles WHERE id=?1",
        [id],
        |row| row.get(0),
    )?;
    let Ok(profile) = verifier.parse_profile(&config) else {
        return Ok(None);
    };
    // The frozen profile, not its current replacement, supplies argv and execution order.
    let executed: Vec<_> = merged
        .checks
        .iter()
        .filter(|c| c.state != "skipped" && c.state != "running")
        .collect();
    let commands: Vec<_> = profile
        .checks
        .into_iter()
        .filter(|spec| executed.iter().any(|c| c.check_id == spec.id))
        .map(|spec| spec.run)
        .collect();
    Ok((commands.len() == executed.len()).then_some(commands))
}

fn reviews(
    conn: &Connection,
    batch: &str,
    gaps: &mut Gaps,
) -> rusqlite::Result<(Vec<ReviewLedgerItem>, u64)> {
    let mut stmt = conn.prepare(
        "SELECT r.reviewer_slot,r.verdict,r.points_json FROM review_rounds r
         WHERE EXISTS (SELECT 1 FROM merge_queue_entries e WHERE e.batch_id=?1
            AND e.run_id=r.run_id AND (r.task_card_id IS NULL OR r.task_card_id=e.task_card_id))
         ORDER BY r.run_id,r.created_at,r.id",
    )?;
    let mut rows = stmt.query([batch])?;
    let mut ledger = Vec::new();
    let mut omitted = 0;
    while let Some(row) = rows.next()? {
        let points: Value = serde_json::from_str(&row.get::<_, String>(2)?)
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        let points = points.as_array().map(Vec::as_slice).unwrap_or_default();
        // Even a pass with no findings is a recorded review. A legacy free-form
        // ref is not a file path, line range, snapshot hash, or proof of execution.
        let items = if points.is_empty() {
            &[Value::Null][..]
        } else {
            points
        };
        for point in items {
            if ledger.len() == LEDGER_LIMIT {
                omitted += 1;
                continue;
            }
            let string = |key: &str| point[key].as_str().map(str::to_owned);
            let item = ReviewLedgerItem {
                snapshot_sha256: string("snapshotSha256"),
                path: string("path"),
                lines: serde_json::from_value::<Vec<[u32; 2]>>(point["lines"].clone())
                    .ok()
                    .filter(|ranges| ranges.iter().all(|[start, end]| *start > 0 && start <= end)),
                reviewer_slot: row.get(0)?,
                provider: string("provider"),
                verdict: row.get(1)?,
                evidence_ref: string("evidenceRef").or_else(|| string("ref")),
                verified_command: point["verifiedCommand"].as_bool(),
            };
            gaps.check(&[
                (
                    "reviewLedger[].snapshotSha256",
                    item.snapshot_sha256.is_none(),
                ),
                ("reviewLedger[].path", item.path.is_none()),
                ("reviewLedger[].lines", item.lines.is_none()),
                ("reviewLedger[].reviewerSlot", item.reviewer_slot.is_none()),
                ("reviewLedger[].provider", item.provider.is_none()),
                ("reviewLedger[].verdict", item.verdict.is_none()),
                ("reviewLedger[].evidenceRef", item.evidence_ref.is_none()),
                (
                    "reviewLedger[].verifiedCommand",
                    item.verified_command.is_none(),
                ),
            ]);
            ledger.push(item);
        }
    }
    Ok((ledger, omitted))
}

fn harvest(conn: &Connection, batch: &str, gaps: &mut Gaps) -> rusqlite::Result<HarvestGate> {
    let mut stmt = conn.prepare(
        "SELECT h.check_id,h.class,h.resolution,h.path FROM harvest_findings h
         JOIN merge_queue_entries e ON e.card_worktree_id=h.card_worktree_id
         WHERE e.batch_id=?1 ORDER BY e.seq,h.created_at,h.id",
    )?;
    let findings = stmt
        .query_map([batch], |row| {
            let path: Option<String> = row.get(3)?;
            gaps.check(&[("harvestGate.findings[].path", path.is_none())]);
            Ok(HarvestFinding {
                check_id: row.get(0)?,
                class: row.get(1)?,
                resolution: row.get(2)?,
                path,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let open = findings
        .iter()
        .filter(|h| h.class == "risk" && h.resolution == "open")
        .count() as u32;
    Ok(HarvestGate { findings, open })
}

fn contracts(
    conn: &Connection,
    subject: &Subject,
    gaps: &mut Gaps,
) -> rusqlite::Result<Option<Contracts>> {
    let mut stmt = conn.prepare(
        "SELECT d.path,d.symbol,d.change,d.coverage,
                (SELECT count(*) FROM contract_notices n WHERE n.delta_id=d.id)
         FROM contract_deltas d WHERE d.project_id=?1 AND d.run_id=?2 AND d.task_card_id=?3
           AND d.attempt=?4 AND d.harvest_sha=?5 ORDER BY d.path,d.symbol",
    )?;
    let mut deltas = Vec::new();
    let mut notices = 0;
    let mut coverage = BTreeSet::new();
    let mut incomplete = false;
    for card in &subject.cards {
        let mut rows = stmt.query(params![
            subject.project_id,
            card.run_id,
            card.task_card_id,
            card.attempt,
            card.harvest_sha
        ])?;
        let before = deltas.len();
        while let Some(row) = rows.next()? {
            deltas.push(ContractDelta {
                path: row.get(0)?,
                symbol: row.get(1)?,
                change: row.get(2)?,
            });
            coverage.insert(row.get::<_, String>(3)?);
            notices += row.get::<_, u32>(4)?;
        }
        // A recorded zero-delta index is distinct from an unavailable indexer.
        let fact: Option<String> = conn
            .query_row(
                "SELECT json_extract(payload_json,'$.coverage') FROM run_events
             WHERE run_id=?1 AND kind='contract.delta' AND idempotency_key=?2",
                params![
                    card.run_id,
                    format!("contract.delta:{}:{}", card.task_card_id, card.attempt)
                ],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten();
        if let Some(value) = fact {
            coverage.insert(value);
        } else if before == deltas.len() {
            let failed: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM run_events WHERE run_id=?1 AND kind='contract.gate'
                 AND json_extract(payload_json,'$.taskCardId')=?2 AND json_extract(payload_json,'$.attempt')=?3
                 AND json_extract(payload_json,'$.reason')='index_failed')",
                params![card.run_id, card.task_card_id, card.attempt], |row| row.get(0),
            )?;
            gaps.missing(
                "contracts",
                if failed {
                    "index_failed"
                } else {
                    "indexer_unavailable"
                },
            );
            incomplete = true;
        }
    }
    if coverage.is_empty() {
        return Ok(None);
    }
    let coverage = if incomplete {
        gaps.missing("contracts.coverage", "incomplete_index");
        None
    } else if coverage.contains("partial") {
        Some("partial".into())
    } else {
        coverage.into_iter().next()
    };
    Ok(Some(Contracts {
        deltas,
        notices,
        coverage,
    }))
}

fn bypasses(conn: &Connection, batch: &str) -> rusqlite::Result<Vec<Bypass>> {
    // One audit can cover many findings. Drive from the append-only chain,
    // resolving decision targets as well as direct card, tree and run targets.
    let mut stmt = conn.prepare(
        "WITH members AS (SELECT run_id,task_card_id,card_worktree_id FROM merge_queue_entries WHERE batch_id=?1),
         approvals AS (
            SELECT a.seq,a.action,coalesce(d.choice,json_extract(a.detail_json,'$.choice')) AS choice
            FROM approval_audit a LEFT JOIN decisions d
              ON d.id=coalesce(json_extract(a.detail_json,'$.decisionId'),a.target_id) AND d.state='resolved'
            WHERE a.outcome='succeeded' AND EXISTS (
                SELECT 1 FROM members m
                WHERE (d.run_id=m.run_id AND (d.task_card_id IS NULL OR d.task_card_id=m.task_card_id))
                   OR a.target_id IN (m.task_card_id,m.card_worktree_id)
                   OR json_extract(a.detail_json,'$.cardWorktreeId')=m.card_worktree_id
                   OR (d.id IS NULL AND coalesce(json_extract(a.detail_json,'$.runId'),a.target_id)=m.run_id
                       AND coalesce(json_extract(a.detail_json,'$.taskCardId'),m.task_card_id)=m.task_card_id
                       AND coalesce(json_extract(a.detail_json,'$.cardWorktreeId'),m.card_worktree_id)=m.card_worktree_id)
                   OR EXISTS (SELECT 1 FROM harvest_findings h WHERE h.card_worktree_id=m.card_worktree_id
                              AND h.approval_audit_seq=a.seq AND h.resolution='accepted')
            )
         )
         SELECT seq,coalesce(choice,action) FROM approvals
         WHERE action IN ('harvest.findings_accepted','verify.mode_override','verify.skip','budget.override',
                          'verify.trust','seat.unverified_accepted','run.unsandboxed_write','run.allow_repo_hooks',
                          'accept_findings','run_weak_isolation','accept_drift','skip_verify','accept_unverified')
            OR choice IN ('accept_findings','run_weak_isolation','accept_drift','accept_current',
                          'accept_unverified','skip_verify','force_dispatch','authorize_extra_round',
                          'authorize_extra_heal','raise_budget','unlimited_this_run','synthesize_with_dispute',
                          'adopt_claude','adopt_gemini','pick_winner','trust_and_run')
         ORDER BY seq",
    )?;
    let rows = stmt.query_map([batch], |row| {
        Ok(Bypass {
            audit_seq: row.get(0)?,
            action: row.get(1)?,
        })
    })?;
    rows.collect()
}

fn adversarial(
    conn: &Connection,
    batch: &str,
    gaps: &mut Gaps,
) -> rusqlite::Result<Option<Adversarial>> {
    let mut stmt = conn.prepare(
        "SELECT e.run_id,w.seat_id,json_extract(r.payload_json,'$.tests')
         FROM merge_queue_entries e
         LEFT JOIN race_entries w ON w.queue_entry_id=e.id AND w.run_id=e.run_id
         LEFT JOIN run_events r ON r.run_id=w.run_id AND r.kind='race.scored'
             AND json_extract(r.payload_json,'$.winnerEntryId')=w.id
         WHERE e.batch_id=?1 AND e.source='race_winner' ORDER BY e.seq",
    )?;
    let mut rows = stmt.query([batch])?;
    let Some(row) = rows.next()? else {
        gaps.missing("adversarial", "not_run");
        return Ok(None);
    };
    // No per-test results are persisted before B21. A rounded score is not
    // a pass count, and frozen suites alone do not prove execution.
    let tests = row
        .get::<_, Option<String>>(2)?
        .and_then(|raw| serde_json::from_str::<AdversarialTests>(&raw).ok());
    let mut suites = conn.prepare(
        "SELECT seat_id,frozen_tests_sha256 FROM race_entries
         WHERE run_id=?1 AND seat_id<>?2 AND frozen_tests_sha256 IS NOT NULL ORDER BY seat_id",
    )?;
    let frozen_suites = suites
        .query_map(
            params![row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?],
            |r| {
                Ok(FrozenSuite {
                    author: r.get(0)?,
                    sha256: r.get(1)?,
                })
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if frozen_suites.is_empty() {
        gaps.missing("adversarial", "frozen_suites_unavailable");
        return Ok(None);
    }
    let Some(tests) = tests else {
        gaps.missing("adversarial", "test_counts_unavailable");
        return Ok(None);
    };
    if rows.next()?.is_some() {
        gaps.missing("adversarial", "aggregate_unavailable");
        return Ok(None);
    }
    Ok(Some(Adversarial {
        authors: frozen_suites.len() as u32,
        frozen_suites,
        tests,
    }))
}
