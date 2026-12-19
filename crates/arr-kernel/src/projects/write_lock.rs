use std::{
    collections::{hash_map::Entry, HashMap},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use serde_json::json;

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{ExecutionMode, ProjectWriteLockStatus, WriteIsolationMode},
};

#[derive(Clone, Default)]
pub struct ProjectWriteLock(Arc<Mutex<HashMap<String, String>>>);

pub(crate) struct WriteLease {
    locks: ProjectWriteLock,
    project_id: String,
}

impl ProjectWriteLock {
    fn map(&self) -> MutexGuard<'_, HashMap<String, String>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn status(&self, project_id: String) -> ProjectWriteLockStatus {
        let active_run_id = self.map().get(&project_id).cloned();
        ProjectWriteLockStatus {
            project_id,
            active_run_id,
        }
    }

    pub(crate) fn acquire_run(
        &self,
        project_id: &str,
        run_id: &str,
        execution: ExecutionMode,
        isolation: WriteIsolationMode,
    ) -> Result<Option<WriteLease>, AppError> {
        if execution == ExecutionMode::Sandbox && isolation == WriteIsolationMode::WriteLock {
            self.acquire(project_id, run_id).map(Some)
        } else {
            Ok(None)
        }
    }

    pub(crate) fn acquire(&self, project_id: &str, run_id: &str) -> Result<WriteLease, AppError> {
        match self.map().entry(project_id.to_owned()) {
            Entry::Occupied(entry) => {
                let mut error = AppError::new(
                    ErrorCode::ProjectWriteLocked,
                    "此项目已有写入会话正在运行。请结束或取消该会话，或新建 git_worktree 隔离会话。",
                );
                error.detail = Some(json!({"projectId": project_id, "activeRunId": entry.get()}));
                Err(error)
            }
            Entry::Vacant(entry) => {
                entry.insert(run_id.to_owned());
                Ok(WriteLease {
                    locks: self.clone(),
                    project_id: project_id.to_owned(),
                })
            }
        }
    }
}

impl Drop for WriteLease {
    fn drop(&mut self) {
        self.locks.map().remove(&self.project_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contention_only_affects_single_writer_on_the_same_project() -> Result<(), AppError> {
        use ExecutionMode::{PlanOnly, Sandbox};
        use WriteIsolationMode::{GitWorktree, WriteLock};

        let locks = ProjectWriteLock::default();
        let owner = locks.acquire_run("p", "one", Sandbox, WriteLock)?;
        assert_eq!(
            locks
                .acquire_run("p", "two", Sandbox, WriteLock)
                .err()
                .map(|e| e.code),
            Some(ErrorCode::ProjectWriteLocked)
        );
        let other = locks.acquire_run("q", "two", Sandbox, WriteLock)?;
        assert!(other.is_some());
        assert!(locks
            .acquire_run("p", "plan", PlanOnly, WriteLock)?
            .is_none());
        assert!(locks
            .acquire_run("p", "git", Sandbox, GitWorktree)?
            .is_none());
        drop(owner);
        assert!(locks
            .acquire_run("p", "next", Sandbox, WriteLock)?
            .is_some());
        assert_eq!(
            locks.status("q".into()).active_run_id.as_deref(),
            Some("two")
        );
        Ok(())
    }
}
