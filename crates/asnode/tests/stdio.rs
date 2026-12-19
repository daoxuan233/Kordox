#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

use arr_cnp::{
    error::ErrorCode,
    node::{
        HealthPong, NodeInfo, ProtocolOffer, SpanRequest, HEALTH_PING, JOB_READBACK, NODE_HELLO,
        NODE_INFO, TASK_READBACK,
    },
    rpc::{LEGACY_PROTOCOL_VERSION, PROTOCOL_VERSION},
};
use asnode::wire::{Session, Wire};
use std::process::Stdio;
use tokio::process::Command;

#[tokio::test]
async fn executable_serves_json_rpc_and_exits_at_eof() -> Result<(), Box<dyn std::error::Error>> {
    let root = tempfile::tempdir()?;
    let (mut session, mut child) = connect(&root.path().canonicalize()?)?;
    let info: NodeInfo = session
        .call(
            NODE_INFO,
            ProtocolOffer {
                protocols: vec![PROTOCOL_VERSION.into(), LEGACY_PROTOCOL_VERSION.into()],
            },
        )
        .await?;
    session.set_stdio_protocol(PROTOCOL_VERSION);
    session.check_hello(&info).await?;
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

#[tokio::test]
async fn old_stdio_client_receives_legacy_shape_and_methods(
) -> Result<(), Box<dyn std::error::Error>> {
    let root = tempfile::tempdir()?;
    let (mut session, _child) = connect(&root.path().canonicalize()?)?;
    let info: serde_json::Value = session.call(NODE_INFO, ()).await?;
    assert_eq!(info["protocolVersion"], LEGACY_PROTOCOL_VERSION);
    assert!(info.get("protocols").is_none());
    let hello: serde_json::Value = session.call(NODE_HELLO, serde_json::json!({})).await?;
    assert_eq!(hello["protocol"], LEGACY_PROTOCOL_VERSION);
    assert!(hello.get("protocols").is_none());
    let req = SpanRequest {
        span_id: "not-started".into(),
    };
    for (method, code) in [
        (TASK_READBACK, ErrorCode::NotFound),
        (JOB_READBACK, ErrorCode::CnpVersionUnsupported),
    ] {
        let result: Result<serde_json::Value, _> = session.call(method, &req).await;
        assert_eq!(
            result
                .err()
                .ok_or_else(|| std::io::Error::other("unexpected readback"))?
                .code,
            code
        );
    }
    Ok(())
}

fn connect(root: &std::path::Path) -> std::io::Result<(Session, tokio::process::Child)> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_asnode"))
        .arg("--stdio")
        .arg("--work-root")
        .arg(root)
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
    Ok((Session::new(Wire::new(reader, writer)), child))
}
