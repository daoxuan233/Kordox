#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

use arr_cnp::{
    node::{HealthPong, NodeInfo, HEALTH_PING, NODE_INFO},
    rpc::PROTOCOL_VERSION,
};
use asnode::wire::{Session, Wire};
use std::process::Stdio;
use tokio::process::Command;

#[tokio::test]
async fn executable_serves_json_rpc_and_exits_at_eof() -> Result<(), Box<dyn std::error::Error>> {
    let root = tempfile::tempdir()?;
    let mut child = Command::new(env!("CARGO_BIN_EXE_asnode"))
        .arg("--stdio")
        .arg("--work-root")
        .arg(root.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let writer = child
        .stdin
        .take()
        .ok_or_else(|| std::io::Error::other("stdin missing"))?;
    let reader = child
        .stdout
        .take()
        .ok_or_else(|| std::io::Error::other("stdout missing"))?;
    let mut session = Session::new(Wire::new(reader, writer));
    let info: NodeInfo = session.call(NODE_INFO, ()).await?;
    assert_eq!(arr_cnp::crypto::fingerprint(&info.pubkey)?, info.device_id);
    let health: HealthPong = session.call(HEALTH_PING, ()).await?;
    assert_eq!(health.protocol_version, PROTOCOL_VERSION);
    drop(session);
    assert!(
        tokio::time::timeout(std::time::Duration::from_secs(5), child.wait())
            .await??
            .success()
    );
    Ok(())
}
