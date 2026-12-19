#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

use arr_kernel::paths::AppPaths;
use arrangement_studio::{
    error::ErrorCode,
    ipc::{
        commands::{apply_feature_setting, apply_settings_patch},
        dto::{FeatureSettings, Settings},
    },
    storage::Storage,
};
use serde_json::{json, to_value, Value};

#[tokio::test]
async fn desktop_setting_handlers_return_the_feature_view_and_reject_generic_writes(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let db = Storage::init(&AppPaths {
        data_dir: root.into(),
        db_path: root.join("db"),
        log_dir: root.join("logs"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("tmp"),
        sandbox_work_dir: root.join("work"),
    })?;
    let settings = to_value(db.settings_get().await?)?;
    let mut legacy = settings.clone();
    legacy
        .as_object_mut()
        .ok_or("expected settings object")?
        .remove("features");
    assert_eq!(
        serde_json::from_value::<Settings>(legacy)?.features,
        FeatureSettings::default()
    );
    assert_eq!(
        settings["features"],
        json!({
            "evidenceReport": {"enabled": true},
            "routingLearning": {"suggest": true, "auto": false, "mode": "suggest"},
            "astGrep": {"source": "bundled"},
        })
    );

    for (key, value) in [
        ("evidence.report", json!({"v": 1, "enabled": false})),
        (
            "routing.learning",
            json!({"v": 1, "suggest": false, "auto": false}),
        ),
        ("memory.astGrep", json!({"v": 1, "source": "bundled"})),
    ] {
        for bad in [value.clone(), Value::Null] {
            let patch = json!({(key): bad, "drawerWidth": 480});
            let error = apply_settings_patch(&db, patch)
                .await
                .err()
                .ok_or("expected patch rejection")?;
            assert_eq!(error.code, ErrorCode::InvalidArgument);
            assert!(error.message.contains(key));
            assert_eq!(to_value(db.settings_get().await?)?, settings);
        }
    }

    let error = apply_feature_setting(
        &db,
        "evidence.report".into(),
        json!({"v": 1, "enabled": "private"}),
    )
    .await
    .err()
    .ok_or("expected schema rejection")?;
    assert_eq!(to_value(&error)?["code"], "INVALID_ARGUMENT");
    assert!(error.message.contains("value.enabled"));
    assert!(!error.message.contains("private"));

    let features = apply_feature_setting(
        &db,
        "evidence.report".into(),
        json!({"v": 1, "enabled": false}),
    )
    .await?;
    let feature_wire = to_value(&features)?;
    assert_eq!(feature_wire["evidenceReport"]["enabled"], false);
    assert_eq!(
        to_value(db.settings_get().await?)?["features"],
        feature_wire
    );

    let changed = apply_settings_patch(&db, json!({"drawerWidth": 480})).await?;
    assert_eq!(changed.drawer_width, 480);
    assert_eq!(changed.features, features);
    Ok(())
}
