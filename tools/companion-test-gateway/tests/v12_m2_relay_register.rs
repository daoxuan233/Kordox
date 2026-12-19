mod support;

use std::time::Duration;

use anyhow::{anyhow, Result};
use companion_test_gateway::Gateway;
use support::{
    assert_contiguous, assert_path, empty_mailbox_no_registration, path, produce, start, Client,
    Lab, Phone, Proxy, RelayProcess, IO,
};

async fn receive(
    gateway: &Gateway,
    phone: &Phone,
    relay: &Proxy,
    roots: rustls::RootCertStore,
    after: u64,
    count: u64,
) -> Result<(Client, Vec<u64>)> {
    let mut phone = phone.relay(relay, roots, after).await?;
    let hello = phone.hello(after).await?;
    assert_path(gateway, &hello.session_id, "relay").await?;
    assert_eq!(hello.max_seq, after + count);
    if after > 0 {
        assert!(!hello.gap);
    }
    phone.subscribe(after).await?;
    let received = phone.take(count).await?;
    phone.no_more_events().await;
    Ok((phone, received))
}

#[tokio::test]
async fn first_gateway_registration_in_an_empty_relay() -> Result<()> {
    let mut lab = Lab::start().await?;
    let phone = lab.phone().await?;
    let relay = RelayProcess::start(None).await?;
    let front = Proxy::start(relay.addr, Some(lab.server.clone())).await?;
    lab.gateway.configure_relay(front.relay_url()).await?;
    lab.gateway.apply_relay(|url| Ok(url.into())).await?;
    produce(&lab.gateway, 5).await?;
    let (_client, delivered) =
        receive(&lab.gateway, &phone, &front, lab.roots.clone(), 0, 5).await?;
    assert_contiguous(&delivered, 5);
    lab.gateway.stop().await
}

#[tokio::test]
async fn restarted_gateway_uses_the_persisted_identity_and_registration() -> Result<()> {
    let mut lab = Lab::start().await?;
    let phone = lab.phone().await?;
    let relay = RelayProcess::start(None).await?;
    let front = Proxy::start(relay.addr, Some(lab.server.clone())).await?;
    lab.gateway.configure_relay(front.relay_url()).await?;
    lab.gateway.apply_relay(|url| Ok(url.into())).await?;
    produce(&lab.gateway, 4).await?;
    let (mut client, mut delivered) =
        receive(&lab.gateway, &phone, &front, lab.roots.clone(), 0, 4).await?;
    let after = *delivered
        .last()
        .ok_or_else(|| anyhow!("no delivery before restart"))?;
    let Lab {
        gateway,
        paths,
        server,
        roots,
        _temp,
    } = lab;
    let registration = path(&paths.data_dir, &phone.device_id);
    assert_eq!(std::fs::metadata(registration)?.len(), 32);
    // Receive the old session's authenticated closing frames before replacing
    // the client. No stale ciphertext is left in the persistent relay mailbox.
    tokio::try_join!(gateway.stop(), client.app_exit())?;
    drop(client);
    let mut restarted = start(&paths, server, roots.clone()).await?;
    restarted.apply_relay(|url| Ok(url.into())).await?;
    produce(&restarted, 4).await?;
    let (_client, replayed) = receive(&restarted, &phone, &front, roots, after, 4).await?;
    delivered.extend(replayed);
    assert_contiguous(&delivered, 8);
    restarted.stop().await
}

async fn connected(gateway: &Gateway, predicted: bool) -> Result<()> {
    tokio::time::timeout(IO, async {
        while gateway.transport.status().await.relay_connected != predicted {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await?;
    Ok(())
}

#[tokio::test]
async fn restarted_relay_is_registered_again_without_restarting_the_gateway() -> Result<()> {
    let mut lab = Lab::start().await?;
    let phone = lab.phone().await?;
    let relay = RelayProcess::start(None).await?;
    let front = Proxy::start(relay.addr, Some(lab.server.clone())).await?;
    lab.gateway.configure_relay(front.relay_url()).await?;
    lab.gateway.apply_relay(|url| Ok(url.into())).await?;
    produce(&lab.gateway, 4).await?;
    let (mut client, mut delivered) =
        receive(&lab.gateway, &phone, &front, lab.roots.clone(), 0, 4).await?;
    let after = *delivered
        .last()
        .ok_or_else(|| anyhow!("no delivery before restart"))?;
    let addr = relay.addr;
    drop(relay);
    client.disconnected().await?;
    connected(&lab.gateway, false).await?;
    let _relay = RelayProcess::start(Some(addr)).await?;
    connected(&lab.gateway, true).await?;
    produce(&lab.gateway, 4).await?;
    let (_client, replayed) =
        receive(&lab.gateway, &phone, &front, lab.roots.clone(), after, 4).await?;
    delivered.extend(replayed);
    assert_contiguous(&delivered, 8);
    lab.gateway.stop().await
}

#[tokio::test]
async fn unregistered_gateway_gets_4404_without_the_registration_header() -> Result<()> {
    let relay = RelayProcess::start(None).await?;
    empty_mailbox_no_registration(relay.addr).await
}
