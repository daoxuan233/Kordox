#![cfg(feature = "mod-companion")]
#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use std::{io, net::SocketAddr, path::Path, sync::Arc};

use arr_kernel::{
    aliases::ModelAliasRegistry, companion::router::MethodServices, kernel::InMemoryEventBus,
    orchestrator::OrchestratorEngine, paths::AppPaths, projects::write_lock::ProjectWriteLock,
    runner::local_only, runs::RunService, sandbox::worktree::WorktreeManager, storage::Storage,
};
use arr_kernel_api::TestOnly;
use arrangement_studio::{
    companion_host::{companion_key_dir, Host},
    local_share::{LocalNodeShareService, LocalShareToggleReq},
};

fn normalized(path: &Path) -> io::Result<String> {
    let text = dunce::canonicalize(path)?.to_string_lossy().into_owned();
    if cfg!(windows) {
        Ok(text.replace('\\', "/").to_ascii_lowercase())
    } else {
        Ok(text)
    }
}

#[tokio::test]
async fn companion_gateway_and_cnp_have_separate_keys_and_listeners(
) -> Result<(), Box<dyn std::error::Error>> {
    let temp = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR"))?;
    let data = dunce::canonicalize(temp.path())?;
    let paths = AppPaths {
        data_dir: data.clone(),
        db_path: data.join("test.sqlite3"),
        config_dir: data.join("config"),
        log_dir: data.join("logs"),
        aliases_path: data.join("config/model-aliases.json"),
        temp_dir: data.join("tmp"),
        sandbox_work_dir: data.join("sandbox"),
    };
    let db = Storage::init(&paths)?;
    let aliases = ModelAliasRegistry::init(&paths, |_| {});
    let runs = RunService::init(&paths, |_| {});
    let runners = local_only();
    let engine = Arc::new(OrchestratorEngine::new(
        db.clone(),
        runs.clone(),
        runners.clone(),
    ));
    let worktrees = WorktreeManager::new(&paths.data_dir);
    let host = Host::start(
        db,
        &paths,
        &InMemoryEventBus::default(),
        move || {
            Ok(MethodServices {
                engine: engine.clone(),
                config: aliases.config()?,
                runners: runners.clone(),
                runs: runs.clone(),
                locks: ProjectWriteLock::default(),
                worktrees: worktrees.clone(),
            })
        },
        |_| {},
        |_| {},
    );
    let share_root = data.join("asnode");
    let shares = LocalNodeShareService::new(share_root.clone());
    let share = shares
        .toggle(LocalShareToggleReq {
            enabled: true,
            address: None,
        })
        .await?;
    let cnp: SocketAddr = share
        .address
        .ok_or_else(|| io::Error::other("Missing CNP listener"))?
        .parse()?;
    host.gateway_set(true).await?;
    let ccp = host.fixture_listener(TestOnly::new()).await?;
    assert_ne!(cnp.port(), ccp.port());
    assert!(tokio::net::TcpStream::connect(cnp).await.is_ok());
    assert!(tokio::net::TcpStream::connect(ccp).await.is_ok());

    let keys = companion_key_dir(&data);
    let companion = normalized(&keys)?;
    let local_share = normalized(&share_root.join("node.pkcs8"))?;
    let noise = normalized(&keys.join("gateway.noise"))?;
    assert!(noise.starts_with(&format!("{companion}/")));
    assert!(!local_share.starts_with(&format!("{companion}/")));
    assert_ne!(noise, local_share);
    #[cfg(windows)]
    {
        let alternate = keys
            .to_string_lossy()
            .replace('\\', "/")
            .to_ascii_uppercase();
        assert_eq!(normalized(Path::new(&alternate))?, companion);
    }
    host.shutdown().await;
    assert!(tokio::net::TcpStream::connect(ccp).await.is_err());
    assert!(tokio::net::TcpStream::connect(cnp).await.is_ok());
    shares.stop().await?;
    Ok(())
}
