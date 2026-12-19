use std::path::Path;

use rusqlite::{params, types::ValueRef, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{
        AstGrepSource, EvidenceReportSetting, FeatureSettings, RoutingLearningSetting, Settings,
        SettingsUpdateReq, ThemePreference,
    },
};

use super::approval_audit::{self, AuditEntry};
use super::{encode_json, read_json, require_changed};
use crate::storage::{db::db_error, Storage};

const THEME: &str = "theme";
const SIDEBAR_COLLAPSED: &str = "sidebarCollapsed";
const DRAWER_WIDTH: &str = "drawerWidth";
const DEBUG_DIRECT_TARGET: &str = "debugDirectTarget";
const REVIEW: &str = "review";
const ROUTE_MODE: &str = "routeMode";
const ROUTE_PINS: &str = "routePins";
const WRITE_ISOLATION: &str = "writeIsolation";

const EVIDENCE_REPORT: &str = "evidence.report";
const ROUTING_LEARNING: &str = "routing.learning";
const AST_GREP: &str = "memory.astGrep";

pub const FEATURE_SETTING_KEYS: [&str; 3] = [EVIDENCE_REPORT, ROUTING_LEARNING, AST_GREP];

#[derive(Clone, Copy)]
enum FeatureKey {
    EvidenceReport,
    RoutingLearning,
    AstGrep,
}

impl FeatureKey {
    fn parse(key: &str) -> Option<Self> {
        match key {
            EVIDENCE_REPORT => Some(Self::EvidenceReport),
            ROUTING_LEARNING => Some(Self::RoutingLearning),
            AST_GREP => Some(Self::AstGrep),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::EvidenceReport => EVIDENCE_REPORT,
            Self::RoutingLearning => ROUTING_LEARNING,
            Self::AstGrep => AST_GREP,
        }
    }

    fn action(self) -> &'static str {
        match self {
            Self::EvidenceReport => "settings.evidence_report",
            Self::RoutingLearning => "settings.routing_learning",
            Self::AstGrep => "settings.ast_grep_source",
        }
    }

    fn default_value(self) -> FeatureValue {
        match self {
            Self::EvidenceReport => FeatureValue::EvidenceReport(Default::default()),
            Self::RoutingLearning => FeatureValue::RoutingLearning(Default::default()),
            Self::AstGrep => FeatureValue::AstGrep(Default::default()),
        }
    }
}

#[derive(PartialEq, Eq)]
enum FeatureValue {
    EvidenceReport(EvidenceReportSetting),
    RoutingLearning(RoutingLearningSetting),
    AstGrep(AstGrepSource),
}

impl FeatureValue {
    fn apply(self, settings: &mut FeatureSettings) {
        match self {
            Self::EvidenceReport(value) => settings.evidence_report = value,
            Self::RoutingLearning(value) => settings.routing_learning = value,
            Self::AstGrep(value) => settings.ast_grep = value,
        }
    }

    fn audit_detail(&self) -> Value {
        match self {
            Self::EvidenceReport(value) => json!({"enabled": value.enabled}),
            Self::RoutingLearning(value) => json!({"suggest": value.suggest, "auto": value.auto}),
            Self::AstGrep(AstGrepSource::Bundled) => json!({"source": "bundled"}),
            // Project only known-safe fields; both the path and version suffix are user input.
            Self::AstGrep(AstGrepSource::External { sha256, .. }) => {
                json!({"source": "external", "sha256": sha256})
            }
        }
    }
}

// Deserialize the strict shapes separately from field values so errors can name a
// trusted field path without leaking user input from a serde error.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EvidenceReportV1 {
    #[serde(rename = "v")]
    _v: u8,
    #[serde(default)]
    enabled: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RoutingLearningV1 {
    #[serde(rename = "v")]
    _v: u8,
    #[serde(default)]
    suggest: Value,
    #[serde(default)]
    auto: Value,
}

#[derive(Deserialize)]
#[serde(tag = "source", rename_all = "camelCase", deny_unknown_fields)]
enum AstGrepV1 {
    Bundled {
        #[serde(rename = "v")]
        _v: u8,
    },
    External {
        #[serde(rename = "v")]
        _v: u8,
        #[serde(default)]
        path: Value,
        #[serde(default)]
        sha256: Value,
        #[serde(default)]
        version: Value,
        #[serde(default, rename = "confirmedAt")]
        confirmed_at: Value,
    },
}

fn is_local_absolute(path: &str) -> bool {
    let separator = |ch| matches!(ch, b'/' | b'\\');
    let bytes = path.as_bytes();
    Path::new(path).is_absolute()
        && !bytes.contains(&0)
        && !matches!(bytes, [a, b, ..] if separator(*a) && separator(*b))
}

fn decode_feature(key: FeatureKey, value: &Value) -> Result<FeatureValue, &'static str> {
    if !value.is_object() {
        return Err("value");
    }
    if value.get("v").and_then(Value::as_u64) != Some(1) {
        return Err("value.v");
    }
    let unknown_field = |_| "value.*";
    match key {
        FeatureKey::EvidenceReport => {
            let shape = EvidenceReportV1::deserialize(value).map_err(unknown_field)?;
            let enabled = shape.enabled.as_bool().ok_or("value.enabled")?;
            Ok(FeatureValue::EvidenceReport(EvidenceReportSetting {
                enabled,
            }))
        }
        FeatureKey::RoutingLearning => {
            let shape = RoutingLearningV1::deserialize(value).map_err(unknown_field)?;
            let suggest = shape.suggest.as_bool().ok_or("value.suggest")?;
            let auto = shape
                .auto
                .as_bool()
                .filter(|auto| !auto || suggest)
                .ok_or("value.auto")?;
            Ok(FeatureValue::RoutingLearning(
                RoutingLearningSetting::from_switches(suggest, auto),
            ))
        }
        FeatureKey::AstGrep => {
            if !matches!(
                value.get("source").and_then(Value::as_str),
                Some("bundled" | "external")
            ) {
                return Err("value.source");
            }
            let source = match AstGrepV1::deserialize(value).map_err(unknown_field)? {
                AstGrepV1::Bundled { .. } => AstGrepSource::Bundled,
                AstGrepV1::External {
                    path,
                    sha256,
                    version,
                    confirmed_at,
                    ..
                } => {
                    let path = path
                        .as_str()
                        .filter(|path| is_local_absolute(path))
                        .ok_or("value.path")?;
                    let sha256 = sha256
                        .as_str()
                        .filter(|hash| {
                            hash.len() == 64
                                && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                        })
                        .ok_or("value.sha256")?;
                    let version = version
                        .as_str()
                        .filter(|version| semver::Version::parse(version).is_ok())
                        .ok_or("value.version")?;
                    let confirmed_at = confirmed_at
                        .as_u64()
                        .filter(|ms| *ms > 0)
                        .ok_or("value.confirmedAt")?;
                    AstGrepSource::External {
                        path: path.into(),
                        sha256: sha256.into(),
                        version: version.into(),
                        confirmed_at,
                    }
                }
            };
            Ok(FeatureValue::AstGrep(source))
        }
    }
}

fn decode_stored_feature(key: FeatureKey, raw: ValueRef<'_>) -> Option<FeatureValue> {
    let result = raw
        .as_str()
        .ok()
        .and_then(|json| serde_json::from_str::<Value>(json).ok())
        .ok_or("value")
        .and_then(|value| decode_feature(key, &value));
    match result {
        Ok(value) => Some(value),
        Err(field) => {
            tracing::warn!(
                key = key.name(),
                field,
                "Invalid stored feature setting; using default"
            );
            None
        }
    }
}

pub async fn feature_settings(db: &Storage) -> Result<FeatureSettings, AppError> {
    db.read(|conn| load_features(conn).map_err(db_error)).await
}

pub fn feature_settings_tx(tx: &Transaction<'_>) -> Result<FeatureSettings, AppError> {
    load_features(tx).map_err(db_error)
}

fn load_features(conn: &Connection) -> rusqlite::Result<FeatureSettings> {
    let mut settings = FeatureSettings::default();
    let mut stmt =
        conn.prepare("SELECT key, value_json FROM app_settings WHERE key IN (?1, ?2, ?3)")?;
    let mut rows = stmt.query(FEATURE_SETTING_KEYS)?;
    while let Some(row) = rows.next()? {
        if let Some(key) = FeatureKey::parse(&row.get::<_, String>(0)?) {
            if let Some(value) = decode_stored_feature(key, row.get_ref(1)?) {
                value.apply(&mut settings);
            }
        }
    }
    Ok(settings)
}

impl Storage {
    pub async fn settings_get(&self) -> Result<Settings, AppError> {
        self.read(|conn| load(conn).map_err(db_error)).await
    }

    pub async fn feature_setting_set(
        &self,
        key: &str,
        value: Value,
    ) -> Result<FeatureSettings, AppError> {
        let key = FeatureKey::parse(key).ok_or_else(|| {
            AppError::new(
                ErrorCode::InvalidArgument,
                "feature_setting_set: key is not a supported feature setting",
            )
        })?;
        let next = decode_feature(key, &value).map_err(|field| {
            AppError::new(
                ErrorCode::InvalidArgument,
                format!("{}: invalid {field}", key.name()),
            )
        })?;
        let encoded = encode_json(&value)?;
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            let stored = tx
                .query_row("SELECT value_json FROM app_settings WHERE key = ?1", [key.name()], |row| {
                    Ok(decode_stored_feature(key, row.get_ref(0)?))
                })
                .optional()
                .map_err(db_error)?
                .flatten();
            let previous = stored.unwrap_or_else(|| key.default_value());
            if previous == next {
                return feature_settings_tx(&tx);
            }

            let now = now_utc_ms();
            tx.execute(
                "INSERT INTO app_settings (key, value_json, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json,
                                               updated_at = excluded.updated_at",
                params![key.name(), encoded, now],
            )
            .map_err(db_error)?;
            approval_audit::append(&tx, &AuditEntry {
                action: key.action().into(),
                target_id: key.name().into(),
                tier: "t1".into(),
                actor_kind: "user".into(),
                actor_device_id: None,
                channel: "desktop".into(),
                webauthn_used: false,
                request_id: None,
                outcome: "succeeded".into(),
                detail: json!({"key": key.name(), "from": previous.audit_detail(), "to": next.audit_detail()}),
                occurred_at: now,
            })?;
            let settings = feature_settings_tx(&tx)?;
            tx.commit().map_err(db_error)?;
            Ok(settings)
        })
        .await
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

/// Budget defaults and the transaction API for applying them to runs. Keep
/// the legacy orchestration entry points private.
pub mod budget {
    pub use crate::orchestrator::budget::{
        load, store, upcast_v1, Admission, BudgetLimits, BudgetState, Crossings, Dimension, Layer,
        Spend,
    };
}

const AUTO_RESUME: &str = "project.auto_resume";
const BUDGET_DEFAULT: &str = "project.budget_default";

#[derive(serde::Deserialize, Serialize)]
struct AutoResume {
    v: u8,
    enabled: bool,
}

#[derive(serde::Deserialize, Serialize)]
struct ProjectBudget {
    v: u8,
    layer: budget::Layer,
    #[serde(flatten)]
    limits: budget::BudgetLimits,
}

fn project_key(name: &str, project_id: &str) -> Result<String, AppError> {
    if project_id.trim().is_empty() {
        return Err(AppError::new(
            crate::error::ErrorCode::InvalidArgument,
            "Missing project id",
        ));
    }
    Ok(format!("{name}:{project_id}"))
}

impl Storage {
    pub async fn project_auto_resume(&self, project_id: &str) -> Result<bool, AppError> {
        Ok(self
            .project_auto_resume_override(project_id)
            .await?
            .unwrap_or(false))
    }

    /// Preserve explicit false when a caller applies a workspace fallback.
    pub async fn project_auto_resume_override(
        &self,
        project_id: &str,
    ) -> Result<Option<bool>, AppError> {
        let value: Option<AutoResume> = self
            .read_project_setting(project_key(AUTO_RESUME, project_id)?)
            .await?;
        match value {
            Some(AutoResume { v: 1, enabled }) => Ok(Some(enabled)),
            Some(_) => Err(crate::storage::db::db_unavailable(
                "Invalid project auto-resume version",
            )),
            None => Ok(None),
        }
    }

    pub async fn set_project_auto_resume(
        &self,
        project_id: &str,
        enabled: bool,
    ) -> Result<(), AppError> {
        self.put_project_setting(
            project_key(AUTO_RESUME, project_id)?,
            encode_json(&AutoResume { v: 1, enabled })?,
        )
        .await
    }

    pub async fn project_budget_default(
        &self,
        project_id: &str,
    ) -> Result<Option<budget::BudgetLimits>, AppError> {
        let value: Option<ProjectBudget> = self
            .read_project_setting(project_key(BUDGET_DEFAULT, project_id)?)
            .await?;
        match value {
            Some(ProjectBudget {
                v: crate::orchestrator::budget::SCHEMA_VERSION,
                layer: budget::Layer::ProjectDefault,
                limits,
            }) => {
                limits.validate()?;
                Ok(Some(limits))
            }
            Some(_) => Err(crate::storage::db::db_unavailable(
                "Invalid project budget default",
            )),
            None => Ok(None),
        }
    }

    pub async fn set_project_budget_default(
        &self,
        project_id: &str,
        limits: budget::BudgetLimits,
    ) -> Result<(), AppError> {
        limits.validate()?;
        self.put_project_setting(
            project_key(BUDGET_DEFAULT, project_id)?,
            encode_json(&ProjectBudget {
                v: crate::orchestrator::budget::SCHEMA_VERSION,
                layer: budget::Layer::ProjectDefault,
                limits,
            })?,
        )
        .await
    }

    pub async fn clear_project_budget_default(&self, project_id: &str) -> Result<(), AppError> {
        let key = project_key(BUDGET_DEFAULT, project_id)?;
        self.write(move |conn| {
            conn.execute("DELETE FROM app_settings WHERE key=?1", [key])
                .map_err(db_error)?;
            Ok(())
        })
        .await
    }

    async fn read_project_setting<T: serde::de::DeserializeOwned + Send + 'static>(
        &self,
        key: String,
    ) -> Result<Option<T>, AppError> {
        use rusqlite::OptionalExtension;
        self.read(move |conn| {
            conn.query_row(
                "SELECT value_json FROM app_settings WHERE key=?1",
                [key],
                |row| read_json(row, 0),
            )
            .optional()
            .map_err(db_error)
        })
        .await
    }

    async fn put_project_setting(&self, key: String, value: String) -> Result<(), AppError> {
        self.write(move |conn| {
            conn.execute(
                "INSERT INTO app_settings(key,value_json,updated_at) VALUES(?1,?2,?3)
                 ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at",
                params![key, value, now_utc_ms()],
            ).map_err(db_error)?;
            Ok(())
        }).await
    }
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
        features: FeatureSettings::default(),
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
            key => {
                if let Some(key) = FeatureKey::parse(key) {
                    if let Some(value) = decode_stored_feature(key, row.get_ref(1)?) {
                        value.apply(&mut settings.features);
                    }
                }
            }
        }
    }
    Ok(settings)
}

fn trace_key(project_id: &str) -> Result<String, AppError> {
    if project_id.is_empty()
        || project_id.len() > 128
        || !project_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    {
        return Err(AppError::new(
            ErrorCode::InvalidArgument,
            "Invalid project ID",
        ));
    }
    Ok(format!("trace.record:{project_id}"))
}

impl Storage {
    pub async fn trace_record_enabled_get(&self, project_id: &str) -> Result<bool, AppError> {
        let key = trace_key(project_id)?;
        self.read(move |conn| {
            let setting = conn
                .query_row(
                    "SELECT value_json FROM app_settings WHERE key = ?1",
                    [key],
                    |row| read_json::<serde_json::Value>(row, 0),
                )
                .optional()
                .map_err(db_error)?;
            Ok(setting == Some(serde_json::json!({"v": 1, "enabled": true})))
        })
        .await
    }

    pub async fn trace_record_enabled_set(
        &self,
        project_id: &str,
        enabled: bool,
    ) -> Result<bool, AppError> {
        let key = trace_key(project_id)?;
        let id = project_id.to_owned();
        let value = encode_json(&serde_json::json!({"v": 1, "enabled": enabled}))?;
        self.write(move |conn| {
            let changed = conn
                .execute(
                    "INSERT INTO app_settings (key, value_json, updated_at)
                 SELECT ?1, ?2, ?3 FROM projects WHERE id = ?4
                 ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json,
                                                 updated_at = excluded.updated_at",
                    params![key, value, now_utc_ms(), id],
                )
                .map_err(db_error)?;
            require_changed(changed, "Project")?;
            Ok(enabled)
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::AppPaths;

    async fn changes(db: &Storage) -> Result<(u64, i64), AppError> {
        // total_changes is connection-local, so measure the real writer,
        // not an unrelated observer. data_version also sees external commits.
        db.write(|conn| {
            let version = conn
                .pragma_query_value(None, "data_version", |r| r.get(0))
                .map_err(db_error)?;
            Ok((conn.total_changes(), version))
        })
        .await
    }

    #[tokio::test]
    async fn only_explicit_project_toggle_writes() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let db = Storage::init(&AppPaths {
            data_dir: root.into(),
            db_path: root.join("db"),
            log_dir: root.join("log"),
            config_dir: root.join("config"),
            aliases_path: root.join("aliases.json"),
            temp_dir: root.join("temp"),
            sandbox_work_dir: root.join("work"),
        })?;
        let project = db.create_project("trace".into(), "a".into()).await?.id;
        let other = db.create_project("other".into(), "b".into()).await?.id;
        let original = changes(&db).await?;
        for bad in ["", " ", "a:b", "../a", "a\0b"] {
            assert_eq!(
                db.trace_record_enabled_set(bad, true)
                    .await
                    .err()
                    .map(|e| e.code),
                Some(ErrorCode::InvalidArgument)
            );
            assert!(db.trace_record_enabled_get(bad).await.is_err());
        }
        assert_eq!(
            db.trace_record_enabled_set("missing", true)
                .await
                .err()
                .map(|e| e.code),
            Some(ErrorCode::NotFound)
        );
        assert!(!db.trace_record_enabled_get(&project).await?);
        assert_eq!(changes(&db).await?, original);
        for enabled in [true, false] {
            let previous = changes(&db).await?;
            assert_eq!(
                db.trace_record_enabled_set(&project, enabled).await?,
                enabled
            );
            let written = changes(&db).await?;
            assert_eq!(written.0, previous.0 + 1);
            assert_eq!(db.trace_record_enabled_get(&project).await?, enabled);
            assert!(!db.trace_record_enabled_get(&other).await?);
            let key = format!("trace.record:{project}");
            let saved = db
                .read(move |conn| {
                    conn.query_row(
                        "SELECT value_json FROM app_settings WHERE key=?1",
                        [key],
                        |row| read_json::<serde_json::Value>(row, 0),
                    )
                    .map_err(db_error)
                })
                .await?;
            assert_eq!(saved, serde_json::json!({"v":1,"enabled":enabled}));
            assert_eq!(changes(&db).await?, written);
        }
        Ok(())
    }
}
