#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use support::{Lab, Result};

use arr_kernel::runs::RunService;
use serde_json::json;
use std::fs;
#[tokio::test]
async fn import_is_per_file_confirmed_and_confined_and_never_mounts_home() -> Result {
    let lab = Lab::new()?;
    let rig = engine::Rig::new(&lab, engine::Barrier::None)?;
    let service = RunService::new(&lab.paths, |_| {});
    let home = tempfile::tempdir()?;
    let root = home.path().join(".fixture");
    fs::create_dir(&root)?;
    fs::write(root.join("auth"), "fixture")?;
    fs::write(root.join("other"), "unlisted")?;
    let mut config = (*rig.config).clone();
    let set = |cfg: &mut arr_kernel::aliases::model::AliasConfig, login| -> Result {
        cfg.executables.get_mut("codex").ok_or("fixture")?.state = Some(serde_json::from_value(
            json!({"homeRelative":".fixture","login":login}),
        )?);
        Ok(())
    };
    set(&mut config, json!({"state_file":{"files":["auth"]}}))?;
    let import = |cfg: &arr_kernel::aliases::model::AliasConfig, confirmed| {
        service.import_state_files(
            &lab.db,
            cfg.clone(),
            "codex".into(),
            home.path().to_owned(),
            confirmed,
        )
    };
    let base = lab.paths.data_dir.join("cli-state");
    assert!(import(&config, false).await.is_err());
    assert!(!base.exists());
    import(&config, true).await?;
    let dest = fs::read_dir(base.join("codex"))?
        .next()
        .ok_or("scope")??
        .path()
        .join(".fixture");
    assert_eq!(fs::read(dest.join("auth"))?, b"fixture");
    assert!(!dest.join("other").exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            dest.join("auth").metadata()?.permissions().mode() & 0o777,
            0o600
        );
        let outside = tempfile::NamedTempFile::new()?;
        std::os::unix::fs::symlink(outside.path(), root.join("linked"))?;
        set(&mut config, json!({"state_file":{"files":["linked"]}}))?;
        assert!(import(&config, true).await.is_err());
    }
    fs::write(root.join("auth"), "replacement")?;
    assert!(import(&config, false).await.is_err());
    assert_eq!(fs::read(dest.join("auth"))?, b"fixture");
    for login in [
        json!("os_keychain"),
        json!({"state_file":{"files":["../other"]}}),
    ] {
        set(&mut config, login)?;
        assert!(import(&config, true).await.is_err());
    }
    assert_eq!(lab.sql.query_row("SELECT count(*) FROM approval_audit WHERE action='cli.state_import' AND outcome='succeeded'",[],|r|r.get::<_,i64>(0))?,1);
    Ok(())
}
