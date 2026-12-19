use rusqlite::{params, OptionalExtension, Row};

use crate::{
    clock::now_utc_ms,
    drivers::{CustomDriver, DriverSpec},
    error::AppError,
    storage::{db::db_error, Storage},
};

use super::{encode_json, read_json, require_changed};

const SELECT: &str = "SELECT spec_json, enabled, created_at, updated_at FROM custom_drivers";

impl Storage {
    pub async fn list_custom_drivers(&self) -> Result<Vec<CustomDriver>, AppError> {
        self.read(|conn| {
            let mut stmt = conn
                .prepare(&format!("{SELECT} ORDER BY display_name, id"))
                .map_err(db_error)?;
            let rows = stmt.query_map([], decode).map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }

    pub async fn get_custom_driver(&self, id: &str) -> Result<Option<CustomDriver>, AppError> {
        let id = id.to_owned();
        self.read(move |conn| {
            conn.query_row(&format!("{SELECT} WHERE id = ?1"), [id], decode)
                .optional()
                .map_err(db_error)
        })
        .await
    }

    pub async fn upsert_custom_driver(
        &self,
        spec: DriverSpec,
        enabled: impl Into<Option<bool>>,
    ) -> Result<CustomDriver, AppError> {
        spec.validate()?;
        let enabled = enabled.into();
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            let encoded = encode_json(&spec)?;
            let existing = tx.query_row(&format!("{SELECT} WHERE id = ?1"), [&spec.id], decode)
                .optional().map_err(db_error)?;
            if let Some(existing) = existing {
                if existing.spec == spec && enabled.is_none_or(|enabled| enabled == existing.enabled) {
                    return Ok(existing);
                }
            }
            // A probe belongs to the exact declaration that produced it.
            let row = tx.query_row(
                "INSERT INTO custom_drivers (id, display_name, spec_json, enabled, created_at, updated_at)
                 VALUES (?1, ?2, ?3, coalesce(?4, 1), ?5, ?5) ON CONFLICT(id) DO UPDATE SET
                 display_name = excluded.display_name, spec_json = excluded.spec_json,
                 enabled = coalesce(?4, custom_drivers.enabled),
                 updated_at = max(custom_drivers.updated_at + 1, excluded.updated_at)
                 RETURNING spec_json, enabled, created_at, updated_at",
                params![spec.id, spec.display_name, encoded, enabled, now_utc_ms()],
                decode,
            ).map_err(db_error)?;
            clear_probes(&tx, &spec.id)?;
            tx.commit().map_err(db_error)?;
            Ok(row)
        }).await
    }

    pub async fn delete_custom_driver(&self, id: &str) -> Result<(), AppError> {
        let id = id.to_owned();
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            require_changed(
                tx.execute("DELETE FROM custom_drivers WHERE id = ?1", [&id])
                    .map_err(db_error)?,
                "Custom driver",
            )?;
            clear_probes(&tx, &id)?;
            tx.commit().map_err(db_error)
        })
        .await
    }
}

fn clear_probes(conn: &rusqlite::Connection, id: &str) -> Result<(), AppError> {
    conn.execute("DELETE FROM cli_probes WHERE executable = ?1", [id])
        .map_err(db_error)?;
    conn.execute(
        "DELETE FROM exe_caps WHERE executable_id = ?1 AND device_id = 'local'",
        [id],
    )
    .map_err(db_error)?;
    Ok(())
}

pub(crate) fn matches_enabled(
    conn: &rusqlite::Connection,
    id: &str,
    spec: &DriverSpec,
) -> Result<bool, AppError> {
    let stored = conn
        .query_row(
            "SELECT spec_json FROM custom_drivers WHERE id=?1 AND enabled",
            [id],
            |row| read_json::<DriverSpec>(row, 0),
        )
        .optional()
        .map_err(db_error)?;
    Ok(stored.as_ref() == Some(spec))
}

fn decode(row: &Row<'_>) -> rusqlite::Result<CustomDriver> {
    Ok(CustomDriver {
        spec: read_json(row, 0)?,
        enabled: row.get(1)?,
        created_at: row.get(2)?,
        updated_at: row.get(3)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clearing_probe_evidence_keeps_unrelated_drivers() -> Result<(), Box<dyn std::error::Error>> {
        let conn = rusqlite::Connection::open_in_memory()?;
        conn.execute_batch(
            "CREATE TABLE cli_probes (executable TEXT);
            CREATE TABLE exe_caps (executable_id TEXT, device_id TEXT);
            INSERT INTO exe_caps VALUES ('custom-a','local'), ('custom-a','remote'), ('codex','local');
            INSERT INTO cli_probes VALUES ('custom-a'), ('custom-a'), ('codex');",
        )?;
        clear_probes(&conn, "custom-a")?;
        let remaining: String =
            conn.query_row("SELECT executable FROM cli_probes", [], |row| row.get(0))?;
        assert_eq!(remaining, "codex");
        let remaining: i64 = conn.query_row("SELECT count(*) FROM exe_caps", [], |r| r.get(0))?;
        assert_eq!(remaining, 2);
        Ok(())
    }
}
