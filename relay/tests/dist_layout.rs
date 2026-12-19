#![forbid(unsafe_code)]

use std::{collections::BTreeSet, process::Command};

const DOCKERFILE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/Dockerfile"));
const IGNORE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/.dockerignore"));
const README: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/README.md"));

#[test]
fn distribution_is_locked_minimal_and_nonroot() {
    let lines: Vec<_> = DOCKERFILE.lines().collect();
    let images: Vec<_> = lines
        .iter()
        .filter_map(|line| line.strip_prefix("FROM "))
        .collect();
    assert_eq!(images.len(), 2);
    assert!(images[0].starts_with("rust:1.94.1-slim-trixie@"));
    assert!(images[1].starts_with("gcr.io/distroless/cc-debian13:nonroot@"));
    for line in images {
        let reference = line.split_whitespace().next().unwrap();
        let (_, digest) = reference.split_once("@sha256:").unwrap();
        assert_eq!(digest.len(), 64);
        assert!(digest.bytes().all(|b| b.is_ascii_hexdigit()));
        assert!(!reference.contains(":latest"));
    }
    assert!(lines.contains(&"RUN cargo build --locked --release"));
    assert!(lines.contains(&"USER 65532:65532"));
    assert!(lines.contains(&"EXPOSE 8787"));
    assert!(lines.contains(&r#"ENTRYPOINT ["/usr/local/bin/kordox-relay"]"#));
    assert!(lines.contains(&r#"CMD ["--listen", "0.0.0.0:8787"]"#));
    assert!(lines.contains(&r#"HEALTHCHECK --interval=5s --timeout=3s --start-period=2s --retries=3 CMD ["/usr/local/bin/kordox-relay", "--probe", "127.0.0.1:8787"]"#));
    assert_eq!(
        IGNORE.lines().collect::<Vec<_>>(),
        ["**", "!Cargo.toml", "!Cargo.lock", "!src/", "!src/**"]
    );
    assert!(!lines.iter().any(|line| line.starts_with("ENV ")));
}

#[test]
fn documented_flags_match_the_shipped_cli() {
    let output = Command::new(env!("CARGO_BIN_EXE_kordox-relay"))
        .arg("--help")
        .output()
        .unwrap();
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
    let help = std::str::from_utf8(&output.stdout).unwrap();
    assert!(help.starts_with(
        "Usage: kordox-relay [--listen ADDR] [--max-mailboxes N] [--max-queued-bytes N]"
    ));
    let from_help: BTreeSet<_> = help
        .split_whitespace()
        .filter_map(|word| {
            let word = word.trim_start_matches('[');
            word.starts_with("--").then_some(word)
        })
        .collect();
    let from_readme: BTreeSet<_> = README
        .lines()
        .filter_map(|line| {
            line.strip_prefix("| `--").map(|_| {
                line.split_whitespace()
                    .nth(1)
                    .unwrap()
                    .trim_start_matches('`')
            })
        })
        .collect();
    assert_eq!(from_readme, from_help);
    assert!(README.contains("wss://relay.example.com"));
    for line in README.lines().filter(|line| line.contains("://")) {
        for word in line.split_whitespace().filter(|word| word.contains("://")) {
            assert!(
                word.contains("://relay.example.com")
                    || word.contains("://localhost")
                    || word == "http://127.0.0.1:8787;"
            );
        }
    }
}
