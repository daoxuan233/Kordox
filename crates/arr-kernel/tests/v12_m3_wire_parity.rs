#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]

use std::{fs, path::Path};

// Like v12_m2_methods, keep literals intact: neither "use" nor a crate path
// inside a protocol string is an import or a module prefix.
fn lex(mut s: &str) -> Result<Vec<&str>, String> {
    const COMPOUND: &[&str] = &[
        "<<=", ">>=", "..=", "...", "::", "==", "!=", "<=", ">=", "&&", "||", "<<", ">>", "+=",
        "-=", "*=", "/=", "%=", "^=", "&=", "|=", "->", "=>", "..",
    ];
    let mut tokens = Vec::new();
    loop {
        s = s.trim_start();
        let Some(first) = s.chars().next() else {
            break;
        };
        if s.starts_with("//") {
            s = s.split_once('\n').map_or("", |(_, rest)| rest);
            continue;
        }
        if let Some(mut rest) = s.strip_prefix("/*") {
            let mut depth = 1;
            while depth != 0 {
                if let Some(next) = rest.strip_prefix("/*") {
                    depth += 1;
                    rest = next;
                } else if let Some(next) = rest.strip_prefix("*/") {
                    depth -= 1;
                    rest = next;
                } else {
                    let ch = rest.chars().next().ok_or("unclosed comment")?;
                    rest = &rest[ch.len_utf8()..];
                }
            }
            s = rest;
            continue;
        }
        let literal = s.strip_prefix(['b', 'c']).unwrap_or(s);
        if let Some(raw) = literal.strip_prefix('r') {
            let body = raw.trim_start_matches('#');
            if let Some(content) = body.strip_prefix('"') {
                let end = format!("\"{}", &raw[..raw.len() - body.len()]);
                let (_, rest) = content.split_once(&end).ok_or("unclosed raw string")?;
                tokens.push(&s[..s.len() - rest.len()]);
                s = rest;
                continue;
            }
        }
        let quoted_char = literal
            .strip_prefix('\'')
            .is_some_and(|tail| tail.starts_with('\\') || tail.chars().nth(1) == Some('\''));
        let len = if literal.starts_with('"') || quoted_char {
            let quote = literal.as_bytes()[0];
            let mut escaped = false;
            let end = literal.as_bytes()[1..]
                .iter()
                .position(|&b| {
                    if !escaped && b == quote {
                        return true;
                    }
                    escaped = !escaped && b == b'\\';
                    false
                })
                .ok_or("unclosed literal")?;
            s.len() - literal.len() + end + 2
        } else if first.is_alphanumeric() || first == '_' {
            s.find(|ch: char| !ch.is_alphanumeric() && ch != '_')
                .unwrap_or(s.len())
        } else {
            COMPOUND
                .iter()
                .find(|&&op| s.starts_with(op))
                .map_or(first.len_utf8(), |op| op.len())
        };
        tokens.push(&s[..len]);
        s = &s[len..];
    }
    Ok(tokens)
}

fn normalized(source: &str, controller: bool) -> Result<Vec<&str>, String> {
    let tokens = lex(source)?;
    let mut rest = tokens.as_slice();
    let mut out = Vec::new();
    while let Some((&token, tail)) = rest.split_first() {
        if (token == "use" && tail.first() != Some(&"<")) || rest.starts_with(&["pub", "use"]) {
            let end = rest.iter().position(|&t| t == ";").ok_or("unclosed use")?;
            rest = &rest[end + 1..];
        } else if controller && rest.starts_with(&["crate", "::", "transport", "::", "wire", "::"])
        {
            out.extend_from_slice(&rest[..2]);
            rest = &rest[6..];
        } else {
            out.push(token);
            rest = tail;
        }
    }
    Ok(out)
}

fn read(path: &Path) -> String {
    fs::read_to_string(path)
        .unwrap_or_else(|e| panic!("{}: {e}", path.display()))
        .replace("\r\n", "\n")
}

fn compare(dir: &Path, file: &str, origin: &str, expected: &str) -> Result<(), String> {
    let copy = read(&dir.join(file));
    let header = format!(
        "// Controller-side copy of arr-node-wire/src/{origin}; kept in sync by tests/v12_m3_wire_parity.rs."
    );
    assert_eq!(copy.lines().next(), Some(header.as_str()), "{file}");
    assert!(
        !copy.contains("capture_trace") && !copy.contains("test-hooks"),
        "{file}"
    );
    let node = normalized(expected, false)?;
    let core = normalized(&copy, true)?;
    for i in 0..node.len().max(core.len()) {
        assert_eq!(
            node.get(i),
            core.get(i),
            "{origin} vs transport/wire/{file}: first difference at token {}",
            i + 1
        );
    }
    Ok(())
}

#[test]
fn controller_matches_node_wire() -> Result<(), String> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let node = root.join("../arr-node-wire/src");
    let dir = root.join("src/transport/wire");
    assert!(
        fs::read(dir.join("wire.rs")).map_err(|e| e.to_string())?
            == fs::read(node.join("wire.rs")).map_err(|e| e.to_string())?,
        "wire.rs copies must be byte-identical"
    );
    compare(&dir, "tls.rs", "tls.rs", &read(&node.join("tls.rs")))?;
    let lib = read(&node.join("lib.rs")).replacen(
        "#[cfg(any(test, feature = \"test-hooks\"))]\npub mod capture_trace;",
        "",
        1,
    );
    let (helpers, git) = lib
        .split_once("pub mod git {")
        .ok_or("missing git module")?;
    compare(&dir, "mod.rs", "lib.rs", &format!("{helpers}pub mod git;"))?;

    // Only the node instruments the staged-context test. Keep its fixture,
    // rejection assertions and every Git implementation token in the comparison.
    let git = git
        .trim_end()
        .strip_suffix('}')
        .ok_or("unclosed git module")?;
    let hooks = [
        "let trace = crate::capture_trace::Trace::default();",
        "let git = Git(crate::capture_trace::Observed(&trace, git.0));",
        r#"trace.check("Git::capture: staged addition", (1, 1, 0));"#,
        r#"trace.check("Git::capture: staged rename", (1, 1, 0));"#,
    ];
    let git = git
        .lines()
        .filter(|line| !hooks.contains(&line.trim()))
        .collect::<Vec<_>>()
        .join("\n");
    compare(&dir, "git.rs", "lib.rs", &git)?;
    assert!(!dir.join("capture_trace.rs").exists());
    assert!(!read(&root.join("Cargo.toml")).contains("test-hooks"));
    Ok(())
}

#[test]
fn normalization_preserves_protocol_data_and_code() -> Result<(), String> {
    let node = normalized("use crate::{a, b}; crate::tls::protocol(b\"a b\")", false)?;
    let copy =
        "use crate::transport::wire::{\n a, b,\n}; crate::transport::wire::tls::protocol(b\"a b\")";
    assert_eq!(node, normalized(copy, true)?);
    for changed in [
        copy.replace("a b", "ab"),
        copy.replace("protocol", "exporter"),
    ] {
        assert_ne!(node, normalized(&changed, true)?);
    }
    assert_ne!(
        normalized(r##"r#"use x; crate::"#"##, false)?,
        normalized(r##"r#"use x; crate::transport::wire::"#"##, true)?
    );
    assert_ne!(normalized("a && b", false)?, normalized("a & &b", true)?);
    Ok(())
}

#[tokio::test]
async fn matched_wire_negotiates_v03_and_enforces_the_paired_floor(
) -> Result<(), Box<dyn std::error::Error>> {
    use arr_cnp::{
        crypto::Identity,
        node::{NodeFeatures, NodeInfo},
        rpc::{
            LEGACY_PROTOCOL_VERSION as V1, PROTOCOL_VERSION as V2, SANDBOX_PROTOCOL_VERSION as V3,
            SUPPORTED_PROTOCOLS,
        },
    };
    use arr_kernel::transport::wire::{
        load_identity, load_identity_bytes, tls,
        wire::{AuthStatus, Wire},
    };
    use arr_types::error::ErrorCode;
    use tokio::net::TcpListener;

    // The existing token comparator proves this handshake code is identical in the node copy.
    let dir = tempfile::tempdir()?;
    let controller = load_identity(&dir.path().join("controller"))?;
    let key = load_identity_bytes(&dir.path().join("node"))?;
    let node = Identity::from_pkcs8(&key)?;
    for (ceiling, floor, accepted) in [
        (V1, V1, true),
        (V2, V2, true),
        (V3, V2, true),
        (V3, V3, true),
        (V2, V3, false),
        (V1, V2, false),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let config = tls::server_config(key.clone())?;
        let info = NodeInfo {
            device_id: node.fingerprint(),
            pubkey: node.public_key(),
            display_name: "node".into(),
            os: "linux".into(),
            arch: "x86_64".into(),
            protocol_version: ceiling.into(),
            protocols: SUPPORTED_PROTOCOLS.iter().map(|p| (*p).into()).collect(),
            capabilities: NodeFeatures {
                drivers: vec![],
                workspace_write: false,
                max_concurrent: 1,
            },
        };
        let (client, server) = tokio::join!(
            Wire::connect_with_minimum(
                listener.local_addr()?,
                &controller,
                Some(&info.device_id),
                floor
            ),
            async {
                let (socket, _) = listener.accept().await?;
                let (mut wire, peer) = Wire::accept(socket, config, &info).await?;
                wire.writer.send(&AuthStatus { paired: true }).await?;
                Ok::<_, Box<dyn std::error::Error>>((wire, peer))
            },
        );
        if accepted {
            let (wire, peer) = client?;
            let (other_wire, other_peer) = server?;
            assert_eq!(wire.protocol(), ceiling);
            assert_eq!(other_wire.protocol(), ceiling);
            assert_eq!(peer.transcript, other_peer.transcript);
        } else {
            assert_eq!(
                client.err().map(|e| e.code),
                Some(ErrorCode::CnpVersionUnsupported)
            );
        }
    }
    Ok(())
}
