use super::*;
use arr_sandbox::proxy::DenyReason;
use seccompiler::{apply_filter, BpfProgram, SeccompAction, SeccompFilter, TargetArch};
use std::sync::mpsc;

#[tokio::test]
async fn rt04a_b_c_and_rt05_use_the_mounted_proxy_only_on_strong() -> Result {
    let mut f = Fixture::new()?;
    let (send, audit) = mpsc::channel();
    f.host = f.host.with_denial_handler(move |event| {
        let _ = send.send(event);
    });
    let caps = f.host.caps();
    assert!(caps.landlock_abi.is_some_and(|abi| abi >= 3));
    if let Ok(expected) = std::env::var("KORDOX_EXPECT_SANDBOX") {
        assert_eq!(
            format!("{:?}", caps.fs).to_lowercase(),
            expected.to_lowercase()
        );
    }
    f.policy.net = NetNeed::Proxy {
        allow_hosts: vec!["api.example".into()],
    };
    if caps.fs == FsStrength::Standard {
        assert_eq!(caps.net, NetEnforce::DenyAll);
        assert!(!caps.local_sockets && !caps.userns);
        assert!(f.host.prepare(&f.policy, "proxy").await.is_err());
        f.policy.net = NetNeed::Offline;
        f.policy.local_sockets = true;
        assert!(f.host.prepare(&f.policy, "local").await.is_err());
        return Ok(());
    }
    assert_eq!(caps.fs, FsStrength::Strong);
    assert_eq!(caps.net, NetEnforce::ProxyOnly);
    assert!(caps.local_sockets && caps.userns);
    f.compile()?;
    let prepared = f.host.prepare(&f.policy, "bridge").await?;
    let profile: serde_json::Value = serde_json::from_slice(prepared.profile())?;
    let port = u16::try_from(profile["proxy"][1].as_u64().ok_or("missing port")?)?;
    let mut spec = f.spec("direct");
    spec.env.set.remove("OFFLINE_FILTER");
    spec.env.set.insert("PRIVATE_VIEW".into(), "yes".into());
    if caps.landlock_abi == Some(3) {
        // ABI v3 has a private network namespace but no TCP port filter.
        spec.env.set.insert("PRIVATE_LOOPBACK".into(), "yes".into());
    }
    let listeners = Listeners::new(&f, &mut spec, port)?;
    let wrapped = f.wrap(spec, &prepared)?;
    // Leave the runtime free to serve the host side of CONNECT.
    let output = tokio::task::spawn_blocking(move || execute(wrapped)).await??;
    enforced(output);
    let event = audit.try_recv()?;
    assert_eq!(event.reason, DenyReason::Host);
    assert_eq!(event.host.as_deref(), Some("blocked.example"));
    f.policy.net = NetNeed::Offline;
    f.policy.local_sockets = true;
    let local = f.host.prepare(&f.policy, "local").await?;
    let mut spec = f.spec("local");
    spec.env.set.remove("OFFLINE_FILTER");
    spec.env.set.insert("LOCAL_SERVICE".into(), "yes".into());
    spec.env.set.insert("PRIVATE_VIEW".into(), "yes".into());
    for (key, value) in [
        ("LAN", listeners.tcp.local_addr()?.ip().to_string()),
        ("PORT", port.to_string()),
        ("OTHER", listeners.other.local_addr()?.port().to_string()),
    ] {
        spec.env.set.insert(key.into(), value);
    }
    enforced(execute(f.wrap(spec, &local)?)?);
    listeners.untouched();
    Ok(())
}

// Neither the filter nor an inheritable descriptor may affect sibling tests.
fn isolated_child(name: &str) -> Result<bool> {
    const GATE: &str = "KORDOX_RT_CHILD";
    if std::env::var(GATE).as_deref() == Ok(name) {
        return Ok(true);
    }
    let output = Command::new(std::env::current_exe()?)
        .args(["--exact", name])
        .env(GATE, name)
        .output()?;
    assert!(output.status.success(), "{output:?}");
    assert!(
        String::from_utf8_lossy(&output.stdout).contains("1 passed"),
        "{output:?}"
    );
    Ok(false)
}

#[test]
fn inherited_fd_rejects_standard_probe() -> Result {
    use rustix::io::{fcntl_setfd, FdFlags};

    if !isolated_child("tier::inherited_fd_rejects_standard_probe")? {
        return Ok(());
    }
    let probe = || {
        Command::new(CARRIER)
            .arg("--probe-standard")
            .env_clear()
            .output()
    };
    let file = tempfile::tempfile()?;
    assert!(probe()?.status.success());
    fcntl_setfd(&file, FdFlags::empty())?;
    let output = probe()?;
    assert_eq!(output.status.code(), Some(125), "{output:?}");
    assert!(output.stdout.is_empty());
    Ok(())
}

#[tokio::test]
async fn rt04d_standard_socket_families_socketpair_io_uring_and_compat_abis() -> Result {
    if !isolated_child("tier::rt04d_standard_socket_families_socketpair_io_uring_and_compat_abis")?
    {
        return Ok(());
    }
    let unshare = match std::env::consts::ARCH {
        "x86_64" => 272,
        "aarch64" | "riscv64" => 97,
        _ => return Err("unsupported test architecture".into()),
    };
    let filter = SeccompFilter::new(
        BTreeMap::from([(unshare, vec![])]),
        SeccompAction::Allow,
        SeccompAction::Errno(1),
        TargetArch::try_from(std::env::consts::ARCH)?,
    )?;
    let program: BpfProgram = filter.try_into()?;
    apply_filter(&program)?;

    let f = Fixture::new()?;
    assert_eq!(f.host.caps().fs, FsStrength::Standard);
    f.compile()?;
    let prepared = f.host.prepare(&f.policy, "standard").await?;
    assert_eq!(prepared.ticket().fs, FsStrength::Standard);
    let mut spec = f.spec("direct");
    let listeners = Listeners::new(&f, &mut spec, 0)?;
    enforced(execute(f.wrap(spec, &prepared)?)?);
    #[cfg(target_arch = "x86_64")]
    {
        use std::os::unix::process::ExitStatusExt;
        for mode in ["x32-socket", "x32-ptrace", "i386", "socketcall"] {
            let status = execute(f.wrap(f.spec(mode), &prepared)?)?.status;
            assert_eq!(status.signal(), Some(31), "{mode}: {status:?}");
        }
    }
    listeners.untouched();
    Ok(())
}

#[tokio::test]
async fn carrier_rejects_changed_profile_bytes_and_nonce() -> Result {
    let f = Fixture::new()?;
    f.compile()?;
    let prepared = f.host.prepare(&f.policy, "frame").await?;
    for change_nonce in [false, true] {
        let mut wrapped = f.wrap(f.spec("identity"), &prepared)?;
        edit_frame(&mut wrapped, |packet| {
            let text = packet["profile"].as_str().ok_or("missing profile")?;
            let changed = if change_nonce {
                let mut profile: serde_json::Value = serde_json::from_str(text)?;
                profile["nonce"] = serde_json::json!("0".repeat(64));
                serde_json::to_string(&profile)?
            } else {
                // Semantically identical JSON must still fail the byte digest.
                format!("{text} ")
            };
            packet["profile"] = changed.into();
            Ok(())
        })?;
        assert_eq!(execute(wrapped)?.status.code(), Some(125));
    }
    Ok(())
}
