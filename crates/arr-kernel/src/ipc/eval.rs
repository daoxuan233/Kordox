//! Read-only local reports. The eval CLI writes its comparison to stdout;
//! it does not own a report store and is not a dependency of the core.
use super::dto::{EvalMetrics, EvalReportReadReq, EvalReportView};
use crate::{
    error::{AppError, ErrorCode},
    paths::is_link_or_reparse,
};
use serde::Deserialize;
use std::{
    fs,
    io::{self, Read},
    path::Path,
};

const LIMIT: u64 = 2 * 1024 * 1024;

fn invalid() -> AppError {
    AppError::new(ErrorCode::InvalidArgument, "Invalid local eval report")
}

fn io_error(err: io::Error) -> AppError {
    if err.kind() == io::ErrorKind::NotFound {
        AppError::new(ErrorCode::NotFound, "Eval report not found")
    } else {
        invalid()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Comparison {
    comparison_set_version: Option<String>,
    a: EvalMetrics,
    b: EvalMetrics,
}

fn check_metrics(m: &EvalMetrics) -> Result<(), AppError> {
    // Tauri sends numbers to a JS client. Never round an eval u128 silently.
    if [
        m.input_tokens,
        m.output_tokens,
        m.total_tokens,
        m.cost_micros,
        m.elapsed_ms.unwrap_or_default(),
    ]
    .into_iter()
    .any(|n| n > 9_007_199_254_740_991)
        || m.input_tokens.checked_add(m.output_tokens) != Some(m.total_tokens)
        || m.passed_runs > m.completed_runs
        || m.pass_rate.is_some_and(|rate| !(0.0..=1.0).contains(&rate))
        || m.pass_rate.is_some() != (m.completed_runs != 0)
    {
        return Err(invalid());
    }
    Ok(())
}

/// Read <data_dir>/eval-reports/<report_id>.json, never an arbitrary path.
pub fn eval_report_read(
    data_dir: &Path,
    req: EvalReportReadReq,
) -> Result<EvalReportView, AppError> {
    let report_id = req.report_id.unwrap_or_else(|| "latest".into());
    if report_id.is_empty()
        || report_id.len() > 96
        || !report_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err(invalid());
    }
    let root = dunce::canonicalize(data_dir).map_err(io_error)?;
    let dir = root.join("eval-reports");
    let meta = fs::symlink_metadata(&dir).map_err(io_error)?;
    if !meta.is_dir()
        || is_link_or_reparse(&meta)
        || dunce::canonicalize(&dir).map_err(io_error)? != dir
    {
        return Err(invalid());
    }
    let path = dir.join(format!("{report_id}.json"));
    let meta = fs::symlink_metadata(&path).map_err(io_error)?;
    if !meta.is_file()
        || is_link_or_reparse(&meta)
        || meta.len() > LIMIT
        || dunce::canonicalize(&path).map_err(io_error)? != path
    {
        return Err(invalid());
    }
    let file = fs::File::open(&path).map_err(io_error)?;
    let opened = file.metadata().map_err(io_error)?;
    if !opened.is_file()
        || opened.len() > LIMIT
        || dunce::canonicalize(&path).map_err(io_error)? != path
    {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    file.take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(io_error)?;
    if bytes.len() as u64 > LIMIT {
        return Err(invalid());
    }
    let (a, b, comparison_set_version) = match serde_json::from_slice::<Comparison>(&bytes) {
        Ok(pair) => (pair.a, Some(pair.b), pair.comparison_set_version),
        Err(_) => (
            serde_json::from_slice(&bytes).map_err(|_| invalid())?,
            None,
            None,
        ),
    };
    check_metrics(&a)?;
    if let Some(other) = &b {
        check_metrics(other)?;
    }
    Ok(EvalReportView {
        report_id,
        a,
        b,
        comparison_set_version,
    })
}
