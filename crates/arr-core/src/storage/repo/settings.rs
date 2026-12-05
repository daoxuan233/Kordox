use rusqlite::{params, Connection};
use serde::Serialize;

use crate::{
    clock::now_utc_ms,
    error::AppError,
    ipc::dto::{Settings, SettingsUpdateReq, ThemePreference},
};

use super::{encode_json, read_json};
use crate::storage::{db::db_error, Storage};

const THEME: &str = "theme";
const SIDEBAR_COLLAPSED: &str = "sidebarCollapsed";
const DRAWER_WIDTH: &str = "drawerWidth";
const DEBUG_DIRECT_TARGET: &str = "debugDirectTarget";
const REVIEW: &str = "review";
const ROUTE_MODE: &str = "routeMode";
const ROUTE_PINS: &str = "routePins";
const WRITE_ISOLATION: &str = "writeIsolation";

impl Storage {
    pub async fn settings_get(&self) -> Result<Settings, AppError> {
        self.read(|conn| load(conn).map_err(db_error)).await
    }

    pub async fn settings_update(&self, patch: SettingsUpdateReq) -> Result<Settings, AppError> {
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            let now = now_utc_ms();
            {
                let mut stmt = tx
                    .prepare(
                        "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)
                         ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json,
                                                       updated_at = excluded.updated_at",
                    )
                    .map_err(db_error)?;
                let mut put = |key: &str, value: String| {
                    stmt.execute(params![key, value, now]).map_err(db_error)?;
                    Ok(())
                };
                write_patch(&mut put, THEME, patch.theme)?;
                write_patch(&mut put, SIDEBAR_COLLAPSED, patch.sidebar_collapsed)?;
                write_patch(&mut put, DRAWER_WIDTH, patch.drawer_width)?;
                write_patch(&mut put, DEBUG_DIRECT_TARGET, patch.debug_direct_target)?;
                write_patch(&mut put, REVIEW, patch.review)?;
                write_patch(&mut put, ROUTE_MODE, patch.route_mode)?;
                write_patch(&mut put, ROUTE_PINS, patch.route_pins)?;
                write_patch(&mut put, WRITE_ISOLATION, patch.write_isolation)?;
            }
            let settings = load(&tx).map_err(db_error)?;
            tx.commit().map_err(db_error)?;
            Ok(settings)
        })
        .await
    }
}

fn write_patch(
    put: &mut impl FnMut(&str, String) -> Result<(), AppError>,
    key: &str,
    value: Option<impl Serialize>,
) -> Result<(), AppError> {
    if let Some(value) = value {
        put(key, encode_json(&value)?)?;
    }
    Ok(())
}

fn load(conn: &Connection) -> rusqlite::Result<Settings> {
    let mut settings = Settings {
        theme: ThemePreference::System,
        sidebar_collapsed: false,
        drawer_width: 360,
        debug_direct_target: false,
        review: Default::default(),
        route_mode: Default::default(),
        route_pins: Default::default(),
        write_isolation: Default::default(),
    };
    let mut stmt = conn.prepare("SELECT key, value_json FROM app_settings")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        match row.get::<_, String>(0)?.as_str() {
            THEME => settings.theme = read_json(row, 1)?,
            SIDEBAR_COLLAPSED => settings.sidebar_collapsed = read_json(row, 1)?,
            DRAWER_WIDTH => settings.drawer_width = read_json(row, 1)?,
            DEBUG_DIRECT_TARGET => settings.debug_direct_target = read_json(row, 1)?,
            REVIEW => settings.review = read_json(row, 1)?,
            ROUTE_MODE => settings.route_mode = read_json(row, 1)?,
            ROUTE_PINS => settings.route_pins = read_json(row, 1)?,
            WRITE_ISOLATION => settings.write_isolation = read_json(row, 1)?,
            _ => {}
        }
    }
    Ok(settings)
}
