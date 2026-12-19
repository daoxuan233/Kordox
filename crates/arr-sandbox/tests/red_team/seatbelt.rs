use super::*;
use arr_sandbox::proxy::DenyReason;
use std::{path::PathBuf, sync::mpsc};

fn replace_private(path: &Path, data: &[u8]) -> io::Result<()> {
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    fs::write(path, data)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o400))
}

#[tokio::test]
async fn rt04a_b_c_seatbelt_offline_binds_literal_profile_bytes() -> Result {
    let mut f = Fixture::new()?;
    let caps = f.host.caps();
    assert_eq!(caps.fs, FsStrength::Standard);
    assert!(matches!(
        caps.net,
        NetEnforce::DenyAll | NetEnforce::ProxyOnly
    ));
    assert!(!caps.local_sockets);
    let path = f.temp.path().join("quote\"\\ (allow default)");
    fs::create_dir(&path)?;
    f.policy.read_roots.push(path);
    f.compile()?;
    let prepared = f.host.prepare(&f.policy, "escaped").await?;
    assert_eq!(prepared.ticket().net, NetEnforce::DenyAll);
    assert_eq!(
        prepared.ticket().profile_sha256,
        hex::encode(Sha256::digest(prepared.profile()))
    );
    let text = std::str::from_utf8(prepared.profile())?;
    assert!(text.contains("(deny default)"));
    assert!(text.contains("quote\\\"\\\\ (allow default)"));
    assert!(!text.contains("(allow network"));
    assert!(!text.contains("(deny network*)"));
    let wrapped = f.wrap(f.spec("identity"), &prepared)?;
    assert!(!wrapped.args.iter().any(|arg| arg == "--proxy-port"));
    assert_eq!(wrapped.program, Path::new(CARRIER).canonicalize()?);
    assert_eq!(wrapped.args[0], "--enter");
    assert_eq!(wrapped.args[1], "--sbpl");
    let profile = PathBuf::from(&wrapped.args[2]);
    let sentinel = profile.with_file_name("sentinel");
    let sealed = profile.with_file_name("sealed");
    for (flag, path) in [
        ("--sbpl", &profile),
        ("--sentinel", &sentinel),
        ("--sealed", &sealed),
    ] {
        assert!(wrapped
            .args
            .windows(2)
            .any(|pair| pair[0] == flag && pair[1] == path.as_os_str()));
        assert_eq!(fs::metadata(path)?.permissions().mode() & 0o777, 0o400);
        let op = if flag == "--sealed" {
            "deny file-read* file-write*"
        } else {
            "allow file-read*"
        };
        assert!(text.contains(&format!("({op} (literal \"{}\"))", path.display())));
    }
    assert_eq!(fs::read(&profile)?, prepared.profile());
    let live = profile.with_file_name("span.live");
    assert!(text.contains(&format!(
        "(allow file-read* (literal \"{}\"))",
        live.display()
    )));
    assert_eq!(fs::read(&sentinel)?, prepared.ticket().nonce.as_bytes());
    assert_eq!(fs::read(&sealed)?, b"sealed");
    f.check_network(&prepared, 0).await?;

    let mut direct = f.wrap(f.spec("identity"), &prepared)?;
    direct.args[0] = "--launch".into();
    assert_eq!(execute(direct)?.status.code(), Some(125));

    let wrapped = f.wrap(f.spec("identity"), &prepared)?;
    replace_private(&sentinel, &[b'x'; 64])?;
    assert_eq!(execute(wrapped)?.status.code(), Some(125));
    replace_private(&sentinel, prepared.ticket().nonce.as_bytes())?;

    let wrapped = f.wrap(f.spec("identity"), &prepared)?;
    // Valid SBPL, identical length and privileges, but not the admitted bytes.
    replace_private(&profile, text.replacen("span-id", "span-ix", 1).as_bytes())?;
    assert_eq!(execute(wrapped)?.status.code(), Some(125));
    assert!(f.wrap(f.spec("direct"), &prepared).is_err());
    Ok(())
}

#[tokio::test]
async fn rt04a_b_c_rt05_seatbelt_proxy_only_or_fail_closed() -> Result {
    let mut f = Fixture::new()?;
    let (send, audit) = mpsc::channel();
    f.host = f.host.with_denial_handler(move |event| {
        let _ = send.send(event);
    });
    f.policy.net = NetNeed::Proxy {
        allow_hosts: vec!["api.example".into()],
    };
    let result = f.host.prepare(&f.policy, "proxy").await;
    let caps = f.host.caps();
    assert_eq!(caps.fs, FsStrength::Standard);
    assert!(!caps.local_sockets);
    if let Ok(expected) = std::env::var("KORDOX_EXPECT_SEATBELT_NET") {
        assert_eq!(serde_json::to_value(caps.net)?, expected);
    }
    if caps.net == NetEnforce::DenyAll {
        assert!(result.is_err(), "unproved proxy admitted");
        return Ok(());
    }
    assert_eq!(caps.net, NetEnforce::ProxyOnly);
    let prepared = result?;
    assert_eq!(prepared.ticket().net, NetEnforce::ProxyOnly);
    f.compile()?;
    let mut wrapped = f.wrap(f.spec("identity"), &prepared)?;
    let index = wrapped
        .args
        .iter()
        .position(|arg| arg == "--proxy-port")
        .ok_or("missing proxy port")?
        + 1;
    let port = wrapped.args[index]
        .to_str()
        .ok_or("invalid proxy port")?
        .parse::<u16>()?;
    assert_ne!(port, 0);
    let text = std::str::from_utf8(prepared.profile())?;
    assert!(text.contains("(deny default)"));
    let grants: Vec<_> = text
        .lines()
        .filter(|line| line.starts_with("(allow network"))
        .collect();
    assert_eq!(
        grants,
        [format!(
            "(allow network-outbound (remote tcp4 \"localhost:{port}\"))"
        )]
    );

    // The probe executable checks the injected proxy URL and actually gets
    // a CONNECT denial, while direct LAN, other loopback and UDP must fail.
    f.check_network(&prepared, port).await?;
    for _ in 0..2 {
        let denial = audit.try_recv()?;
        assert_eq!(denial.reason, DenyReason::Host);
        assert_eq!(denial.host.as_deref(), Some("blocked.example"));
    }
    assert!(audit.try_recv().is_err());
    wrapped.args[index] = (if port == 1 { "2" } else { "1" }).into();
    assert_eq!(execute(wrapped)?.status.code(), Some(125));
    let mut missing = f.wrap(f.spec("identity"), &prepared)?;
    missing.args.drain(index - 1..=index);
    assert_eq!(execute(missing)?.status.code(), Some(125));
    Ok(())
}
