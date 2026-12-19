use rusqlite::{params, Row};
use serde_json::Value;

use crate::{
    clock::now_utc_ms,
    error::AppError,
    storage::{db::db_error, Storage},
};

use super::{encode_json, read_json, require_changed};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Provisioning,
    Ready,
    Executing,
    Harvesting,
    Harvested,
    MergedToRun,
    Discarded,
    Failed,
}

impl State {
    fn tag(self) -> &'static str {
        match self {
            Self::Provisioning => "provisioning",
            Self::Ready => "ready",
            Self::Executing => "executing",
            Self::Harvesting => "harvesting",
            Self::Harvested => "harvested",
            Self::MergedToRun => "merged_to_run",
            Self::Discarded => "discarded",
            Self::Failed => "failed",
        }
    }
}

#[derive(Clone, Debug)]
pub struct CardWorktree {
    pub id: String,
    pub run_id: String,
    pub task_card_id: String,
    pub attempt: u32,
    pub path: String,
    pub base_sha: String,
    pub harvest_sha: Option<String>,
    pub harvest_ref: Option<String>,
    pub integrity: Value,
    pub state: State,
    pub updated_at: i64,
    pub discarded_at: Option<i64>,
}

impl CardWorktree {
    pub(crate) fn is_seed(&self) -> bool {
        self.integrity["mode"] == "seed"
    }

    pub(crate) fn integration_blocked(&self) -> bool {
        // Older conflict rows retained the harvest commit without a separate marker.
        self.state == State::Failed
            && (self.integrity["integrationConflict"].is_string() || self.harvest_sha.is_some())
    }
}

fn decode(row: &Row<'_>) -> rusqlite::Result<CardWorktree> {
    let tag = row.get::<_, String>(9)?;
    let state = [
        State::Provisioning,
        State::Ready,
        State::Executing,
        State::Harvesting,
        State::Harvested,
        State::MergedToRun,
        State::Discarded,
        State::Failed,
    ]
    .into_iter()
    .find(|s| s.tag() == tag)
    .ok_or(rusqlite::Error::InvalidQuery)?;
    Ok(CardWorktree {
        id: row.get(0)?,
        run_id: row.get(1)?,
        task_card_id: row.get(2)?,
        attempt: row.get(3)?,
        path: row.get(4)?,
        base_sha: row.get(5)?,
        harvest_sha: row.get(6)?,
        harvest_ref: row.get(7)?,
        integrity: read_json(row, 8)?,
        state,
        updated_at: row.get(10)?,
        discarded_at: row.get(11)?,
    })
}

const COLS: &str = "w.id,w.run_id,w.task_card_id,w.attempt,w.path,w.base_sha,w.harvest_sha,
                     w.harvest_ref,w.integrity_json,w.state,w.updated_at,w.discarded_at";

fn summaries(
    conn: &rusqlite::Connection,
    req: crate::ipc::dto::CardWorktreesListReq,
) -> Result<Vec<crate::ipc::dto::CardWorktreeView>, AppError> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {COLS},p.root_path FROM card_worktrees w
         JOIN orchestration_runs r ON r.id=w.run_id JOIN projects p ON p.id=r.project_id
         WHERE w.run_id=?1 AND (?2 IS NULL OR w.task_card_id=?2)
         ORDER BY w.task_card_id,w.attempt,w.id"
        ))
        .map_err(db_error)?;
    let rows = stmt
        .query_map(params![req.run_id, req.task_card_id], |row| {
            let w = decode(row)?;
            let root: String = row.get(12)?;
            // External checkouts have no safe project-relative representation.
            let path = std::path::Path::new(&w.path);
            let relative_path = path
                .strip_prefix(root)
                .ok()
                .filter(|p| {
                    p.components()
                        .all(|c| matches!(c, std::path::Component::Normal(_)))
                })
                .and_then(|p| p.to_str())
                .map(|p| {
                    if p.is_empty() {
                        ".".into()
                    } else {
                        p.replace('\\', "/")
                    }
                })
                .filter(|p| {
                    !p.starts_with('/') && !p.contains(':') && !p.split('/').any(|s| s == "..")
                });
            Ok(crate::ipc::dto::CardWorktreeView {
                id: w.id,
                task_card_id: w.task_card_id,
                attempt: w.attempt,
                state: w.state.tag().into(),
                relative_path,
                base_sha: w.base_sha,
                harvest_sha: w.harvest_sha,
                updated_at: w.updated_at,
            })
        })
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

impl Storage {
    pub async fn card_worktrees_list(
        &self,
        req: crate::ipc::dto::CardWorktreesListReq,
    ) -> Result<Vec<crate::ipc::dto::CardWorktreeView>, AppError> {
        self.read(move |conn| summaries(conn, req)).await
    }

    pub(crate) async fn card_diff_archive(
        &self,
        run: String,
        card: String,
        attempt: u32,
    ) -> Result<(u64, String), AppError> {
        use rusqlite::OptionalExtension;
        self.read(move |conn| {
            let (bytes, sha256): (i64, String) = conn.query_row(
                "SELECT json_extract(w.integrity_json,'$.diffArchive.bytes'),
                        json_extract(w.integrity_json,'$.diffArchive.sha256')
                 FROM card_worktrees w JOIN task_cards c ON c.id=w.task_card_id AND c.run_id=w.run_id
                 WHERE w.run_id=?1 AND c.card_key=?2 AND w.attempt=?3 AND w.harvest_sha IS NOT NULL
                   AND json_type(w.integrity_json,'$.diffArchive.bytes')='integer'
                   AND json_type(w.integrity_json,'$.diffArchive.sha256')='text'
                   AND json_extract(w.integrity_json,'$.mode')!='seed'",
                params![run,card,attempt], |row| Ok((row.get(0)?, row.get(1)?)),
            ).optional().map_err(db_error)?.ok_or_else(arr_kernel_api::context::incomplete)?;
            Ok((bytes.try_into().map_err(|_| arr_kernel_api::context::incomplete())?, sha256))
        }).await
    }

    pub async fn card_worktrees(&self, run_id: &str) -> Result<Vec<CardWorktree>, AppError> {
        let run = run_id.to_owned();
        self.read(move |conn| {
            let mut query = conn
                .prepare(&format!(
                "SELECT {COLS} FROM card_worktrees w WHERE w.run_id=?1 ORDER BY w.created_at,w.id"
            ))
                .map_err(db_error)?;
            let rows = query.query_map([run], decode).map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }

    pub(crate) async fn insert_card_worktree(&self, row: CardWorktree) -> Result<(), AppError> {
        self.write(move |conn| {
            let now = now_utc_ms();
            let changed = conn.execute(
                "INSERT INTO card_worktrees (id,run_id,task_card_id,attempt,path,base_sha,integrity_json,state,created_at,updated_at)
                 SELECT ?1,?2,c.id,?4,?5,?6,?7,'provisioning',?8,?8 FROM task_cards c
                 WHERE c.id=?3 AND c.run_id=?2",
                params![row.id,row.run_id,row.task_card_id,row.attempt,row.path,row.base_sha,encode_json(&row.integrity)?,now],
            ).map_err(db_error)?;
            require_changed(changed, "Card worktree")
        }).await
    }

    pub(crate) async fn transition_card_worktree(
        &self,
        mut row: CardWorktree,
        next: State,
    ) -> Result<CardWorktree, AppError> {
        use State::*;
        if !matches!(
            (row.state, next),
            (Provisioning, Ready | Failed)
                | (Ready, Executing | Failed)
                | (Executing, Harvesting | Failed)
                | (Harvesting, Harvested | Failed)
                | (Harvested, MergedToRun | Discarded | Failed)
                | (Failed, Discarded)
        ) {
            return Err(crate::sandbox::violation(
                "Invalid card worktree transition",
            ));
        }
        self.write(move |conn| {
            let now = now_utc_ms();
            let changed = conn.execute(
                "UPDATE card_worktrees SET state=?3,base_sha=?4,harvest_sha=?5,harvest_ref=?6,integrity_json=?7,updated_at=?8
                 WHERE id=?1 AND state=?2",
                params![row.id,row.state.tag(),next.tag(),row.base_sha,row.harvest_sha,row.harvest_ref,encode_json(&row.integrity)?,now],
            ).map_err(db_error)?;
            require_changed(changed, "Card worktree")?;
            row.updated_at = now;
            row.state = next;
            Ok(row)
        }).await
    }

    pub(crate) async fn mark_card_tree_removed(&self, id: String) -> Result<(), AppError> {
        self.write(move |conn| {
            conn.execute("UPDATE card_worktrees SET discarded_at=?2 WHERE id=?1 AND state IN ('merged_to_run','discarded')",
                params![id,now_utc_ms()]).map_err(db_error)?;
            Ok(())
        }).await
    }

    pub(crate) async fn card_tree_inventory(
        &self,
        project: String,
    ) -> Result<Vec<(CardWorktree, bool, bool)>, AppError> {
        self.read(move |conn| {
            let mut query = conn.prepare(&format!(
                "SELECT {COLS}, r.state IN ('completed','failed','cancelled'),
                        EXISTS(SELECT 1 FROM sandbox_merges m WHERE m.run_id=r.id AND m.state='applying')
                 FROM card_worktrees w JOIN orchestration_runs r ON r.id=w.run_id WHERE r.project_id=?1"
            )).map_err(db_error)?;
            let rows = query.query_map([project], |row| Ok((decode(row)?,row.get(12)?,row.get(13)?))).map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        }).await
    }

    pub(crate) async fn retained_card_paths(&self) -> Result<Vec<std::path::PathBuf>, AppError> {
        self.read(|conn| {
            let mut query = conn.prepare(
                "SELECT w.path FROM card_worktrees w
                 WHERE COALESCE(json_extract(w.integrity_json,'$.mode'),'') <> 'seed'
                   AND (w.discarded_at IS NULL
                    OR EXISTS(SELECT 1 FROM sandbox_merges m WHERE m.run_id=w.run_id AND m.state='applying'))",
            ).map_err(db_error)?;
            let rows = query.query_map([], |row| row.get::<_, String>(0).map(Into::into)).map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        }).await
    }

    pub(crate) async fn invalidate_run_card_outputs(&self, run: String) -> Result<(), AppError> {
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            tx.execute("DELETE FROM sandbox_outputs WHERE run_id=?1", [&run])
                .map_err(db_error)?;
            tx.execute(
                "UPDATE card_worktrees SET state='discarded',updated_at=?2
                 WHERE run_id=?1 AND state!='discarded'",
                params![run, now_utc_ms()],
            )
            .map_err(db_error)?;
            tx.commit().map_err(db_error)
        })
        .await
    }
}
