mod support;

use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

use anyhow::{anyhow, Result};
use arr_kernel::companion::admin::{self, Settings};
use support::{assert_contiguous, assert_path, produce, Lab, Proxy, RelayProcess};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn disabled_relay_never_dials_or_resolves_and_tailnet_wss_still_delivers() -> Result<()> {
    let mut lab = Lab::start().await?;
    let phone = lab.phone().await?;
    let relay = RelayProcess::start(None).await?;
    let front = Proxy::start(relay.addr, Some(lab.server.clone())).await?;
    admin::settings_set(
        &lab.gateway.db,
        Settings {
            tailnet_wss_enabled: true,
            keep_awake_pinned: false,
            listen_port: None,
            relay_enabled: false,
            relay_kind: Some("self_hosted".into()),
            relay_url: Some(format!("wss://relay.example.com:{}", front.addr.port())),
            relay_consent: false,
        },
        arr_kernel::clock::now_utc_ms(),
    )
    .await?;
    let resolutions = Arc::new(AtomicUsize::new(0));
    let resolve_calls = resolutions.clone();
    let resolved = front.relay_url();
    // Inject the resolver at the only point that can hand a relay URL to L3.
    lab.gateway
        .apply_relay(move |url| {
            resolve_calls.fetch_add(1, Ordering::Relaxed);
            assert!(url.starts_with("wss://relay.example.com:"));
            Ok(resolved.clone())
        })
        .await?;
    let addr = lab
        .gateway
        .transport
        .tailnet_addr()
        .await
        .ok_or_else(|| anyhow!("Tailnet is unavailable"))?;
    let mut client = phone.direct(addr, lab.roots.clone(), 0).await?;
    let hello = client.hello(0).await?;
    assert_path(&lab.gateway, &hello.session_id, "tailnet").await?;
    assert!(!hello.features.relay);
    client.subscribe(0).await?;
    let (_, delivered) = tokio::try_join!(produce(&lab.gateway, 6), client.take(6))?;
    assert_contiguous(&delivered, 6);
    client.no_more_events().await;
    assert!(!lab.gateway.transport.status().await.relay_connected);
    assert_eq!(front.accepted.load(Ordering::Relaxed), 0);
    assert_eq!(resolutions.load(Ordering::Relaxed), 0);
    println!("V-02 delivered=6 lost=0 duplicate=0 relay_connections=0 relay_resolutions=0");
    lab.gateway.stop().await
}
