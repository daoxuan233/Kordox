use std::collections::BTreeSet;

use arr_kernel_api::{ActorContext, AuditOutcome, Tier};
use arr_types::redact::Redactor;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    approval::guard::{Action, Guard},
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    orchestrator::events::{Kind, Writer},
    sandbox::violation,
    storage::{db::db_error, Storage},
};

use super::{approval_audit::redact_path_detail, encode_json, read_json};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    pub check_id: String,
    pub class: &'static str,
    pub path: String,
    pub detail: Value,
    pub fingerprint: String,
    pub resolution: &'static str,
}

impl Finding {
    pub(crate) fn blocked(check: &str, path: &str, reason: &str) -> Self {
        let detail = json!({"reason": reason});
        Self {
            check_id: check.into(),
            class: "integrity",
            path: path.into(),
            fingerprint: crate::sandbox::harvest_gate::digest(
                &[check, path, reason].join("\0").into_bytes(),
            ),
            detail,
            resolution: "blocked",
        }
    }

    pub(crate) fn git_metadata(path: &str, restored: bool) -> Self {
        let mut row = Self::blocked("git_integrity", path, "metadata_changed");
        if restored {
            row.resolution = "auto_restored";
        }
        row
    }

    pub(crate) fn risks(amendment: Value) -> Result<Vec<Self>, AppError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Risk {
            check_id: String,
            path: String,
            #[serde(default)]
            line: Option<u64>,
            #[serde(default)]
            fingerprint: Option<String>,
        }
        let risks: Vec<Risk> = serde_json::from_value(amendment)
            .map_err(|_| violation("Invalid harvest risk amendment"))?;
        risks.into_iter().map(|risk| {
            let (fingerprint, detail) = match (risk.check_id.as_str(), risk.line, risk.fingerprint) {
                ("secret", Some(line), Some(hash)) if line > 0 && hash.len() == 64
                    && hash.bytes().all(|b| b.is_ascii_hexdigit()) =>
                    (hash.clone(), json!({"fingerprint": hash, "location": format!("{}:{line}", risk.path)})),
                ("write_scope" | "symlink" | "ci_lockfile", None, None) =>
                    (crate::sandbox::harvest_gate::digest(format!("{}\0{}", risk.check_id, risk.path).as_bytes()), json!({})),
                _ => return Err(violation("Invalid harvest risk finding")),
            };
            Ok(Self { check_id: risk.check_id, class: "risk", path: risk.path, detail, fingerprint, resolution: "open" })
        }).collect()
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredFinding {
    pub id: String,
    pub check_id: String,
    pub class: String,
    pub path: Option<String>,
    pub detail: Value,
    pub fingerprint: String,
    pub resolution: String,
}

fn locations(
    conn: &Connection,
    tree: &str,
) -> Result<Vec<crate::ipc::dto::HarvestFindingView>, AppError> {
    list(conn, tree)?
        .into_iter()
        .map(|f| {
            let line = f.detail["location"]
                .as_str()
                .and_then(|s| s.rsplit_once(':')?.1.parse().ok());
            if f.fingerprint.len() != 64 || !f.fingerprint.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(violation("Invalid harvest fingerprint"));
            }
            Ok(crate::ipc::dto::HarvestFindingView {
                id: f.id,
                check_id: f.check_id,
                class: f.class,
                fingerprint: f.fingerprint,
                path: f.path.map(|p| Redactor::diagnostics().location(&p)),
                line,
                resolution: f.resolution,
            })
        })
        .collect()
}

fn list(conn: &Connection, tree: &str) -> Result<Vec<StoredFinding>, AppError> {
    let mut stmt = conn
        .prepare(
            "SELECT id,check_id,class,path,detail_json,fingerprint,resolution FROM harvest_findings
         WHERE card_worktree_id=?1 ORDER BY check_id,path,fingerprint,id",
        )
        .map_err(db_error)?;
    let rows = stmt
        .query_map([tree], |row| {
            Ok(StoredFinding {
                id: row.get(0)?,
                check_id: row.get(1)?,
                class: row.get(2)?,
                path: row.get(3)?,
                detail: read_json(row, 4)?,
                fingerprint: row.get(5)?,
                resolution: row.get(6)?,
            })
        })
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

impl Storage {
    pub async fn harvest_findings_list(
        &self,
        req: crate::ipc::dto::HarvestFindingsListReq,
    ) -> Result<Vec<crate::ipc::dto::HarvestFindingView>, AppError> {
        self.read(move |conn| locations(conn, &req.card_worktree_id))
            .await
    }

    pub(crate) async fn seed_overlay_blocked(
        &self,
        run: &str,
        card: &str,
        attempt: u32,
    ) -> Result<bool, AppError> {
        let (run, card) = (run.to_owned(), card.to_owned());
        self.read(move |conn| {
            let failed: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM card_worktrees WHERE run_id=?1 AND task_card_id=?2 AND attempt=?3
                   AND (state <> 'harvested' AND state <> 'merged_to_run'))",
                params![run, card, attempt],
                |row| row.get(0),
            ).map_err(db_error)?;
            Ok(failed || attempt_blocked(conn, &run, &card, attempt)?)
        }).await
    }

    pub async fn harvest_findings(&self, tree: &str) -> Result<Vec<StoredFinding>, AppError> {
        let tree = tree.to_owned();
        self.read(move |conn| list(conn, &tree)).await
    }

    pub(crate) async fn record_harvest_findings(
        &self,
        tree: String,
        findings: Vec<Finding>,
    ) -> Result<(), AppError> {
        if findings.is_empty() {
            return Ok(());
        }
        self.write(move |conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_error)?;
            let guard = Guard::new(
                ActorContext::system(),
                Action::HarvestIntegrity,
                tree.clone(),
            );
            let mut seen = BTreeSet::new();
            for mut finding in findings {
                redact_path_detail(&mut finding.detail);
                finding.path = Redactor::diagnostics().location(&finding.path);
                let detail = encode_json(&finding.detail)?;
                if !seen.insert((finding.check_id.clone(), finding.path.clone(), finding.fingerprint.clone(), detail.clone())) {
                    continue;
                }
                let seq = if finding.class == "integrity" {
                    Some(guard.append(&tx, AuditOutcome::Forbidden, json!({
                        "checkId": finding.check_id, "path": finding.path,
                        "fingerprint": finding.fingerprint, "resolution": finding.resolution,
                    }))?)
                } else { None };
                tx.execute(
                    "INSERT INTO harvest_findings
                     (id,card_worktree_id,check_id,class,path,detail_json,fingerprint,resolution,approval_audit_seq,created_at)
                     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
                    params![crate::ids::new_id(),tree,finding.check_id,finding.class,finding.path,
                        detail,finding.fingerprint,finding.resolution,seq,now_utc_ms()],
                ).map_err(db_error)?;
            }
            record_event(&tx, &tree, "recorded", seen.len())?;
            tx.commit().map_err(db_error)
        }).await
    }

    pub(crate) async fn harvest_decision_context(
        &self,
        run: &str,
        step: &str,
        card: &str,
    ) -> Result<Option<Approval>, AppError> {
        let (run, step, card) = (run.to_owned(), step.to_owned(), card.to_owned());
        self.read(move |conn| for_step(conn, &run, &step, &card))
            .await
    }

    pub(crate) async fn harvest_completion_context(
        &self,
        run: &str,
        step: &str,
        card: &str,
    ) -> Result<Option<Approval>, AppError> {
        let (run, step, card) = (run.to_owned(), step.to_owned(), card.to_owned());
        self.read(move |conn| for_execution(conn, &run, &step, &card, "running"))
            .await
    }
}

pub(super) fn attempt_blocked(
    conn: &Connection,
    run: &str,
    card: &str,
    attempt: u32,
) -> Result<bool, AppError> {
    conn.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM card_worktrees w JOIN harvest_findings f ON f.card_worktree_id=w.id
            WHERE w.run_id=?1 AND w.task_card_id=?2 AND w.attempt=?3
              AND (f.class='integrity' OR f.resolution<>'accepted')
        )",
        params![run, card, attempt],
        |row| row.get(0),
    )
    .map_err(db_error)
}

pub(crate) struct Approval {
    pub tree: String,
    sha: String,
    pub findings: Vec<StoredFinding>,
}

impl Approval {
    pub fn tier(&self) -> Tier {
        if self.findings.iter().any(|f| f.check_id == "write_scope") {
            Tier::T3
        } else {
            Tier::T2
        }
    }

    pub fn summary(&self) -> Value {
        let paths: BTreeSet<_> = self
            .findings
            .iter()
            .filter(|f| f.check_id == "write_scope")
            .filter_map(|f| f.path.as_deref())
            .collect();
        json!({"cardWorktreeId": self.tree, "harvestSha": self.sha,
               "findings": self.findings, "approvedOutOfScopePaths": paths})
    }

    pub fn accept(self, tx: &Transaction<'_>, audit_seq: i64) -> Result<(), AppError> {
        let count = tx
            .execute(
                "UPDATE harvest_findings SET resolution='accepted',approval_audit_seq=?2
             WHERE card_worktree_id=?1 AND class='risk' AND resolution='open'",
                params![self.tree, audit_seq],
            )
            .map_err(db_error)?;
        if count != self.findings.len() {
            return Err(violation("Harvest findings changed during acceptance"));
        }
        record_event(tx, &self.tree, "accepted", count)?;
        Ok(())
    }

    pub fn audit_detail(&self) -> Value {
        let findings: Vec<_> = self
            .findings
            .iter()
            .map(|f| {
                if f.check_id == "secret" {
                    f.detail.clone()
                } else {
                    json!({"checkId":f.check_id,"path":f.path,"fingerprint":f.fingerprint})
                }
            })
            .collect();
        json!({"cardWorktreeId": self.tree, "findings": findings})
    }
}

fn record_event(
    tx: &Transaction<'_>,
    tree: &str,
    action: &str,
    count: usize,
) -> Result<(), AppError> {
    let run: String = tx
        .query_row(
            "SELECT run_id FROM card_worktrees WHERE id=?1",
            [tree],
            |r| r.get(0),
        )
        .map_err(db_error)?;
    if let Some(writer) = Writer::new(tx, &run, now_utc_ms())? {
        writer.append(
            Kind::HarvestRecorded,
            json!({"tree":tree,"action":action,"count":count}),
            None,
        )?;
        writer.checkpoint(false)?;
    }
    Ok(())
}

pub(crate) fn for_step(
    conn: &Connection,
    run: &str,
    step: &str,
    card: &str,
) -> Result<Option<Approval>, AppError> {
    for_execution(conn, run, step, card, "done")
}

fn for_execution(
    conn: &Connection,
    run: &str,
    step: &str,
    card: &str,
    step_state: &str,
) -> Result<Option<Approval>, AppError> {
    let tree = conn.query_row(
        "SELECT w.id,w.harvest_sha,w.state FROM card_worktrees w
         JOIN orchestration_steps s ON s.run_id=w.run_id AND s.task_card_id=w.task_card_id AND s.attempt=w.attempt
         WHERE w.run_id=?1 AND s.id=?2 AND w.task_card_id=?3 AND s.kind='execution' AND s.state=?4",
        params![run,step,card,step_state],
        |row| Ok((row.get::<_, String>(0)?,row.get::<_, Option<String>>(1)?,row.get::<_, String>(2)?)),
    ).optional().map_err(db_error)?;
    let Some((tree, sha, state)) = tree else {
        return Ok(None);
    };
    let findings = list(conn, &tree)?;
    if findings.iter().any(|f| f.class == "integrity") {
        return Err(AppError::new(
            ErrorCode::GuardForbidden,
            "Integrity findings cannot be accepted",
        ));
    }
    let findings: Vec<_> = findings
        .into_iter()
        .filter(|f| f.resolution == "open")
        .collect();
    if findings.is_empty() {
        return Ok(None);
    }
    let sha = sha
        .filter(|_| state == "harvested")
        .ok_or_else(|| violation("Harvest findings do not refer to a retained commit"))?;
    Ok(Some(Approval {
        tree,
        sha,
        findings,
    }))
}
