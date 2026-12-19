use crate::error::{AppError, ErrorCode};
pub use arr_kernel::paths::*;
use std::{env, path::PathBuf};
use tauri::{AppHandle, Manager};

pub fn resolve(app: &AppHandle) -> Result<AppPaths, AppError> {
    let resolver = app.path();
    let data_dir = resolver
        .app_data_dir()
        .map_err(|_| path_error("Could not resolve the application data directory"))?;
    let config_dir = resolver
        .app_config_dir()
        .map_err(|_| path_error("Could not resolve the application config directory"))?;
    let log_dir = resolver
        .app_log_dir()
        .map_err(|_| path_error("Could not resolve the application log directory"))?;
    let db_path = data_dir.join("arrangement.db");
    let aliases_path = aliases_override().unwrap_or_else(|| config_dir.join("model-aliases.json"));
    let temp_dir = env::temp_dir().join("arrangement-studio");
    let sandbox_work_dir = data_dir.join("sandbox-work");
    Ok(AppPaths {
        data_dir,
        db_path,
        log_dir,
        config_dir,
        aliases_path,
        temp_dir,
        sandbox_work_dir,
    })
}

pub(crate) fn aliases_override() -> Option<PathBuf> {
    env::var_os("ARRANGEMENT_ALIASES_PATH")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
}

fn path_error(message: &'static str) -> AppError {
    AppError::new(ErrorCode::ConfigInvalid, message)
}
