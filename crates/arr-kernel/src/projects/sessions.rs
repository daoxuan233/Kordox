use std::collections::HashSet;

use crate::{
    error::AppError,
    ipc::dto::{SessionCreateReq, SessionListReq, SessionSummary, SessionUpdateReq},
    storage::Storage,
};

use super::{
    registry::{active_project, trim_nonempty},
    ProjectService,
};

impl ProjectService {
    pub async fn list_sessions(
        &self,
        storage: &Storage,
        req: SessionListReq,
    ) -> Result<Vec<SessionSummary>, AppError> {
        let _guard = self.registry.lock().await;
        let active: HashSet<_> = self
            .list(storage)
            .await?
            .into_iter()
            .map(|project| project.id)
            .collect();
        Ok(storage
            .list_sessions(
                req.project_id.as_deref(),
                req.include_archived.unwrap_or(false),
            )
            .await?
            .into_iter()
            .map(|record| record.summary)
            .filter(|session| active.contains(&session.project_id))
            .collect())
    }

    pub async fn create_session(
        &self,
        storage: &Storage,
        req: SessionCreateReq,
    ) -> Result<SessionSummary, AppError> {
        let _guard = self.registry.lock().await;
        active_project(storage, &req.project_id).await?;
        let title = req
            .title
            .as_deref()
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .unwrap_or("\u{65b0}\u{4f1a}\u{8bdd}");
        storage
            .create_session(&req.project_id, title.to_owned())
            .await
    }

    pub async fn update_session(
        &self,
        storage: &Storage,
        mut req: SessionUpdateReq,
    ) -> Result<SessionSummary, AppError> {
        if let Some(title) = &mut req.title {
            trim_nonempty(title, "Session title must not be empty")?;
        }
        storage.update_session(req).await
    }
}
