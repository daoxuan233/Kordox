mod artifacts;
mod files;
pub mod path_guard;
mod registry;
mod sessions;
pub mod write_lock;

use tokio::{sync::Mutex, task::spawn_blocking};

use crate::{
    error::{AppError, ErrorCode},
    paths::AppPaths,
};

#[derive(Default)]
pub struct ProjectService {
    registry: Mutex<()>,
}

impl ProjectService {
    pub fn init(_paths: &AppPaths) -> Self {
        Self::default()
    }
}

async fn filesystem<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    spawn_blocking(work)
        .await
        .map_err(|_| AppError::new(ErrorCode::InvalidArgument, "Project file operation failed"))?
}
