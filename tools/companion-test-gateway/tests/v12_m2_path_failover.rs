mod support;

use std::time::Duration;

use anyhow::{anyhow, Result};
use support::{assert_contiguous, assert_path, produce, Lab, Proxy, RelayProcess};

const ROUNDS: usize = 20;
const EVENTS: u64 = 24;
const BEFORE: u64 = 8;

async fn round() -> Result<Duration> {
    let lab = Lab::start().await?;
    let phone = lab.phone().await?;
    let relay = RelayProcess::start(None).await?;
    let relay_front = Proxy::start(relay.addr, Some(lab.server.clone())).await?;
    let mut lab = lab;
    lab.gateway.configure_relay(relay_front.relay_url()).await?;
    lab.gateway.apply_relay(|url| Ok(url.into())).await?;
    let transport = &lab.gateway.transport;
    let status = transport.status().await;
    assert_eq!(status.udp_port, None, "A-prime must not have a UDP primary");
    assert!(
        status.relay_connected,
        "relay standby must be admitted before the cut"
    );
    let addr = transport
        .tailnet_addr()
        .await
        .ok_or_else(|| anyhow!("Tailnet is unavailable"))?;
    let primary = Proxy::start(addr, None).await?;
    let mut direct = phone.direct(primary.addr, lab.roots.clone(), 0).await?;
    let hello = direct.hello(0).await?;
    assert_eq!(hello.max_seq, 0);
    assert_path(&lab.gateway, &hello.session_id, "tailnet").await?;
    assert_eq!(
        relay_front
            .accepted
            .load(std::sync::atomic::Ordering::Relaxed),
        1,
        "only gateway standby, no relay client"
    );
    direct.subscribe(0).await?;

    let (_, elapsed) = tokio::try_join!(produce(&lab.gateway, EVENTS), async {
        let mut delivered = direct.take(BEFORE).await?;
        let after = *delivered
            .last()
            .ok_or_else(|| anyhow!("no primary delivery"))?;
        assert_eq!(after, BEFORE);
        let cut = primary.cut();
        direct.disconnected().await?;
        let mut fallback = phone.relay(&relay_front, lab.roots.clone(), after).await?;
        let hello = fallback.hello(after).await?;
        let elapsed = cut.elapsed();
        assert_path(&lab.gateway, &hello.session_id, "relay").await?;
        assert!(!hello.gap);
        fallback.subscribe(after).await?;
        delivered.extend(fallback.take(EVENTS - BEFORE).await?);
        assert_contiguous(&delivered, EVENTS);
        fallback.no_more_events().await;
        Ok::<_, anyhow::Error>(elapsed)
    })?;
    lab.gateway.stop().await?;
    Ok(elapsed)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tailnet_wss_cut_to_encrypted_relay_hello_p95() -> Result<()> {
    let mut durations = Vec::with_capacity(ROUNDS);
    for n in 1..=ROUNDS {
        let elapsed = round().await?;
        println!(
            "V-01 round={n:02} hello_ms={:.3} delivered={EVENTS} lost=0 duplicate=0",
            elapsed.as_secs_f64() * 1_000.0
        );
        durations.push(elapsed);
    }
    durations.sort_unstable();
    let p95 = durations[(95 * ROUNDS).div_ceil(100) - 1];
    println!(
        "V-01 rounds={ROUNDS} p95_ms={:.3} delivered={} lost=0 duplicate=0",
        p95.as_secs_f64() * 1_000.0,
        ROUNDS as u64 * EVENTS
    );
    assert!(p95 <= Duration::from_secs(3));
    Ok(())
}
