use arr_cnp::rpc::{
    LEGACY_PROTOCOL_VERSION as V1, PROTOCOL_VERSION as V2, SANDBOX_PROTOCOL_VERSION as V3,
};
use arr_kernel::{paths::AppPaths, storage::Storage};
use arr_types::error::ErrorCode;

type Result = std::result::Result<(), Box<dyn std::error::Error>>;

fn paths(dir: &std::path::Path) -> AppPaths {
    AppPaths {
        data_dir: dir.into(),
        db_path: dir.join("test.db"),
        log_dir: dir.join("logs"),
        config_dir: dir.join("config"),
        aliases_path: dir.join("aliases.json"),
        temp_dir: dir.join("temp"),
        sandbox_work_dir: dir.join("work"),
    }
}

#[tokio::test]
async fn protocol_floor_is_persistent_per_fingerprint_and_only_rises() -> Result {
    let dir = tempfile::tempdir()?;
    let paths = paths(dir.path());
    let storage = Storage::init(&paths)?;
    let finger_a = "a".repeat(64);
    let finger_b = "b".repeat(64);
    let sql = rusqlite::Connection::open(&paths.db_path)?;
    let key = format!("cnp.protocol-floor.{finger_a}");
    sql.execute(
        "INSERT INTO app_settings(key,value_json,updated_at) VALUES (?1, ?2, 1)",
        rusqlite::params![key, serde_json::to_string(V2)?],
    )?;

    assert_eq!(storage.cnp_protocol_floor(&finger_a).await?, V2);
    assert_eq!(storage.cnp_protocol_floor(&finger_b).await?, V1);
    storage.record_cnp_protocol(&finger_a, V2).await?;
    storage.record_cnp_protocol(&finger_b, V1).await?;
    assert_eq!(
        storage
            .record_cnp_protocol(&finger_a, V1)
            .await
            .unwrap_err()
            .code,
        ErrorCode::CnpVersionUnsupported
    );
    let read = || {
        sql.query_row(
            "SELECT value_json,updated_at FROM app_settings WHERE key=?1",
            [&key],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
        )
    };
    assert_eq!(read()?, (serde_json::to_string(V2)?, 1));
    storage.record_cnp_protocol(&finger_a, V3).await?;
    let promoted = read()?;
    drop(storage);

    let reopened = Storage::init(&paths)?;
    for bad in [V1, V2, "cnp/0.4"] {
        assert_eq!(
            reopened
                .record_cnp_protocol(&finger_a, bad)
                .await
                .unwrap_err()
                .code,
            ErrorCode::CnpVersionUnsupported
        );
    }
    assert_eq!(reopened.cnp_protocol_floor(&finger_a).await?, V3);
    assert_eq!(read()?, promoted);
    assert_eq!(reopened.cnp_protocol_floor(&finger_b).await?, V1);
    Ok(())
}

#[tokio::test]
async fn concurrent_observations_cannot_lower_the_floor() -> Result {
    let dir = tempfile::tempdir()?;
    let storage = Storage::init(&paths(dir.path()))?;
    let id = "c".repeat(64);
    let (highest, older) = tokio::join!(
        storage.record_cnp_protocol(&id, V3),
        storage.record_cnp_protocol(&id, V2),
    );
    highest?;
    if let Err(e) = older {
        assert_eq!(e.code, ErrorCode::CnpVersionUnsupported);
    }
    assert_eq!(storage.cnp_protocol_floor(&id).await?, V3);
    Ok(())
}
