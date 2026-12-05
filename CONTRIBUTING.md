# Contributing to Kordox

Follow the [quickstart](README.md) and use a branch for your change. Keep a pull request focused and include the behavior it changes, how you verified it, and any compatibility implications for CNP or stored data. Include the confirmation from the [Contributor License Agreement](CLA.md).

## Local verification

Install JavaScript dependencies with `npm ci` and prime the Rust dependency cache with `cargo fetch --locked`. Run the gates below from the repository root. Set `CARGO_NET_OFFLINE=true` in your shell for an offline Rust run after caching.

```sh
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
npm run lint:secrets
npm run typecheck
npm run lint
```

In the internal workspace that includes Sync Console, also run `cargo test --locked --manifest-path sidecars/sync-console/Cargo.toml`.

## Sharing diagnostics

Use synthetic data in fixtures and redact user directories, project locations, private device addresses and credential material in shared reports. The secret scanner checks present, non-ignored UTF-8 files in the Git worktree and reports locations without echoing matching text. Replace machine-local screenshots and archives with scrubbed evidence before adding them to the public source. Report suspected credential exposure or security defects privately to the maintainers.

## Developer references

- [CNP v0.1](guides/CNP-v0.1.md) covers node and sidecar interoperability.
- [Third-party CLI drivers](guides/THIRD_PARTY_CLI.md) covers driver contracts and workflow bindings.
