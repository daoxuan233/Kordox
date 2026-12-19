#![cfg(feature = "local-share")]
#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

use std::io;

use arr_kernel::{
    devices::DevicePairLanReq, paths::AppPaths, storage::Storage, transport::LanNodeTransport,
};
use arrangement_studio::local_share::{LocalNodeShareService, LocalShareToggleReq};

type TestResult = Result<(), Box<dyn std::error::Error>>;

#[tokio::test]
async fn embedded_share_consumes_the_pairing_code_and_stops_listening() -> TestResult {
    let dir = tempfile::tempdir()?;
    let root = dunce::canonicalize(dir.path())?;
    let paths = AppPaths {
        data_dir: root.join("data"),
        db_path: root.join("data/studio.db"),
        log_dir: root.join("logs"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("sandbox-work"),
    };
    let storage = Storage::init(&paths)?;
    let service = LocalNodeShareService::new(root.join("node"));
    assert!(!service.status().await?.enabled);
    let status = service
        .toggle(LocalShareToggleReq {
            enabled: true,
            address: Some("127.0.0.1:0".into()),
        })
        .await?;
    let address = status
        .address
        .ok_or_else(|| io::Error::other("Missing listener address"))?;
    let code = status
        .pair_code
        .ok_or_else(|| io::Error::other("Missing pairing code"))?;
    assert!(arr_cnp::crypto::valid_pair_code(&code));
    let lan = LanNodeTransport::new(storage, &paths.data_dir);
    lan.pair_device(DevicePairLanReq {
        address: address.clone(),
        pair_code: code,
        fingerprint: status.fingerprint,
    })
    .await?;
    let status = service.status().await?;
    assert_eq!(status.paired_controllers, 1);
    assert!(status.pair_code.is_none());
    service.stop().await?;
    let status = service.status().await?;
    assert!(!status.enabled);
    assert_eq!(status.paired_controllers, 1);
    assert!(tokio::net::TcpStream::connect(&address).await.is_err());
    Ok(())
}
