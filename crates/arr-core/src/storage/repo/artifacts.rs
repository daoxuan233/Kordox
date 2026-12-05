use rusqlite::{params, OptionalExtension, Row};

use crate::{
    error::AppError,
    ids::new_id,
    storage::{db::db_error, Storage},
};

use super::{bind_count, read_count};

const COLUMNS: &str =
    "id, project_id, session_id, span_id, rel_path, kind, sha256, bytes, observed_at";

#[derive(Clone)]
pub struct Artifact {
    pub project_id: String,
    pub session_id: Option<String>,
    pub span_id: Option<String>,
    pub rel_path: String,
    pub kind: String,
    pub sha256: String,
    pub bytes: u64,
    pub observed_at: i64,
}

#[derive(Clone)]
pub struct ArtifactRecord {
    pub id: String,
    pub artifact: Artifact,
}

impl Storage {
    pub async fn record_artifact(&self, artifact: Artifact) -> Result<ArtifactRecord, AppError> {
        self.write(move |conn| {
            let id = new_id();
            conn.execute(
                &format!(
                    "INSERT INTO artifacts ({COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"
                ),
                params![
                    id,
                    artifact.project_id,
                    artifact.session_id,
                    artifact.span_id,
                    artifact.rel_path,
                    artifact.kind,
                    artifact.sha256,
                    bind_count(artifact.bytes)?,
                    artifact.observed_at
                ],
            )
            .map_err(db_error)?;
            Ok(ArtifactRecord { id, artifact })
        })
        .await
    }

    pub async fn latest_artifact(
        &self,
        project_id: &str,
        rel_path: &str,
    ) -> Result<Option<ArtifactRecord>, AppError> {
        let (project_id, rel_path) = (project_id.to_owned(), rel_path.to_owned());
        self.read(move |conn| {
            conn.query_row(
                &format!(
                    "SELECT {COLUMNS} FROM artifacts WHERE project_id = ?1 AND rel_path = ?2
                          ORDER BY observed_at DESC, id DESC LIMIT 1"
                ),
                params![project_id, rel_path],
                decode,
            )
            .optional()
            .map_err(db_error)
        })
        .await
    }

    pub async fn list_artifacts(
        &self,
        project_id: &str,
        session_id: Option<&str>,
    ) -> Result<Vec<ArtifactRecord>, AppError> {
        let (project_id, session_id) = (project_id.to_owned(), session_id.map(str::to_owned));
        self.read(move |conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {COLUMNS} FROM artifacts WHERE project_id = ?1 AND (?2 IS NULL OR session_id = ?2)
                 ORDER BY observed_at DESC, id DESC"
            )).map_err(db_error)?;
            let rows = stmt.query_map(params![project_id, session_id], decode).map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }
}

fn decode(row: &Row<'_>) -> rusqlite::Result<ArtifactRecord> {
    Ok(ArtifactRecord {
        id: row.get(0)?,
        artifact: Artifact {
            project_id: row.get(1)?,
            session_id: row.get(2)?,
            span_id: row.get(3)?,
            rel_path: row.get(4)?,
            kind: row.get(5)?,
            sha256: row.get(6)?,
            bytes: read_count(row, 7)?,
            observed_at: row.get(8)?,
        },
    })
}
