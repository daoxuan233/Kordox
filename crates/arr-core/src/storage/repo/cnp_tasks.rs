use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

use super::{encode_json, read_json};
use crate::{
    error::{AppError, ErrorCode},
    storage::{db::db_error, Storage},
};

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct CnpTask {
    pub id: String,
    pub node_id: String,
    pub transport: String,
    pub root: Option<PathBuf>,
    pub project_id: Option<String>,
    pub base: Option<String>,
    pub head: Option<String>,
    pub state: String,
    pub write: bool,
    pub scope: Option<Vec<String>>,
    pub error: Option<AppError>,
}

impl Storage {
    pub(crate) async fn cnp_task(&self, id: &str) -> Result<Option<CnpTask>, AppError> {
        let id = id.to_owned();
        self.read(move |conn| {
            conn.query_row(
                "SELECT record_json FROM cnp_tasks WHERE id=?1",
                [id],
                |row| read_json(row, 0),
            )
            .optional()
            .map_err(db_error)
        })
        .await
    }

    pub(crate) async fn reserve_cnp_task(&self, task: CnpTask) -> Result<(), AppError> {
        let json = encode_json(&task)?;
        self.write(move |conn| {
            let changes = conn
                .execute(
                    "INSERT INTO cnp_tasks(id,record_json) VALUES (?1,?2) ON CONFLICT DO NOTHING",
                    params![task.id, json],
                )
                .map_err(db_error)?;
            if changes == 0 {
                return Err(AppError::new(
                    ErrorCode::BridgeResultUnknown,
                    "Span already exists; inspect the recorded task",
                ));
            }
            Ok(())
        })
        .await
    }

    pub(crate) async fn update_cnp_task(
        &self,
        task: &CnpTask,
        expected: &str,
    ) -> Result<(), AppError> {
        let id = task.id.clone();
        let json = encode_json(&task)?;
        let expected = expected.to_owned();
        self.write(move |conn| {
            let count = conn.execute("UPDATE cnp_tasks SET record_json=?2 WHERE id=?1 AND json_extract(record_json,'$.state')=?3",
                params![id, json, expected]).map_err(db_error)?;
            if count != 1 {
                return Err(AppError::new(ErrorCode::DecisionStale, "Remote task state changed"));
            }
            Ok(())
        }).await
    }
}
