use std::{fs, path::Path};

use tracing_appender::{
    non_blocking::WorkerGuard,
    rolling::{RollingFileAppender, Rotation},
};
use tracing_subscriber::{prelude::*, EnvFilter};

use crate::error::{AppError, ErrorCode};

pub fn init(log_dir: &Path) -> Result<WorkerGuard, AppError> {
    fs::create_dir_all(log_dir).map_err(|_| {
        AppError::new(
            ErrorCode::ConfigInvalid,
            "Could not create the application log directory",
        )
    })?;
    let appender = RollingFileAppender::builder()
        .rotation(Rotation::DAILY)
        .filename_prefix("arrangement-studio")
        .filename_suffix("log")
        .max_log_files(7)
        .build(log_dir)
        .map_err(|_| {
            AppError::new(
                ErrorCode::ConfigInvalid,
                "Could not open the application log",
            )
        })?;
    let (writer, guard) = tracing_appender::non_blocking(appender);
    tracing_subscriber::registry()
        .with(EnvFilter::new(
            "arrangement_studio=info,arr_kernel::runner::local_cli=info",
        ))
        .with(
            tracing_subscriber::fmt::layer()
                .with_ansi(false)
                .with_writer(writer),
        )
        .try_init()
        .map_err(|_| AppError::new(ErrorCode::ConfigInvalid, "Could not initialize tracing"))?;
    Ok(guard)
}
