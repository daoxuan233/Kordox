#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

use std::sync::{Arc, Mutex};

use arr_kernel::{
    error::ErrorCode,
    ipc::dto::{AstGrepSource, FeatureSettings, RoutingLearningMode},
    paths::AppPaths,
    storage::{
        repo::settings::{feature_settings, feature_settings_tx},
        Storage,
    },
};
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use tempfile::TempDir;
use tracing::{
    field::{Field, Visit},
    span::{Attributes, Id, Record},
    Event, Level, Metadata, Subscriber,
};

type TestResult = Result<(), Box<dyn std::error::Error>>;

const EVIDENCE: &str = "evidence.report";
const ROUTING: &str = "routing.learning";
const AST: &str = "memory.astGrep";
const HASH: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const PRIVATE: &str = "PRIVATE_SENTINEL";

struct Lab {
    db: Storage,
    conn: Connection,
    _dir: TempDir,
}

impl Lab {
    fn new() -> Result<Self, Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let paths = AppPaths {
            data_dir: root.into(),
            db_path: root.join("db"),
            log_dir: root.join("logs"),
            config_dir: root.join("config"),
            aliases_path: root.join("aliases.json"),
            temp_dir: root.join("tmp"),
            sandbox_work_dir: root.join("work"),
        };
        let db = Storage::init(&paths)?;
        let conn = Connection::open(paths.db_path)?;
        Ok(Self {
            db,
            conn,
            _dir: dir,
        })
    }

    fn counts(&self) -> rusqlite::Result<(i64, i64)> {
        self.conn.query_row(
            "SELECT (SELECT count(*) FROM app_settings), (SELECT count(*) FROM approval_audit)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
    }

    fn put_raw(&self, key: &str, raw: &str) -> rusqlite::Result<usize> {
        self.conn.execute(
            "INSERT OR REPLACE INTO app_settings (key, value_json, updated_at) VALUES (?1, ?2, 17)",
            params![key, raw],
        )
    }

    fn raw(&self, key: &str) -> rusqlite::Result<(String, i64)> {
        self.conn.query_row(
            "SELECT value_json, updated_at FROM app_settings WHERE key = ?1",
            [key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
    }
}

fn external() -> Value {
    let path = if cfg!(windows) {
        r"C:\PRIVATE_SENTINEL\ast-grep.exe"
    } else {
        "/PRIVATE_SENTINEL/ast-grep"
    };
    json!({
        "v": 1, "source": "external", "path": path,
        "sha256": HASH, "version": "1.2.3-rc.1+PRIVATE-SENTINEL", "confirmedAt": 1_700_000_000_000_u64
    })
}

#[tokio::test]
async fn writes_and_reads_the_three_keys_with_redacted_chain_entries() -> TestResult {
    let mut lab = Lab::new()?;
    let initial = lab.counts()?;
    assert_eq!(feature_settings(&lab.db).await?, FeatureSettings::default());
    let evidence = json!({"v": 1, "enabled": false});
    let routing = json!({"v": 1, "suggest": true, "auto": true});
    let ast = external();
    let view = lab
        .db
        .feature_setting_set(EVIDENCE, evidence.clone())
        .await?;
    assert!(!view.evidence_report.enabled);
    let view = lab.db.feature_setting_set(ROUTING, routing.clone()).await?;
    assert_eq!(view.routing_learning.mode, RoutingLearningMode::Auto);
    let view = lab.db.feature_setting_set(AST, ast.clone()).await?;
    assert_eq!(
        serde_json::to_value(&view.ast_grep)?,
        json!({
            "source": "external", "path": ast["path"], "sha256": HASH,
            "version": ast["version"], "confirmedAt": ast["confirmedAt"],
        })
    );
    assert_eq!(lab.db.settings_get().await?.features, view);
    assert_eq!(feature_settings(&lab.db).await?, view);
    {
        let tx = lab.conn.transaction()?;
        tx.execute(
            r#"UPDATE app_settings SET value_json = '{"v":1,"enabled":true}' WHERE key = ?1"#,
            [EVIDENCE],
        )?;
        assert!(feature_settings_tx(&tx)?.evidence_report.enabled);
        tx.rollback()?;
    }
    assert_eq!(lab.counts()?, (initial.0 + 3, initial.1 + 3));
    for (key, value) in [(EVIDENCE, evidence), (ROUTING, routing), (AST, ast)] {
        assert_eq!(serde_json::from_str::<Value>(&lab.raw(key)?.0)?, value);
    }
    let mut stmt = lab.conn.prepare(
        "SELECT action, tier, channel, detail_json FROM approval_audit WHERE target_id IN (?1, ?2, ?3)
         ORDER BY seq",
    )?;
    let mut rows = stmt.query([EVIDENCE, ROUTING, AST])?;
    for (action, detail) in [
        (
            "settings.evidence_report",
            json!({
                "key": EVIDENCE, "from": {"enabled": true}, "to": {"enabled": false}
            }),
        ),
        (
            "settings.routing_learning",
            json!({
                "key": ROUTING, "from": {"suggest": true, "auto": false}, "to": {"suggest": true, "auto": true}
            }),
        ),
        (
            "settings.ast_grep_source",
            json!({
                "key": AST, "from": {"source": "bundled"}, "to": {"source": "external", "sha256": HASH}
            }),
        ),
    ] {
        let row = rows.next()?.ok_or("missing audit row")?;
        assert_eq!(row.get::<_, String>(0)?, action);
        assert_eq!(row.get::<_, String>(1)?, "t1");
        assert_eq!(row.get::<_, String>(2)?, "desktop");
        assert_eq!(
            serde_json::from_str::<Value>(&row.get::<_, String>(3)?)?,
            detail
        );
    }
    assert!(rows.next()?.is_none());
    assert_eq!(
        lab.db.verify_approval_audit_chain().await?.first_broken_seq,
        None
    );
    Ok(())
}

#[tokio::test]
async fn invalid_requests_never_modify_either_table() -> TestResult {
    let lab = Lab::new()?;
    lab.put_raw(EVIDENCE, r#"{"v":1,"enabled":false}"#)?;
    let before = lab.counts()?;
    let stored = lab.raw(EVIDENCE)?;
    let mut cases = vec![
        (PRIVATE, json!({}), "key"),
        (EVIDENCE, json!([]), "value"),
        (EVIDENCE, json!({"v": 2, "enabled": true}), "value.v"),
        (EVIDENCE, json!({"v": "1", "enabled": true}), "value.v"),
        (EVIDENCE, json!({"enabled": true}), "value.v"),
        (
            EVIDENCE,
            json!({"v": 1, "enabled": PRIVATE}),
            "value.enabled",
        ),
        (EVIDENCE, json!({"v": 1}), "value.enabled"),
        (
            EVIDENCE,
            json!({"v": 1, "enabled": true, (PRIVATE): true}),
            "value.*",
        ),
        (
            ROUTING,
            json!({"v": 2, "suggest": true, "auto": false}),
            "value.v",
        ),
        (
            ROUTING,
            json!({"v": 1, "suggest": false, "auto": true}),
            "value.auto",
        ),
        (
            ROUTING,
            json!({"v": 1, "suggest": 1, "auto": false}),
            "value.suggest",
        ),
        (
            ROUTING,
            json!({"v": 1, "suggest": true, "auto": null}),
            "value.auto",
        ),
        (
            ROUTING,
            json!({"v": 1, "suggest": true, "auto": true, "mode": "auto"}),
            "value.*",
        ),
        (AST, json!({"v": 2, "source": "bundled"}), "value.v"),
        (AST, json!({"v": 1, "source": PRIVATE}), "value.source"),
        (
            AST,
            json!({"v": 1, "source": "bundled", "path": PRIVATE}),
            "value.*",
        ),
    ];
    for (field, bad, location) in [
        ("path", json!("bin/ast-grep"), "value.path"),
        ("path", json!(r"C:ast-grep.exe"), "value.path"),
        ("path", json!(r"\\server\share\ast-grep.exe"), "value.path"),
        ("path", json!("//server/share/ast-grep"), "value.path"),
        ("path", json!(r"\\?\C:\ast-grep.exe"), "value.path"),
        ("path", json!(r"\\.\C:\ast-grep.exe"), "value.path"),
        ("path", json!(42), "value.path"),
        ("sha256", json!("a".repeat(63)), "value.sha256"),
        ("sha256", json!("A".repeat(64)), "value.sha256"),
        ("sha256", json!("g".repeat(64)), "value.sha256"),
        ("version", json!("1.2"), "value.version"),
        ("version", json!("1.2.3-01"), "value.version"),
        ("confirmedAt", json!(0), "value.confirmedAt"),
        ("confirmedAt", json!(-1), "value.confirmedAt"),
        ("confirmedAt", json!(1.5), "value.confirmedAt"),
        ("confirmedAt", json!("123"), "value.confirmedAt"),
        ("unknown", json!(PRIVATE), "value.*"),
    ] {
        let mut value = external();
        value[field] = bad;
        cases.push((AST, value, location));
    }
    for (key, value, path) in cases {
        let error = lab
            .db
            .feature_setting_set(key, value)
            .await
            .err()
            .ok_or("expected rejection")?;
        assert_eq!(error.code, ErrorCode::InvalidArgument);
        assert!(error.message.contains(path), "{}", error.message);
        if key != PRIVATE {
            assert!(error.message.contains(key), "{}", error.message);
        }
        assert!(!error.message.contains(PRIVATE));
        assert_eq!(lab.counts()?, before);
        assert_eq!(lab.raw(EVIDENCE)?, stored);
    }
    Ok(())
}

#[tokio::test]
async fn no_op_skips_upsert_and_audit_and_audit_failure_rolls_back_updates_and_inserts(
) -> TestResult {
    let lab = Lab::new()?;
    lab.put_raw(EVIDENCE, r#"{ "enabled": false, "v": 1 }"#)?;
    let stored = lab.raw(EVIDENCE)?;
    let before = lab.counts()?;
    lab.conn.execute_batch(
        "CREATE TRIGGER test_block_feature_audit BEFORE INSERT ON approval_audit
         BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END;",
    )?;
    let view = lab
        .db
        .feature_setting_set(EVIDENCE, json!({"v": 1, "enabled": false}))
        .await?;
    assert!(!view.evidence_report.enabled);
    let same = lab
        .db
        .feature_setting_set(AST, json!({"v": 1, "source": "bundled"}))
        .await?;
    assert_eq!(same, view);
    assert_eq!(lab.counts()?, before);
    assert_eq!(lab.raw(EVIDENCE)?, stored);
    assert!(lab
        .db
        .feature_setting_set(EVIDENCE, json!({"v": 1, "enabled": true}))
        .await
        .is_err());
    assert!(lab.db.feature_setting_set(AST, external()).await.is_err());
    assert_eq!(lab.counts()?, before);
    assert_eq!(lab.raw(EVIDENCE)?, stored);
    assert_eq!(feature_settings(&lab.db).await?, view);
    Ok(())
}

#[derive(Clone, Default)]
struct Warnings(Arc<Mutex<Vec<String>>>);

impl Subscriber for Warnings {
    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        metadata.level() == &Level::WARN
    }
    fn new_span(&self, _: &Attributes<'_>) -> Id {
        Id::from_u64(1)
    }
    fn record(&self, _: &Id, _: &Record<'_>) {}
    fn record_follows_from(&self, _: &Id, _: &Id) {}
    fn enter(&self, _: &Id) {}
    fn exit(&self, _: &Id) {}
    fn event(&self, event: &Event<'_>) {
        struct Fields(String);
        impl Visit for Fields {
            fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
                use std::fmt::Write;
                let _ = write!(&mut self.0, " {}={value:?}", field.name());
            }
        }
        let mut fields = Fields(String::new());
        event.record(&mut fields);
        if let Ok(mut warnings) = self.0.lock() {
            warnings.push(fields.0);
        }
    }
}

#[tokio::test]
async fn bad_legacy_values_fall_back_and_warn_without_echoing_data() -> TestResult {
    let mut lab = Lab::new()?;
    lab.put_raw(EVIDENCE, r#"{"v":2,"enabled":false}"#)?;
    lab.put_raw(ROUTING, r#"{"v":1,"suggest":false,"auto":true}"#)?;
    lab.put_raw(AST, "{PRIVATE_SENTINEL, not JSON")?;
    let before = lab.counts()?;
    assert_eq!(
        lab.db.settings_get().await?.features,
        FeatureSettings::default()
    );
    assert_eq!(feature_settings(&lab.db).await?, FeatureSettings::default());

    let warnings = Warnings::default();
    let tx = lab.conn.transaction()?;
    let view = tracing::subscriber::with_default(warnings.clone(), || feature_settings_tx(&tx))?;
    assert_eq!(view.ast_grep, AstGrepSource::Bundled);
    assert_eq!(view, FeatureSettings::default());
    tx.rollback()?;
    let entries = warnings.0.lock().map_err(|_| "poisoned warnings")?;
    assert_eq!(entries.len(), 3);
    for key in [EVIDENCE, ROUTING, AST] {
        assert!(entries
            .iter()
            .any(|entry| entry.contains(key) && entry.contains("using default")));
    }
    assert!(entries.iter().all(|entry| !entry.contains(PRIVATE)));
    assert_eq!(lab.counts()?, before);
    Ok(())
}

#[tokio::test]
async fn routing_learning_mode_is_derived_from_the_two_switches() -> TestResult {
    let lab = Lab::new()?;
    for (suggest, auto, mode) in [
        (false, false, RoutingLearningMode::Off),
        (true, false, RoutingLearningMode::Suggest),
        (true, true, RoutingLearningMode::Auto),
    ] {
        let view = lab
            .db
            .feature_setting_set(ROUTING, json!({"v": 1, "suggest": suggest, "auto": auto}))
            .await?;
        let state = view.routing_learning;
        assert_eq!(
            (state.suggest, state.auto, state.mode),
            (suggest, auto, mode)
        );
    }
    Ok(())
}
