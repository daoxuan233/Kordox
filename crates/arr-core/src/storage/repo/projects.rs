use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{BridgeProjectPatch, Project, ProjectUpdateReq},
    storage::{db::db_error, Storage},
};

use super::{not_found, require_changed};

const COLUMNS: &str =
    "id, name, root_path, ui_collapsed, sort_order, created_at, bridge_project_id, archived_at";

#[derive(Clone)]
pub struct ProjectRecord {
    pub project: Project,
    pub archived_at: Option<i64>,
}

impl Storage {
    pub async fn create_project(
        &self,
        name: String,
        root_path: String,
    ) -> Result<Project, AppError> {
        self.write(move |conn| {
            let id = new_id();
            conn.execute(
                "INSERT INTO projects (id, name, root_path, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![id, name, root_path, now_utc_ms()],
            )
            .map_err(|error| {
                if error.sqlite_error().is_some_and(|code| {
                    code.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
                }) {
                    AppError::new(
                        ErrorCode::ProjectAlreadyRegistered,
                        "Project path is already registered",
                    )
                } else {
                    db_error(error)
                }
            })?;
            Ok(find(conn, "id", &id)?
                .ok_or_else(|| not_found("Project"))?
                .project)
        })
        .await
    }

    pub async fn get_project(&self, id: &str) -> Result<Option<ProjectRecord>, AppError> {
        let id = id.to_owned();
        self.read(move |conn| find(conn, "id", &id)).await
    }

    pub async fn get_project_by_root(
        &self,
        root_path: &str,
    ) -> Result<Option<ProjectRecord>, AppError> {
        let root = root_path.to_owned();
        self.read(move |conn| find(conn, "root_path", &root)).await
    }

    pub async fn list_projects(
        &self,
        include_archived: bool,
    ) -> Result<Vec<ProjectRecord>, AppError> {
        self.read(move |conn| {
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT {COLUMNS} FROM projects WHERE ?1 OR archived_at IS NULL
                     ORDER BY sort_order, created_at, id"
                ))
                .map_err(db_error)?;
            let rows = stmt
                .query_map([include_archived], decode)
                .map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }

    pub async fn update_project(&self, patch: ProjectUpdateReq) -> Result<Project, AppError> {
        self.write(move |conn| {
            let (apply_bridge, bridge_id) = match patch.bridge_project_id {
                BridgeProjectPatch::Unchanged => (false, None),
                BridgeProjectPatch::Clear => (true, None),
                BridgeProjectPatch::Set(id) => (true, Some(id)),
            };
            let changed = conn
                .execute(
                    "UPDATE projects
                     SET name = COALESCE(?2, name), ui_collapsed = COALESCE(?3, ui_collapsed),
                         sort_order = COALESCE(?4, sort_order),
                         bridge_project_id = CASE WHEN ?5 THEN ?6 ELSE bridge_project_id END
                     WHERE id = ?1",
                    params![
                        patch.id,
                        patch.name,
                        patch.ui_collapsed,
                        patch.sort_order,
                        apply_bridge,
                        bridge_id
                    ],
                )
                .map_err(db_error)?;
            require_changed(changed, "Project")?;
            Ok(find(conn, "id", &patch.id)?
                .ok_or_else(|| not_found("Project"))?
                .project)
        })
        .await
    }

    pub async fn set_project_archived(&self, id: &str, archived: bool) -> Result<(), AppError> {
        let id = id.to_owned();
        self.write(move |conn| {
            let changed = conn
                .execute(
                    "UPDATE projects SET archived_at = CASE WHEN ?2
                        THEN COALESCE(archived_at, ?3) ELSE NULL END WHERE id = ?1",
                    params![id, archived, now_utc_ms()],
                )
                .map_err(db_error)?;
            require_changed(changed, "Project")
        })
        .await
    }
}

fn find(conn: &Connection, column: &str, key: &str) -> Result<Option<ProjectRecord>, AppError> {
    conn.query_row(
        &format!("SELECT {COLUMNS} FROM projects WHERE {column} = ?1"),
        [key],
        decode,
    )
    .optional()
    .map_err(db_error)
}

fn decode(row: &Row<'_>) -> rusqlite::Result<ProjectRecord> {
    Ok(ProjectRecord {
        project: Project {
            id: row.get(0)?,
            name: row.get(1)?,
            root_path: row.get(2)?,
            ui_collapsed: row.get(3)?,
            sort_order: row.get(4)?,
            created_at: row.get(5)?,
            bridge_project_id: row.get(6)?,
        },
        archived_at: row.get(7)?,
    })
}
