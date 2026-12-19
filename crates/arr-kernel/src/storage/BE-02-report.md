# BE-02 delivery report

## Files

- `src-tauri/migrations/0001_init.sql`
- `src-tauri/src/storage/{mod.rs,db.rs,recovery.rs}`
- `src-tauri/src/storage/repo/{mod.rs,projects.rs,sessions.rs,turns.rs,spans.rs,transcripts.rs,tool_events.rs,artifacts.rs,audit_logs.rs,cli_probes.rs,settings.rs}`
- `src-tauri/src/ipc/commands/settings.rs`
- `src-tauri/tests/storage_integration.rs`
- `src-tauri/src/storage/BE-02-report.md`

No manifests, lockfiles, IPC contract files or frontend files changed. Cargo
ran offline. Full workspace verification ran in a temporary source copy
because the existing `export_bindings` test rewrites tracked bindings.

## Verification

`cargo fmt --all -- --check`: exit 0, no output.

`cargo clippy --workspace --all-targets -- -D warnings`:

```text
Finished `dev` profile [unoptimized + debuginfo] target(s) in 21.73s
```

`cargo test --workspace`: exit 0, 17 passed and 1 intentionally ignored.
Selected output:

```text
test storage::db::tests::storage_connections_use_required_pragmas_and_only_one_is_writable ... ok
test wal_foreign_keys_idempotent_migration_and_runner_check ... ok
test unknown_tool_metrics_are_sql_null_not_zero ... ok
test restart_interrupts_active_spans_and_recomputes_only_affected_sessions ... ok
test transcript_hash_uses_exact_stdout_bytes_and_transaction_rolls_back ... ok
test eight_producers_write_exactly_eight_thousand_rows ... ok
test settings_merge_persist_and_keep_unspecified_fields ... ok
test result: ok. 7 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 4.51s
```

`cargo test --release -p arrangement-studio storage_perf -- --ignored --nocapture`:

```text
Finished `release` profile [optimized] target(s) in 6m 35s
running 1 test
storage_perf: 100000 transcript rows written in 914.759ms
test storage_perf ... ok
test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 7 filtered out; finished in 1.05s
```

The 2 s gate measures the actor write and transaction commit, excluding
fixture construction and the independent post-write SQL count.

## Integration notes

- Initialize `Storage` once at app startup and clone the handle for services.
  Startup recovery and session status recalculation share one immediate
  transaction. Active spans take precedence in the session status; otherwise
  the latest queued span determines its status.
- `TranscriptEntry::from_raw` accepts exact runner bytes. The display text
  strips LF and preserves CR. With no newline flag in the frozen schema,
  `raw_bytes` also stores valid UTF-8 lines that lacked a terminal LF, not
  just lossy lines. A NULL blob means the original bytes were text plus LF.
- Append pending transcript batches before calling `finish_span`. It stores
  the stdout hash and the terminal/session status atomically; later appends
  to a terminal span are rejected. Restart recovery does not contact or
  replay any remote task.
- Recovery tests reopen a database with active span rows. They do not
  simulate physical power loss.
