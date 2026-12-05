use rusqlite::{params, OptionalExtension, Row};
use serde_json::Value;

use crate::{
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::ProgramKind,
    storage::{db::db_error, Storage},
};

use super::{encode_json, encode_tag, read_optional_json, read_optional_tag};

const COLUMNS: &str = "id, executable, resolved_path, program_kind, version,
                      ok, live, error_code, detail_json, probed_at";

#[derive(Clone)]
pub struct CliProbe {
    pub executable: String,
    pub resolved_path: Option<String>,
    pub program_kind: Option<ProgramKind>,
    pub version: Option<String>,
    pub ok: bool,
    pub live: bool,
    pub error_code: Option<ErrorCode>,
    /// For mac-bridge this holds the redacted doctor and node summaries.
    pub detail: Option<Value>,
    pub probed_at: i64,
}

#[derive(Clone)]
pub struct CliProbeRecord {
    pub id: String,
    pub probe: CliProbe,
}

impl Storage {
    pub async fn record_cli_probe(&self, probe: CliProbe) -> Result<CliProbeRecord, AppError> {
        self.write(move |conn| insert(conn, probe)).await
    }

    pub(crate) async fn record_custom_driver_probe(
        &self,
        driver: crate::drivers::CustomDriver,
        probe: CliProbe,
    ) -> Result<(), AppError> {
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            let valid: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM custom_drivers WHERE id = ?1
                    AND updated_at = ?2 AND spec_json = ?3 AND enabled = 1)",
                    params![
                        driver.spec.id,
                        driver.updated_at,
                        encode_json(&driver.spec)?
                    ],
                    |row| row.get(0),
                )
                .map_err(db_error)?;
            if !valid {
                return Err(AppError::new(
                    ErrorCode::ExecutableDisabled,
                    "Driver changed during the probe",
                ));
            }
            insert(&tx, probe)?;
            tx.commit().map_err(db_error)
        })
        .await
    }

    pub async fn latest_cli_probe(
        &self,
        executable: &str,
        live: Option<bool>,
    ) -> Result<Option<CliProbeRecord>, AppError> {
        let executable = executable.to_owned();
        self.read(move |conn| {
            conn.query_row(
                &format!("SELECT {COLUMNS} FROM cli_probes WHERE executable = ?1 AND (?2 IS NULL OR live = ?2)
                          ORDER BY probed_at DESC, id DESC LIMIT 1"),
                params![executable, live], decode,
            ).optional().map_err(db_error)
        })
        .await
    }
}

fn insert(conn: &rusqlite::Connection, probe: CliProbe) -> Result<CliProbeRecord, AppError> {
    let id = new_id();
    let program_kind = probe.program_kind.map(encode_tag).transpose()?;
    let error_code = probe.error_code.map(encode_tag).transpose()?;
    let detail = probe.detail.as_ref().map(encode_json).transpose()?;
    conn.execute(
        &format!(
            "INSERT INTO cli_probes ({COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)"
        ),
        params![
            id,
            probe.executable,
            probe.resolved_path,
            program_kind,
            probe.version,
            probe.ok,
            probe.live,
            error_code,
            detail,
            probe.probed_at
        ],
    )
    .map_err(db_error)?;
    Ok(CliProbeRecord { id, probe })
}

fn decode(row: &Row<'_>) -> rusqlite::Result<CliProbeRecord> {
    Ok(CliProbeRecord {
        id: row.get(0)?,
        probe: CliProbe {
            executable: row.get(1)?,
            resolved_path: row.get(2)?,
            program_kind: read_optional_tag(row, 3)?,
            version: row.get(4)?,
            ok: row.get(5)?,
            live: row.get(6)?,
            error_code: read_optional_tag(row, 7)?,
            detail: read_optional_json(row, 8)?,
            probed_at: row.get(9)?,
        },
    })
}
