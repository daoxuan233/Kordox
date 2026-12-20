#![cfg(feature = "mod-drivers")]
#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "support/exec.rs"]
mod exec;

#[path = "../../crates/arr-kernel/tests/support/policy.rs"]
mod policy_fixture;
use policy_fixture::PolicyFixture as _;

#[path = "../../tools/test_support/mod.rs"]
mod test_support;
use test_support::AssertValue as _;

use arrangement_studio::{
    aliases::model::{AliasConfig, PromptMode},
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{
        AuditLogQueryReq, Effort, NodeStatus, PolicyPresetId, PolicyUpdateReq, Role, RunStartReq,
        RunStartRes, RunTarget, SpanState, SpanView, TranscriptStream,
    },
    paths::AppPaths,
    runner::{
        self,
        contract::{
            AbortReason, AgentEvent, AgentEventStream, AgentInvokeRequest, AgentRunner,
            ExecutionHandle, ParserId, RunnerEvent, RunnerSet,
        },
    },
    runs::{RunEvent, RunService},
    storage::{repo::spans::SpanRecord, Storage},
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
use tokio::{
    sync::mpsc,
    time::{sleep, timeout, Instant},
};

struct Binary {
    _dir: tempfile::TempDir,
    path: PathBuf,
}
fn binary() -> Arc<Binary> {
    static SHARED: Mutex<Weak<Binary>> = Mutex::new(Weak::new());
    let mut lock = SHARED.lock().assert_value();
    if let Some(b) = lock.upgrade() {
        return b;
    }
    let dir = tempfile::tempdir().assert_value();
    let path = dir
        .path()
        .join(format!("fake-cli{}", env::consts::EXE_SUFFIX));
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tools/fake-cli/src/main.rs");
    assert!(
        Command::new(env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
            .args(["--edition=2021", "--crate-name", "fake_cli", "-o"])
            .arg(&path)
            .arg(source)
            .status()
            .assert_value()
            .success()
    );
    let b = Arc::new(Binary { _dir: dir, path });
    *lock = Arc::downgrade(&b);
    b
}

struct TestRun {
    _dir: tempfile::TempDir,
    paths: AppPaths,
    project: PathBuf,
    session: String,
    base: PathBuf,
    config: AliasConfig,
    db: Storage,
    service: RunService,
    runners: RunnerSet,
    events: mpsc::UnboundedReceiver<RunEvent>,
}
impl TestRun {
    async fn new(live: bool) -> Self {
        let dir = tempfile::tempdir().assert_value();
        let root = dunce::canonicalize(dir.path()).assert_value();
        let project = root.join("source");
        fs::create_dir(&project).assert_value();
        let base = if live {
            env::temp_dir().join("arrangement-studio")
        } else {
            root.join("arrangement-studio")
        };
        let paths = AppPaths {
            data_dir: root.join("data"),
            db_path: root.join("data/test.db"),
            log_dir: root.clone(),
            config_dir: root.clone(),
            aliases_path: root.join("aliases.json"),
            temp_dir: base.clone(),
            sandbox_work_dir: root.join("data/sandbox-work"),
        };
        let db = Storage::init(&paths).assert_value();
        let project_id = db
            .create_project("test".into(), project.to_str().assert_value().into())
            .await
            .assert_value()
            .id;
        let session = db
            .create_session(&project_id, "test".into())
            .await
            .assert_value()
            .id;
        let (tx, events) = mpsc::unbounded_channel();
        let service = RunService::new(&paths, move |e| {
            let _ = tx.send(e);
        });
        Self {
            _dir: dir,
            paths,
            project,
            session,
            base,
            config: serde_json::from_str(include_str!("../../config/model-aliases.json"))
                .assert_value(),
            db,
            service,
            runners: runner::local_with_exec(exec::services()),
            events,
        }
    }
    fn fake(&mut self, b: &Binary, args: &[&str], parser: ParserId, arg: bool) {
        self.fake_for("agy", b, args, parser, arg);
    }

    fn add_test_transport(&mut self) {
        let fixture: AliasConfig =
            serde_json::from_str(include_str!("fixtures/aliases/baseline-v2.0.json"))
                .assert_value();
        self.config
            .runners
            .extend(fixture.runners.into_iter().filter(|(id, _)| id != "local"));
        self.config
            .nodes
            .extend(fixture.nodes.into_iter().filter(|(id, _)| id != "local"));
        let second = self.config.nodes.get_mut("remote-b").assert_value();
        second.enabled = true;
        second.agents.push("claude".into());
        let role = self.config.roles.get_mut("claude").assert_value();
        role.nodes = fixture.roles["claude"].nodes.clone();
        role.default.node = "remote-a".into();
    }

    fn fake_for(&mut self, name: &str, b: &Binary, args: &[&str], parser: ParserId, arg: bool) {
        // Use an unpinned executable id so readonly_launch_allowed does not reject
        // fake-cli flags against the bundled driver's pinned read-only template.
        let id = format!("fake-{name}");
        let mut exe = self.config.executables.get(name).assert_value().clone();
        exe.command = Some(b.path.to_str().assert_value().into());
        exe.env.inherit = false;
        exe.profiles.clear();
        let invoke = exe.invoke.as_mut().assert_value();
        invoke.base_args = args.iter().map(|s| (*s).into()).collect();
        invoke.effort_args.clear();
        invoke.prompt.mode = if arg {
            PromptMode::Arg
        } else {
            PromptMode::Stdin
        };
        invoke.prompt.arg_marker = arg.then(|| "--marker".into());
        invoke.parser = parser;
        self.config.executables.insert(id.clone(), exe);
        for alias in self.config.aliases.values_mut() {
            if alias.executable == name {
                alias.executable = id.clone();
            }
        }
    }

    async fn second_session(&self) -> String {
        let root = self.project.with_file_name("other-project");
        fs::create_dir(&root).assert_value();
        let p = self
            .db
            .create_project("other".into(), root.to_str().assert_value().into())
            .await
            .assert_value();
        self.db
            .create_session(&p.id, "other".into())
            .await
            .assert_value()
            .id
    }
    fn req(&self, prompt: &str, refs: &[&str]) -> RunStartReq {
        RunStartReq {
            confirm: None,
            session_id: self.session.clone(),
            prompt: prompt.into(),
            refs: refs.iter().map(|s| (*s).into()).collect(),
            target: RunTarget {
                role: Role::Controller,
                alias: Some("hydrogen".into()),
                effort: Some(Effort::Low),
                node: None,
            },
        }
    }
    async fn start(&self, req: RunStartReq) -> Result<RunStartRes, AppError> {
        self.service
            .start(&self.db, Arc::new(self.config.clone()), &self.runners, req)
            .await
    }

    async fn cancel(&self, id: &str) -> SpanRecord {
        timeout(Duration::from_secs(8), self.service.cancel(&self.db, id))
            .await
            .assert_value()
            .assert_value();
        let span = self.db.get_span(id).await.assert_value().assert_value();
        assert_eq!(span.view.state, SpanState::Interrupted);
        assert_eq!(span.view.error_code.as_deref(), Some("CANCELLED_BY_USER"));
        assert!(!self.base.join(id).exists(), "workspace survived cancel");
        span
    }

    async fn wait_for(&self, id: &str, matches: impl Fn(&SpanRecord) -> bool) -> SpanRecord {
        timeout(Duration::from_secs(12), async {
            loop {
                let span = self.db.get_span(id).await.assert_value().assert_value();
                if matches(&span) {
                    return span;
                }
                sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .assert_value()
    }
    async fn end(&mut self, id: &str) -> (SpanView, Vec<RunEvent>) {
        tokio::time::timeout(Duration::from_secs(115), async {
            let mut events = Vec::new();
            let mut terminal = None;
            loop {
                let event = self.events.recv().await.assert_value();
                match &event {
                    RunEvent::Error(e) => panic!("Unexpected application error: {e}"),
                    RunEvent::Span(s) if s.id == id && s.ended_at.is_some() => {
                        let stored = self.db.get_span(id).await.assert_value().assert_value();
                        assert_eq!(stored.view.state, s.state);
                        let turn = self
                            .db
                            .get_turn(&s.turn_id)
                            .await
                            .assert_value()
                            .assert_value();
                        assert_eq!(turn.reply_span_id.as_deref(), Some(id));
                        assert_eq!(turn.reply_text, s.final_text);
                        assert!(
                            !self.base.join(id).exists(),
                            "workspace not cleaned at terminal event"
                        );
                        terminal = Some(s.as_ref().clone());
                    }
                    RunEvent::Session(session) if terminal.is_some() => {
                        assert_eq!(session.active_span_count, 0);
                        return (terminal.assert_value(), events);
                    }
                    _ => (),
                }
                events.push(event);
            }
        })
        .await
        .assert_value()
    }

    async fn meta(&self, id: &str) -> Value {
        let page = self.db.transcript_page(id, None, 1).await.assert_value();
        assert_eq!(page.lines[0].stream, TranscriptStream::Meta);
        serde_json::from_str(&page.lines[0].text).assert_value()
    }
}

#[tokio::test]
async fn replay_archives_both_streams_and_commits_turn_and_usage() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    let fixture = include_str!("fixtures/streams/agy/1.5.16/write-tool.stdout.jsonl")
        .replace("<WRITE_CANARY>", "replay.ndjson");
    fs::write(h.project.join("replay.ndjson"), &fixture).assert_value();
    h.fake(
        &b,
        &["--emit", "replay.ndjson", "--stderr-bytes", "ff0a"],
        ParserId::AgyStreamJson,
        false,
    );
    let run = h
        .start(h.req("private prompt", &["replay.ndjson"]))
        .await
        .assert_value();
    let (s, events) = h.end(&run.span_id).await;
    assert_eq!(s.state, SpanState::Done);
    assert!(s.parser_caps.usage && s.parser_caps.file);
    assert_eq!(
        s.transcript_sha256,
        Some(hex::encode(Sha256::digest(fixture.as_bytes())))
    );
    let page = h.db.transcript_page(&s.id, None, 2000).await.assert_value();
    assert_eq!(page.lines.len(), fixture.lines().count() + 2);
    assert!(page
        .lines
        .iter()
        .any(|line| line.stream == TranscriptStream::Stderr && line.lossy));
    let mut kinds = Vec::new();
    for event in events {
        if let RunEvent::Agent(a) = event {
            let raw = &page.lines[a.source_seq as usize];
            assert_eq!(a.source_seq, raw.seq);
            kinds.push(
                serde_json::to_value(a.event).assert_value()["kind"]
                    .as_str()
                    .assert_value()
                    .to_owned(),
            );
        }
    }
    for kind in [
        "sessionStarted",
        "toolCall",
        "toolResult",
        "textDelta",
        "usage",
        "result",
    ] {
        assert!(kinds.iter().any(|k| k == kind));
    }
    let tools = h.db.list_tool_events(&s.id).await.assert_value();
    assert_eq!(tools.len(), 2);
    let call = &tools
        .iter()
        .find(|r| r.event.title == "write_file")
        .assert_value()
        .event;
    assert_eq!(call.target.as_deref(), Some("replay.ndjson"));
    let d: Value = serde_json::from_str(call.detail_text.as_deref().assert_value()).assert_value();
    assert!(d["ok"].is_null());
    assert_eq!(d["callId"], "2");
    assert_eq!(
        tools
            .iter()
            .find(|r| r.event.title == "Usage")
            .assert_value()
            .event
            .tokens_in,
        Some(20386)
    );
    assert_eq!(
        h.db.list_audit_logs(Some(&s.id), 10)
            .await
            .assert_value()
            .len(),
        1
    );
    for limit in [0, 2001] {
        assert_eq!(
            h.db.transcript_page(&s.id, None, limit)
                .await
                .err()
                .assert_value()
                .code,
            ErrorCode::InvalidArgument
        );
    }
    let first = h.db.transcript_page(&s.id, None, 1).await.assert_value();
    assert!(!first.eof && first.last_seq == 0);
    let rest =
        h.db.transcript_page(&s.id, Some(first.last_seq), 2000)
            .await
            .assert_value();
    assert!(rest.eof && rest.lines[0].seq == 1 && rest.last_seq == s.transcript_lines - 1);
}

#[tokio::test]
async fn stdin_128k_and_oversize_zero_span() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    h.fake(&b, &["--read-stdin-until-eof"], ParserId::PlainText, false);
    let cap = 128 * 1024;
    let prompt = "x".repeat(cap - "[本轮请求]\n\n[引用文件]\n".len());
    h.config.limits.max_prompt_bytes = 0;
    assert_eq!(
        h.start(h.req("q", &[])).await.err().assert_value().code,
        ErrorCode::PromptTooLarge
    );
    assert!(h.db.list_turns(&h.session).await.assert_value().is_empty());
    assert!(h.db.list_spans(&h.session).await.assert_value().is_empty());

    h.config.limits.max_prompt_bytes = cap as u64;
    h.config.limits.history_max_turns = 0;
    for (input, prefix) in [
        (
            format!("{prompt}y"),
            format!("[FileRef: prompt.txt]\nInline bytes: {cap}\n"),
        ),
        (prompt, String::new()),
    ] {
        let run = h.start(h.req(&input, &[])).await.assert_value();
        let (s, _) = h.end(&run.span_id).await;
        assert_eq!(s.state, SpanState::Done);
        let received: Value =
            serde_json::from_str(s.final_text.as_deref().assert_value()).assert_value();
        let meta = h.meta(&s.id).await;
        assert_eq!(
            meta["program"],
            serde_json::json!(dunce::canonicalize(&b.path).assert_value())
        );
        assert_eq!(
            meta["programKind"],
            if cfg!(windows) { "exe" } else { "other" }
        );
        let expected = format!("{prefix}[本轮请求]\n{input}\n[引用文件]\n");
        let sha = hex::encode(Sha256::digest(&expected));
        assert_eq!(received["bytes"], expected.len());
        assert_eq!(received["sha256"], sha);
        assert_eq!(meta["promptSha256"], sha);
        assert_eq!(meta["promptBytes"], expected.len());
    }
}

#[tokio::test]
async fn history_retains_selected_turns_across_budget_overflow() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    h.fake(&b, &["--read-stdin-until-eof"], ParserId::PlainText, true);
    let mut ids = Vec::new();
    let mut entries = Vec::new();
    for i in 0..8 {
        let r = h
            .start(h.req(&format!("private-{i}"), &[]))
            .await
            .assert_value();
        let (s, _) = h.end(&r.span_id).await;
        assert_eq!(s.state, SpanState::Done);
        let meta = h.meta(&s.id).await;
        assert_eq!(
            meta["historyTurnIds"],
            serde_json::json!(ids
                .iter()
                .skip(ids.len().saturating_sub(6))
                .collect::<Vec<_>>())
        );
        assert_eq!(meta["historyBytes"].as_u64().assert_value() > 0, i != 0);
        assert!(!meta.to_string().contains("private-"));
        ids.push(r.turn_id);
        entries.push(format!(
            "用户：private-{i}\n助手：{}\n",
            s.final_text.assert_value()
        ));
    }

    // Echo the span file from work/ before cleanup. Overflow the combined
    // budget first, then only the history allowance.
    h.fake(&b, &["--emit", "../prompt.txt"], ParserId::PlainText, true);
    for (input, budget, allowance, inline) in [
        ("z".repeat(24 * 1024 - 250), 24 * 1024, 12 * 1024, 24 * 1024),
        ("one".to_owned(), 128 * 1024, 1, 1),
    ] {
        h.config.limits.max_prompt_bytes = budget;
        h.config.limits.history_max_bytes = allowance;
        let r = h.start(h.req(&input, &[])).await.assert_value();
        let (s, _) = h.end(&r.span_id).await;
        assert_eq!(s.state, SpanState::Done);
        let meta = h.meta(&r.span_id).await;
        let kept = meta["historyTurnIds"].as_array().assert_value();
        let first = ids.len() - 6;
        assert_eq!(kept.len(), 6);
        assert_eq!(*kept.last().assert_value(), *ids.last().assert_value());
        assert_eq!(meta["historyTurnIds"], serde_json::json!(&ids[first..]));
        let history = entries[first..].concat();
        assert_eq!(meta["historyBytes"], history.len());
        let expected = format!(
            "[FileRef: prompt.txt]\nInline bytes: {inline}\n[历史对话]\n{history}[本轮请求]\n{input}\n[引用文件]\n"
        );
        let sha = hex::encode(Sha256::digest(&expected));
        assert_eq!(meta["promptBytes"], expected.len());
        assert_eq!(meta["promptSha256"], sha);
        assert_eq!(s.transcript_sha256, Some(sha));
        ids.push(r.turn_id);
        entries.push(format!(
            "用户：{input}\n助手：{}\n",
            s.final_text.assert_value()
        ));
    }
}

#[tokio::test]
async fn references_are_bounded_isolated_readonly_and_checked_after_exit() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    h.fake(&b, &["--sleep", "0.8"], ParserId::PlainText, false);
    let rel = "deep/input.bin";
    fs::create_dir(h.project.join("deep")).assert_value();
    fs::write(h.project.join(rel), [0xff, 0, 1]).assert_value();
    for bad in [
        "../secret",
        "C:evil",
        r"\\server\share",
        "file:ads",
        "con.txt",
        "aux",
        "/outside",
    ] {
        assert_eq!(
            h.start(h.req("q", &[bad])).await.err().assert_value().code,
            ErrorCode::PathOutsideProject
        );
    }
    assert!(h.start(h.req("q", &["missing"])).await.is_err());
    assert!(h.start(h.req("q", &[rel; 33])).await.is_err());
    fs::write(h.project.join("large"), vec![0; 2 * 1024 * 1024 + 1]).assert_value();
    assert_eq!(
        h.start(h.req("q", &["large"]))
            .await
            .err()
            .assert_value()
            .code,
        ErrorCode::FileTooLarge
    );
    assert!(h.db.list_spans(&h.session).await.assert_value().is_empty());
    let run = h
        .start(h.req("quoted \"test\"\nnext", &[rel]))
        .await
        .assert_value();
    let span_dir = h.base.join(&run.span_id);
    let copied = span_dir.join("work").join(rel);
    let assembled = fs::read_to_string(span_dir.join("prompt.txt")).assert_value();
    assert!(!span_dir.join("work/prompt.txt").exists());
    assert!(assembled.contains(rel) && !assembled.contains(h.project.to_str().assert_value()));
    assert_eq!(fs::read(&copied).assert_value(), [0xff, 0, 1]);
    assert!(copied.metadata().assert_value().permissions().readonly());
    let meta = h.meta(&run.span_id).await;
    assert_eq!(
        meta["refs"][0]["sha256"],
        hex::encode(Sha256::digest([0xff, 0, 1]))
    );
    assert!(!meta.to_string().contains("quoted"));
    #[cfg(windows)]
    {
        let perms = h.project.join(rel).metadata().assert_value().permissions();
        fs::set_permissions(&copied, perms).assert_value();
    }
    fs::remove_file(&copied).assert_value();
    fs::write(&copied, [1]).assert_value();
    h.end(&run.span_id).await;
    assert_eq!(fs::read(h.project.join(rel)).assert_value(), [0xff, 0, 1]);
    let audit =
        h.db.list_audit_logs(Some(&run.span_id), 10)
            .await
            .assert_value();
    assert!(audit
        .iter()
        .any(|r| r.entry.payload.as_ref().assert_value()["changed"][0] == rel));
}

#[tokio::test]
async fn hints_timeout_cancel_and_nonzero_beat_fallback_result() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    for (args, timeout, cancel, expected) in [
        (vec!["--exit-code", "7"], 10, false, "PROCESS_EXIT_NONZERO"),
        (
            vec![
                "--stderr-bytes",
                "4641494c45445f505245434f4e444954494f4e",
                "--exit-code",
                "7",
            ],
            10,
            false,
            "AGY_PROXY_PRECONDITION",
        ),
        (
            vec![
                "--stderr-bytes",
                "4641494c45445f505245434f4e444954494f4e",
                "--sleep",
                "3",
            ],
            1,
            false,
            "PROCESS_TIMEOUT",
        ),
        (
            vec![
                "--stderr-bytes",
                "4641494c45445f505245434f4e444954494f4e",
                "--sleep",
                "3",
            ],
            10,
            true,
            "CANCELLED_BY_USER",
        ),
    ] {
        h.fake(&b, &args, ParserId::PlainText, false);
        h.config
            .executables
            .get_mut("fake-agy")
            .assert_value()
            .timeout_sec = Some(timeout);
        let run = h.start(h.req("x", &[])).await.assert_value();
        if cancel {
            h.cancel(&run.span_id).await;
        }
        let (s, _) = h.end(&run.span_id).await;
        assert_eq!(s.error_code.as_deref(), Some(expected));
        assert_eq!(
            s.state,
            if cancel {
                SpanState::Interrupted
            } else {
                SpanState::Failed
            }
        );
        if expected == "AGY_PROXY_PRECONDITION" {
            assert_eq!(
                s.error_message.as_deref(),
                Some(
                    h.config.executables["fake-agy"].error_hints[0]
                        .hint
                        .as_str()
                )
            );
        }
    }
}

#[tokio::test]
async fn parsed_error_uses_the_hint_from_the_invocation_snapshot() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    let line =
        r#"{"event":"result","result":{"status":"FAILURE","error":"rpc: FAILED_PRECONDITION"}}"#;
    fs::write(h.project.join("error.jsonl"), format!("{line}\n")).assert_value();
    h.fake(
        &b,
        &["--emit", "error.jsonl"],
        ParserId::AgyStreamJson,
        false,
    );
    let hint = "Configured proxy hint for this run";
    h.config
        .executables
        .get_mut("fake-agy")
        .assert_value()
        .error_hints[0]
        .hint = hint.into();
    let run = h.start(h.req("q", &["error.jsonl"])).await.assert_value();
    let (span, events) = h.end(&run.span_id).await;
    assert_eq!(span.state, SpanState::Failed);
    assert_eq!(span.error_code.as_deref(), Some("AGY_PROXY_PRECONDITION"));
    assert_eq!(span.error_message.as_deref(), Some(hint));
    assert!(events.iter().any(|e| matches!(e, RunEvent::Agent(a)
        if matches!(&a.event, AgentEvent::Error { code, message, .. }
            if code == "AGY_PROXY_PRECONDITION" && message == hint))));
    let page =
        h.db.transcript_page(&span.id, Some(0), 5)
            .await
            .assert_value();
    assert_eq!(page.lines[0].text, line);
}

#[tokio::test]
async fn guard_stops_a_live_local_process_and_keeps_workspace_and_raw_archive() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    // The fake CLI emits the instruction as telemetry; it never executes it.
    let fixture = concat!(
        "{\"type\":\"turn.started\"}\n",
        "{\"type\":\"item.started\",\"item\":{\"type\":\"command_execution\",\"id\":\"risk\",",
        "\"command\":\"git push --force synthetic-secret\"}}\n",
    );
    fs::write(h.project.join("guard.jsonl"), fixture).assert_value();
    h.fake(
        &b,
        &["--emit", "guard.jsonl", "--rate", "2", "--sleep", "30"],
        ParserId::CodexExecJson,
        false,
    );
    let id = h
        .start(h.req("synthetic-prompt", &["guard.jsonl"]))
        .await
        .assert_value()
        .span_id;
    let span = h.wait_for(&id, |s| s.view.ended_at.is_some()).await.view;
    assert_eq!(span.state, SpanState::Failed);
    assert_eq!(
        span.error_code.as_deref(),
        Some("INTERRUPT_GUARD_TRIGGERED")
    );
    assert!(span.error_message.assert_value().contains("Git"));
    assert_eq!(
        fs::read_to_string(h.base.join(&id).join("work/guard.jsonl")).assert_value(),
        fixture
    );
    assert!(!h.base.join(&id).join("prompt.txt").exists());
    let audit =
        h.db.query_audit_logs(AuditLogQueryReq {
            subject_id: Some(id.clone()),
            actor: Some("guard".into()),
            ..Default::default()
        })
        .await
        .assert_value();
    assert_eq!(audit.total, 1);
    let payload = audit.items[0].payload.as_ref().assert_value();
    assert_eq!(payload["rule"], "git_destructive");
    assert!(!payload.to_string().contains("synthetic-secret"));
    assert_eq!(
        h.db.transcript_page(&id, None, 10)
            .await
            .assert_value()
            .lines
            .len(),
        3
    );
}

#[cfg(windows)]
fn marked_pids(system: &mut sysinfo::System, marker: &str) -> Vec<sysinfo::Pid> {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, UpdateKind};
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    let candidates: Vec<_> = system
        .processes()
        .iter()
        .filter_map(|(&pid, p)| p.name().eq_ignore_ascii_case("fake-cli.exe").then_some(pid))
        .collect();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&candidates),
        true,
        ProcessRefreshKind::nothing().with_cmd(UpdateKind::OnlyIfNotSet),
    );
    candidates
        .into_iter()
        .filter(|&pid| {
            system.process(pid).is_some_and(|p| {
                p.cmd()
                    .windows(2)
                    .any(|args| args[0] == "--marker" && args[1] == std::ffi::OsStr::new(marker))
            })
        })
        .collect()
}

#[tokio::test]
async fn cancel_archives_all_written_lines_and_reaps_the_process_tree() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    let mut output = b"stdout\r\n".repeat(16384);
    output.extend_from_slice(b"\xffunterminated");
    fs::write(h.project.join("cancel.log"), &output).assert_value();
    // fake-cli writes stderr only after stdout has been fully written. Its
    // unterminated stdout tail cannot be read until cancellation closes the pipe.
    let args = [
        "--emit",
        "cancel.log",
        "--stderr-bytes",
        "72656164790a",
        "--sleep",
        "30",
    ];
    #[cfg(windows)]
    let marker = new_id();
    #[cfg(windows)]
    let args = [
        args.as_slice(),
        &[
            "--spawn-children",
            "1",
            "--tree-depth",
            "3",
            "--marker",
            &marker,
        ],
    ]
    .concat();
    h.fake(&b, &args, ParserId::AgyStreamJson, false);
    let run = h.start(h.req("q", &["cancel.log"])).await.assert_value();
    #[cfg(windows)]
    let mut system = sysinfo::System::new();
    #[cfg(windows)]
    let tree = timeout(Duration::from_secs(8), async {
        loop {
            let pids = marked_pids(&mut system, &marker);
            if pids.len() == 4 {
                break pids;
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .assert_value();
    timeout(Duration::from_secs(12), async {
        let mut cursor = Some(0);
        loop {
            let page =
                h.db.transcript_page(&run.span_id, cursor, 2000)
                    .await
                    .assert_value();
            if page
                .lines
                .iter()
                .any(|l| l.stream == TranscriptStream::Stderr && l.text == "ready")
            {
                break;
            }
            cursor = Some(page.last_seq);
            if page.eof {
                sleep(Duration::from_millis(25)).await;
            }
        }
    })
    .await
    .assert_value();
    let before =
        h.db.get_span(&run.span_id)
            .await
            .assert_value()
            .assert_value()
            .view;
    assert_eq!(before.state, SpanState::Running);
    assert!(
        before.transcript_lines < 16387,
        "an open stdout tail should still be pending"
    );
    let cancelled = h.cancel(&run.span_id).await.view;
    assert_eq!(cancelled.transcript_lines, 16387);
    let sha = hex::encode(Sha256::digest(&output));
    assert_eq!(cancelled.transcript_sha256.as_deref(), Some(sha.as_str()));
    assert_eq!(
        h.db.recompute_transcript_sha(&run.span_id)
            .await
            .assert_value(),
        sha
    );
    #[cfg(windows)]
    {
        let left = marked_pids(&mut system, &marker);
        assert!(
            left.is_empty(),
            "live process tree after run_cancel: {left:?}"
        );
        assert!(tree.iter().all(|pid| system.process(*pid).is_none()));
        eprintln!(
            "BE07B cancellation: {} original PIDs, ZOMBIES=0",
            tree.len()
        );
    }
    assert_eq!(
        h.service
            .cancel(&h.db, &run.span_id)
            .await
            .err()
            .assert_value()
            .code,
        ErrorCode::RunNotActive
    );
    assert_eq!(
        h.service
            .cancel(&h.db, &new_id())
            .await
            .err()
            .assert_value()
            .code,
        ErrorCode::NotFound
    );
}

#[tokio::test]
async fn cancel_interrupts_an_ongoing_replay_and_keeps_its_ordered_prefix() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    let lines: String = (0..1000).map(|i| format!("{i:04}\n")).collect();
    fs::write(h.project.join("prefix"), &lines).assert_value();
    h.fake(
        &b,
        &["--emit", "prefix", "--rate", "20"],
        ParserId::AgyStreamJson,
        false,
    );
    let id = h
        .start(h.req("q", &["prefix"]))
        .await
        .assert_value()
        .span_id;
    h.wait_for(&id, |s| s.view.transcript_lines >= 5).await;
    let interrupted = h.cancel(&id).await.view;
    let page =
        h.db.transcript_page(&id, Some(0), 2000)
            .await
            .assert_value();
    assert!(page.eof);
    assert!((4..1000).contains(&page.lines.len()));
    assert_eq!(interrupted.transcript_lines, page.lines.len() as u64 + 1);
    for (archived, expected) in page.lines.iter().zip(lines.lines()) {
        assert_eq!(archived.stream, TranscriptStream::Stdout);
        assert_eq!(archived.text, expected);
    }
    let sha = h.db.recompute_transcript_sha(&id).await.assert_value();
    assert_eq!(interrupted.transcript_sha256.as_deref(), Some(sha.as_str()));
}

#[tokio::test]
async fn same_executable_queues_across_projects_and_aliases_without_blocking_other_keys() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    h.fake(&b, &["--sleep", "60"], ParserId::PlainText, false);
    h.fake_for("codex", &b, &["--sleep", "60"], ParserId::PlainText, false);
    h.config
        .executables
        .get_mut("fake-agy")
        .assert_value()
        .max_concurrent = Some(2);
    h.config
        .runners
        .get_mut("local")
        .assert_value()
        .max_concurrent = Some(1);
    let session2 = h.second_session().await;
    let mut other = h.req("other project", &[]);
    other.session_id = session2.clone();
    other.target.alias = Some("flash".into());
    let first = h.start(h.req("first", &[])).await.assert_value().span_id;
    let second = h.start(other.clone()).await.assert_value().span_id;
    let third = h.start(h.req("third", &[])).await.assert_value().span_id;
    let fourth = h.start(other.clone()).await.assert_value().span_id;
    let removed = h
        .start(h.req("drop from queue", &[]))
        .await
        .assert_value()
        .span_id;
    other.target = RunTarget {
        role: Role::Codex,
        alias: Some("sol".into()),
        effort: Some(Effort::High),
        node: None,
    };
    let codex = h.start(other).await.assert_value().span_id;
    for id in [&first, &second, &codex] {
        let s = h.db.get_span(id).await.assert_value().assert_value();
        assert_eq!(s.view.state, SpanState::Running);
        assert!(h.base.join(id).join("work").exists());
    }
    for id in [&third, &fourth, &removed] {
        let s = h.db.get_span(id).await.assert_value().assert_value();
        assert_eq!(s.view.state, SpanState::Queued);
        assert!(!h.base.join(id).exists());
        assert!(s.dispatched_at.is_none() && s.view.started_at.is_none());
    }
    let removed = h.cancel(&removed).await;
    assert!(removed.dispatched_at.is_none() && removed.view.started_at.is_none());
    assert_eq!(removed.view.transcript_lines, 0);
    h.cancel(&first).await;
    h.wait_for(&third, |s| s.view.state == SpanState::Running)
        .await;
    assert_eq!(
        h.db.get_span(&fourth)
            .await
            .assert_value()
            .assert_value()
            .view
            .state,
        SpanState::Queued
    );
    h.cancel(&second).await;
    h.wait_for(&fourth, |s| s.view.state == SpanState::Running)
        .await;
    for id in [&third, &fourth, &codex] {
        h.cancel(id).await;
    }
    assert_eq!(h.db.count_active_spans(None).await.assert_value(), 0);
}

#[derive(Default)]
struct HeldRemote {
    active: Mutex<HashMap<String, mpsc::Sender<Result<RunnerEvent, AppError>>>>,
    stops: Mutex<Vec<(String, AbortReason)>>,
}

#[async_trait::async_trait]
impl AgentRunner for HeldRemote {
    fn id(&self) -> &str {
        "test-remote"
    }

    async fn health_check(&self) -> Result<Vec<NodeStatus>, AppError> {
        Ok(Vec::new())
    }

    async fn invoke(&self, req: AgentInvokeRequest) -> Result<AgentEventStream, AppError> {
        let (tx, events) = mpsc::channel(1);
        self.active
            .lock()
            .assert_value()
            .insert(req.span_id.clone(), tx);
        Ok(AgentEventStream {
            cleanup: None,
            handle: ExecutionHandle {
                span_id: req.span_id,
            },
            events,
        })
    }

    async fn abort(&self, handle: &ExecutionHandle, reason: AbortReason) -> Result<(), AppError> {
        self.stops
            .lock()
            .assert_value()
            .push((handle.span_id.clone(), reason));
        let tx = self
            .active
            .lock()
            .assert_value()
            .remove(&handle.span_id)
            .assert_value();
        // Deliberately wait for a full channel to drain during abort. The late
        // bytes were already read by the runner before the stop request.
        for bytes in [b"buffered one\n".as_slice(), b"buffered two\n"] {
            tx.send(Ok(RunnerEvent::RawLine(
                arrangement_studio::runner::contract::RawLine {
                    stream: TranscriptStream::Stdout,
                    bytes: bytes.to_vec(),
                    received_at: arrangement_studio::clock::now_utc_ms(),
                },
            )))
            .await
            .assert_value();
        }
        Ok(())
    }
}

#[tokio::test]
async fn remote_slots_allow_both_nodes_and_only_user_cancel_passes_user_reason() {
    let mut h = TestRun::new(false).await;
    h.add_test_transport();
    let transport = h.config.runners.get_mut("test-remote").assert_value();
    transport.timeout_sec = Some(6);
    transport.max_concurrent = Some(1);
    let runner = Arc::new(HeldRemote::default());
    h.runners
        .register(runner.clone())
        .unwrap_or_else(|err| panic!("{err}"));
    let mut req = h.req("q", &[]);
    req.target = RunTarget {
        role: Role::Claude,
        alias: Some("opus".into()),
        effort: Some(Effort::High),
        node: Some("remote-a".into()),
    };
    let total = h.start(req.clone()).await.assert_value().span_id;
    req.target.node = Some("remote-b".into());
    let next = h.start(req.clone()).await.assert_value().span_id;
    h.wait_for(&next, |s| s.view.state == SpanState::Running)
        .await;
    assert_eq!(
        h.db.get_span(&total)
            .await
            .assert_value()
            .assert_value()
            .view
            .state,
        SpanState::Running
    );
    let cancelled = h.cancel(&next).await.view;
    assert_eq!(cancelled.transcript_lines, 3);

    let timed = h.wait_for(&total, |s| s.view.ended_at.is_some()).await.view;
    assert_eq!(timed.state, SpanState::Failed);
    assert_eq!(timed.error_code.as_deref(), Some("PROCESS_TIMEOUT"));
    assert!(timed.error_message.assert_value().contains("total"));
    assert_eq!(timed.transcript_lines, 3);
    h.service = h
        .service
        .clone()
        .with_idle_timeout(Duration::from_millis(500));
    let idle = h.start(req).await.assert_value().span_id;
    let timed = h.wait_for(&idle, |s| s.view.ended_at.is_some()).await.view;
    assert_eq!(timed.state, SpanState::Failed);
    assert_eq!(timed.error_code.as_deref(), Some("PROCESS_TIMEOUT"));
    assert!(timed.error_message.assert_value().contains("idle"));
    assert_eq!(
        *runner.stops.lock().assert_value(),
        [
            (next, AbortReason::UserCancel),
            (total, AbortReason::Timeout),
            (idle, AbortReason::Timeout),
        ]
    );
}

#[tokio::test]
async fn local_output_resets_idle_deadline_without_resetting_total_deadline() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    let output = b"line\n".repeat(35);
    fs::write(h.project.join("beats"), output).assert_value();
    h.fake(
        &b,
        &["--emit", "beats", "--rate", "10", "--sleep", "30"],
        ParserId::AgyStreamJson,
        false,
    );
    h.service = h.service.clone().with_idle_timeout(Duration::from_secs(2));
    h.config
        .executables
        .get_mut("fake-agy")
        .assert_value()
        .timeout_sec = Some(15);
    let id = h.start(h.req("q", &["beats"])).await.assert_value().span_id;
    let (span, _) = h.end(&id).await;
    assert_eq!(span.state, SpanState::Failed);
    assert_eq!(span.error_code.as_deref(), Some("PROCESS_TIMEOUT"));
    assert!(span.error_message.assert_value().contains("idle"));
    assert_eq!(span.transcript_lines, 36);

    fs::write(h.project.join("beats"), b"line\n".repeat(60)).assert_value();
    h.config
        .executables
        .get_mut("fake-agy")
        .assert_value()
        .timeout_sec = Some(2);
    let id = h.start(h.req("q", &["beats"])).await.assert_value().span_id;
    let (span, _) = h.end(&id).await;
    assert_eq!(span.state, SpanState::Failed);
    assert_eq!(span.error_code.as_deref(), Some("PROCESS_TIMEOUT"));
    assert!(span.error_message.assert_value().contains("total"));
    assert!((2..61).contains(&span.transcript_lines));
}

#[tokio::test]
async fn progress_is_throttled_and_a_quiet_stream_still_has_heartbeats() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    fs::write(h.project.join("beats"), b"line\n".repeat(45)).assert_value();
    h.fake(
        &b,
        &["--emit", "beats", "--rate", "30", "--sleep", "30"],
        ParserId::AgyStreamJson,
        false,
    );
    let id = h.start(h.req("q", &["beats"])).await.assert_value().span_id;
    let mut ticks = Vec::new();
    timeout(Duration::from_secs(10), async {
        loop {
            if let RunEvent::Transcript(tick) = h.events.recv().await.assert_value() {
                assert_eq!(tick.lines, tick.last_seq + 1);
                ticks.push(Instant::now());
                if tick.last_seq == 45 {
                    break;
                }
            }
        }
    })
    .await
    .assert_value();
    assert!(ticks.len() >= 2);
    assert!(ticks
        .windows(2)
        .all(|pair| pair[1] - pair[0] >= Duration::from_millis(950)));
    let last =
        h.db.get_span(&id)
            .await
            .assert_value()
            .assert_value()
            .last_heartbeat
            .assert_value();
    sleep(Duration::from_secs(1)).await;
    assert_eq!(
        h.db.get_span(&id)
            .await
            .assert_value()
            .assert_value()
            .last_heartbeat,
        Some(last)
    );
    let quiet = h
        .wait_for(&id, |s| s.last_heartbeat.is_some_and(|at| at > last))
        .await;
    assert_eq!(quiet.view.state, SpanState::Running);
    assert!(quiet.last_heartbeat.assert_value() - last >= 4900);
    assert!(
        h.events.try_recv().is_err(),
        "quiet heartbeats should not emit progress"
    );
    h.cancel(&id).await;
}

#[test]
fn restarting_storage_recovers_running_and_queued_spans_and_preserves_completed_sha() {
    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .assert_value()
    }
    let b = binary();
    let rt = runtime();
    let (_dir, paths, done, running, queued, sha) = rt.block_on(async {
        let mut h = TestRun::new(false).await;
        let output = b"complete stdout\r\n\xffunterminated";
        fs::write(h.project.join("complete"), output).assert_value();
        h.fake(&b, &["--emit", "complete"], ParserId::AgyStreamJson, false);
        let done = h
            .start(h.req("q", &["complete"]))
            .await
            .assert_value()
            .span_id;
        let (finished, _) = h.end(&done).await;
        let sha = hex::encode(Sha256::digest(output));
        assert_eq!(finished.state, SpanState::Done);
        assert_eq!(finished.transcript_sha256.as_deref(), Some(sha.as_str()));
        h.config
            .executables
            .get_mut("agy")
            .assert_value()
            .max_concurrent = Some(1);
        h.fake(
            &b,
            &["--read-stdin-until-eof", "--sleep", "30"],
            ParserId::AgyStreamJson,
            false,
        );
        let running = h.start(h.req("q", &[])).await.assert_value().span_id;
        let queued = h.start(h.req("q", &[])).await.assert_value().span_id;
        let active = h
            .wait_for(&running, |s| s.view.transcript_lines == 2)
            .await
            .view;
        assert_eq!(active.state, SpanState::Running);
        assert_eq!(
            h.db.get_span(&queued)
                .await
                .assert_value()
                .assert_value()
                .view
                .state,
            SpanState::Queued
        );
        (h._dir, h.paths, done, running, queued, sha)
    });
    // Drop the executor without a run_cancel or completion, then reopen the
    // actual database after the worker's Storage clones have been dropped.
    drop(rt);
    let db = Storage::init(&paths).assert_value();
    runtime().block_on(async {
        for id in [&running, &queued] {
            let recovered = db.get_span(id).await.assert_value().assert_value().view;
            assert_eq!(recovered.state, SpanState::Interrupted);
            assert_eq!(recovered.error_code.as_deref(), Some("APP_RESTARTED"));
            assert!(recovered.ended_at.is_some());
        }
        assert_eq!(
            db.get_span(&running)
                .await
                .assert_value()
                .assert_value()
                .view
                .transcript_lines,
            2
        );
        assert_eq!(db.count_active_spans(None).await.assert_value(), 0);
        let persisted = db.get_span(&done).await.assert_value().assert_value().view;
        assert_eq!(persisted.state, SpanState::Done);
        assert_eq!(persisted.transcript_sha256.as_deref(), Some(sha.as_str()));
        assert_eq!(db.recompute_transcript_sha(&done).await.assert_value(), sha);
    });
}

#[cfg(windows)]
fn peak_working_set() -> u64 {
    // The OS high-water mark catches brief peaks between samples. Measure the
    // isolated run-service process, not the CLI or concurrent test processes.
    let output = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command"])
        .arg(format!(
            "(Get-Process -Id {}).PeakWorkingSet64",
            std::process::id()
        ))
        .output()
        .assert_value();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout)
        .assert_value()
        .trim()
        .parse()
        .assert_value()
}

#[cfg(target_os = "linux")]
fn peak_working_set() -> u64 {
    let status = fs::read_to_string("/proc/self/status").assert_value();
    let kb = status
        .lines()
        .find_map(|line| line.strip_prefix("VmHWM:"))
        .assert_value()
        .split_whitespace()
        .next()
        .assert_value()
        .parse::<u64>()
        .assert_value();
    kb * 1024
}

#[cfg(any(windows, target_os = "linux"))]
#[tokio::test]
async fn flood_200k_lines_conserves_bytes_with_bounded_working_set() {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
    const ISOLATED: &str = "ARR_BE07B_FLOOD_CHILD";
    if env::var_os(ISOLATED).is_none() {
        let output = Command::new(env::current_exe().assert_value())
            .args([
                "--exact",
                "flood_200k_lines_conserves_bytes_with_bounded_working_set",
                "--nocapture",
            ])
            .env(ISOLATED, "1")
            .output()
            .assert_value();
        let stderr = String::from_utf8_lossy(&output.stderr);
        eprint!("{stderr}");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        assert!(stderr.contains("BE07B flood:"));
        return;
    }
    let mut h = TestRun::new(false).await;
    let b = binary();
    let line = b"012345678\n";
    let fixture = line.repeat(200_000);
    let sha = hex::encode(Sha256::digest(&fixture));
    fs::write(h.project.join("flood.log"), fixture).assert_value();
    h.fake(&b, &["--emit", "flood.log"], ParserId::PlainText, false);
    // Check each write, not just the average batch size inferred from rev.
    rusqlite::Connection::open(&h.paths.db_path)
        .assert_value()
        .execute_batch(
            "CREATE TRIGGER flood_batch_limit BEFORE UPDATE OF transcript_lines ON execution_spans
         WHEN NEW.transcript_lines - OLD.transcript_lines > 128
         BEGIN SELECT RAISE(ABORT, 'transcript batch exceeded 128'); END;",
        )
        .assert_value();
    let mut system = System::new();
    let pid = sysinfo::get_current_pid().assert_value();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[pid]),
        true,
        ProcessRefreshKind::nothing().with_memory(),
    );
    let before = system.process(pid).assert_value().memory();
    assert!(before > 0);
    let run = h.start(h.req("q", &["flood.log"])).await.assert_value();
    let (span, events) = h.end(&run.span_id).await;
    let peak = peak_working_set();
    let growth = peak.checked_sub(before).assert_value();
    eprintln!(
        "BE07B flood: 200000 stdout lines, baseline={before} B, peak={peak} B, delta={growth} B"
    );
    assert!(growth < 50_000_000, "working set grew by {growth} bytes");
    assert_eq!(span.state, SpanState::Done);
    assert_eq!(span.transcript_lines, 200_001);
    assert_eq!(span.final_text.assert_value().len(), line.len() * 200_000);
    assert_eq!(span.transcript_sha256.as_deref(), Some(sha.as_str()));
    assert_eq!(
        h.db.recompute_transcript_sha(&span.id).await.assert_value(),
        sha
    );
    let preview_bytes = events
        .iter()
        .filter_map(|e| match e {
            RunEvent::Agent(a) => match &a.event {
                AgentEvent::TextDelta { text } => Some(text.len()),
                _ => None,
            },
            _ => None,
        })
        .sum::<usize>();
    assert!((1..=64 * 1024).contains(&preview_bytes));
}

#[tokio::test]
async fn missing_transport_does_not_leave_an_active_span() {
    let h = &mut TestRun::new(false).await;
    h.add_test_transport();
    let target = RunTarget {
        role: Role::Claude,
        alias: Some("opus".into()),
        effort: Some(Effort::High),
        node: Some("remote-a".into()),
    };
    let err = h
        .start(RunStartReq {
            target,
            ..h.req("remote", &[])
        })
        .await
        .err()
        .assert_value();
    assert_eq!(err.code, ErrorCode::RemoteUnavailable);
    assert_eq!(h.db.count_active_spans(None).await.assert_value(), 0);
    let spans = h.db.list_spans(&h.session).await.assert_value();
    assert_eq!(
        spans[0].view.error_code.as_deref(),
        Some("REMOTE_UNAVAILABLE")
    );
}

#[tokio::test]
async fn buffered_tail_and_orphan_results_survive_exit() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    let mut fixture = b"{}\n".repeat(2300);
    fixture.extend_from_slice(br#"{"event":"step_update","step_update":{"step_type":"tool","state":"DONE","step_index":11,"tool_name":"view_file"}}"#);
    fs::write(h.project.join("tail"), &fixture).assert_value();
    h.fake(
        &b,
        &["--emit", "tail", "--stderr-bytes", "ff"],
        ParserId::AgyStreamJson,
        false,
    );
    let run = h.start(h.req("q", &["tail"])).await.assert_value();
    let (s, events) = h.end(&run.span_id).await;
    assert_eq!(s.transcript_lines, 2303);
    assert_eq!(
        s.transcript_sha256,
        Some(hex::encode(Sha256::digest(&fixture)))
    );
    assert_eq!(
        events
            .iter()
            .filter(
                |e| matches!(e,RunEvent::Agent(a) if matches!(a.event, AgentEvent::Result {..}))
            )
            .count(),
        1
    );
    let tools = h.db.list_tool_events(&s.id).await.assert_value();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0].event.title, "ToolResult");
    assert!(tools[0].event.duration_ms.is_none());
}

#[tokio::test]
async fn terminal_usage_error_rolls_back_the_whole_completion() {
    use arrangement_studio::storage::repo::spans::{SpanCompletion, SpanUsage};
    let mut h = TestRun::new(false).await;
    let b = binary();
    h.fake(&b, &["--sleep", "1"], ParserId::PlainText, false);
    let r = h.start(h.req("q", &[])).await.assert_value();
    let err =
        h.db.complete_span(
            &r.span_id,
            SpanCompletion {
                state: SpanState::Done,
                exit_code: Some(0),
                error_code: None,
                external_approval_only: false,
                error_message: None,
                final_text: Some("must roll back".into()),
            },
            [0; 32],
            Some(SpanUsage {
                input: Some(u64::MAX),
                output: None,
                cached: None,
                source_seq: 0,
                occurred_at: 1,
            }),
        )
        .await
        .err()
        .assert_value();
    assert_eq!(err.code, ErrorCode::InvalidArgument);
    let span =
        h.db.get_span(&r.span_id)
            .await
            .assert_value()
            .assert_value()
            .view;
    assert_eq!(span.state, SpanState::Running);
    assert!(span.transcript_sha256.is_none());
    assert!(h
        .db
        .get_turn(&r.turn_id)
        .await
        .assert_value()
        .assert_value()
        .reply_span_id
        .is_none());
    assert!(h
        .db
        .list_tool_events(&r.span_id)
        .await
        .assert_value()
        .is_empty());
    assert_eq!(
        h.db.get_session(&h.session)
            .await
            .assert_value()
            .assert_value()
            .summary
            .active_span_count,
        1
    );
    h.end(&r.span_id).await;
}

#[tokio::test]
async fn readonly_run_blocks_root_disclosure() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    h.fake(&b, &[], ParserId::PlainText, false);
    let root = h.project.to_str().assert_value().to_owned();
    for q in [root.clone(), root.replace('\\', "/")] {
        assert_eq!(
            h.start(h.req(&q, &[])).await.err().assert_value().code,
            ErrorCode::UnsafeArgument
        );
    }
    let exe = h.config.executables.get_mut("fake-agy").assert_value();
    exe.env.set.insert("BAD_PATH".into(), root);
    assert_eq!(
        h.start(h.req("q", &[])).await.err().assert_value().code,
        ErrorCode::UnsafeArgument
    );
    assert!(h.db.list_spans(&h.session).await.assert_value().is_empty());
}

#[tokio::test]
async fn queued_run_rechecks_placement_before_dispatch() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    h.config
        .executables
        .get_mut("agy")
        .assert_value()
        .max_concurrent = Some(1);
    h.fake(
        &b,
        &["--read-stdin-until-eof", "--sleep", "30"],
        ParserId::PlainText,
        false,
    );
    let running = h.start(h.req("first", &[])).await.assert_value().span_id;
    let queued = h.start(h.req("second", &[])).await.assert_value().span_id;
    assert_eq!(
        h.db.get_span(&queued)
            .await
            .assert_value()
            .assert_value()
            .view
            .state,
        SpanState::Queued
    );
    h.db.confirm_policy(PolicyUpdateReq {
        confirm: None,
        id: PolicyPresetId::Custom,
        rules: Some(serde_json::from_value(serde_json::json!({"placementRules":[{
            "id":"revoke-queued-placement", "enabled":true, "selector":{"executable":"fake-agy","deviceScope":"local"},
            "effect":"deny", "origin":"user"
        }]})).assert_value()),
        passthrough_allowlist: None,
    }).await.assert_value();
    h.cancel(&running).await;
    let (span, _) = h.end(&queued).await;
    assert_eq!(span.state, SpanState::Failed);
    assert_eq!(span.error_code.as_deref(), Some("PLACEMENT_RULE_DENIED"));
    let pid: Option<u32> = rusqlite::Connection::open(&h.paths.db_path)
        .assert_value()
        .query_row(
            "SELECT pid FROM execution_spans WHERE id = ?1",
            [&queued],
            |row| row.get(0),
        )
        .assert_value();
    assert!(pid.is_none());
}

#[tokio::test]
async fn file_ref_handoff_contains_a_validated_prompt_path_not_its_body() {
    use arrangement_studio::{
        error::AppError,
        ipc::dto::{NodeStatus, ProjectUpdateReq, RemoteProjectPatch},
        runner::contract::{
            AgentEventStream, AgentInvokeRequest, AgentRunner, ExitInfo, PromptDelivery,
            RunnerEvent,
        },
    };
    struct CheckFileRef;
    #[async_trait::async_trait]
    impl AgentRunner for CheckFileRef {
        fn id(&self) -> &str {
            "test-remote"
        }
        async fn health_check(&self) -> Result<Vec<NodeStatus>, AppError> {
            Ok(vec![])
        }
        async fn abort(&self, _: &ExecutionHandle, _: AbortReason) -> Result<(), AppError> {
            unreachable!()
        }
        async fn invoke(&self, req: AgentInvokeRequest) -> Result<AgentEventStream, AppError> {
            let r = req.resolved;
            assert_eq!(r.prompt_delivery, PromptDelivery::FileRef);
            assert!(r.args.is_empty());
            assert!(r.program.as_os_str().is_empty());
            assert_eq!(req.runtime.remote_project.as_deref(), Some("mapped-id"));
            assert_eq!(
                req.cwd.file_name().and_then(std::ffi::OsStr::to_str),
                Some("work")
            );
            assert_eq!(req.prompt_file, req.cwd.with_file_name("prompt.txt"));
            let body = fs::read_to_string(&req.prompt_file).assert_value();
            assert!(body.starts_with("[本轮请求]\nprivate text") && body.contains("[运行约束]"));
            let (tx, events) = mpsc::channel(1);
            tx.send(Ok(RunnerEvent::Exited(ExitInfo { code: Some(0) })))
                .await
                .assert_value();
            Ok(AgentEventStream {
                cleanup: None,
                handle: ExecutionHandle {
                    span_id: req.span_id,
                },
                events,
            })
        }
    }
    let mut h = TestRun::new(true).await;
    h.add_test_transport();
    h.config
        .runners
        .get_mut("test-remote")
        .assert_value()
        .options
        .insert("promptSuffix".into(), serde_json::json!("Read only."));

    let id =
        h.db.get_session(&h.session)
            .await
            .assert_value()
            .assert_value()
            .summary
            .project_id;
    h.db.update_project(ProjectUpdateReq {
        id,
        name: None,
        ui_collapsed: None,
        sort_order: None,
        remote_project_id: RemoteProjectPatch::Set("mapped-id".into()),
    })
    .await
    .assert_value();
    h.runners
        .register(Arc::new(CheckFileRef))
        .unwrap_or_else(|err| panic!("{err}"));
    let target = RunTarget {
        role: Role::Claude,
        alias: Some("opus".into()),
        effort: Some(Effort::High),
        node: Some("remote-a".into()),
    };
    let r = h
        .start(RunStartReq {
            target,
            ..h.req("private text", &[])
        })
        .await
        .assert_value();
    assert_eq!(h.end(&r.span_id).await.0.state, SpanState::Done);
}

#[cfg(windows)]
#[tokio::test]
async fn batch_arg_and_junction_escape_do_not_create_spans() {
    let mut h = TestRun::new(false).await;
    let b = binary();
    h.fake(&b, &[], ParserId::PlainText, true);
    let batch = h._dir.path().join("never&bad.cmd");
    fs::write(&batch, "exit /b 1").assert_value();
    h.config
        .executables
        .get_mut("fake-agy")
        .assert_value()
        .command = Some(batch.to_str().assert_value().into());
    assert_eq!(
        h.start(h.req("q", &[])).await.err().assert_value().code,
        ErrorCode::UnsafeArgument
    );
    assert!(h.db.list_turns(&h.session).await.assert_value().is_empty());
    assert!(h.db.list_spans(&h.session).await.assert_value().is_empty());
    h.fake(&b, &[], ParserId::PlainText, false);
    let external = h._dir.path().join("outside");
    fs::create_dir(&external).assert_value();
    fs::write(external.join("secret"), "no").assert_value();
    assert!(Command::new("cmd")
        .args(["/d", "/c", "mklink", "/J"])
        .arg(h.project.join("link"))
        .arg(&external)
        .output()
        .assert_value()
        .status
        .success());
    assert_eq!(
        h.start(h.req("q", &["link/secret"]))
            .await
            .err()
            .assert_value()
            .code,
        ErrorCode::PathOutsideProject
    );
    assert!(h.db.list_turns(&h.session).await.assert_value().is_empty());
    assert!(h.db.list_spans(&h.session).await.assert_value().is_empty());
}

async fn live(role: Role, alias: &str, effort: Effort) {
    if env::var("ARR_LIVE_CLI").as_deref() != Ok("1") {
        return;
    }
    let mut h = TestRun::new(true).await;
    let marker = new_id();
    fs::write(h.project.join("ref.txt"), &marker).assert_value();
    let mut req = h.req("只读 \"ref.txt\"。\n只回复文件里的标记。", &["ref.txt"]);
    req.target = RunTarget {
        role,
        alias: Some(alias.into()),
        effort: Some(effort),
        node: None,
    };
    let exec = &h.config.aliases[alias].executable.clone();
    h.config
        .executables
        .get_mut(exec)
        .assert_value()
        .timeout_sec = Some(95);
    let r = h.start(req).await.assert_value();
    let (s, _) = h.end(&r.span_id).await;
    eprintln!(
        "live {alias}: 1 invocation, {:?}, error={:?}, {} lines",
        s.state, s.error_code, s.transcript_lines
    );
    assert_eq!(s.state, SpanState::Done);
    assert_eq!(
        s.final_text.as_deref().map(str::trim),
        Some(marker.as_str())
    );
    assert_eq!(
        fs::read_to_string(h.project.join("ref.txt")).assert_value(),
        marker
    );
}

#[tokio::test]
#[ignore = "requires ARR_LIVE_CLI=1; one local invocation"]
async fn live_hydrogen_low() {
    live(Role::Controller, "hydrogen", Effort::Low).await
}

#[tokio::test]
#[ignore = "requires ARR_LIVE_CLI=1; one local invocation"]
async fn live_sol_high() {
    if env::var("ARR_LIVE_CLI").as_deref() != Ok("1") {
        return;
    }
    let mut h = TestRun::new(true).await;
    // UUIDv7 starts with a timestamp; take the marker from its random tail.
    let marker: String = new_id().chars().rev().take(8).collect();
    let prompt = format!("Reply with only the unquoted text:\n\"{marker}\"");
    assert!(prompt.chars().count() <= 50);
    let mut req = h.req(&prompt, &[]);
    req.target = RunTarget {
        role: Role::Codex,
        alias: Some("sol".into()),
        effort: Some(Effort::High),
        node: None,
    };
    let exec = h.config.aliases["sol"].executable.clone();
    h.config
        .executables
        .get_mut(&exec)
        .assert_value()
        .timeout_sec = Some(95);
    let r = h.start(req).await.assert_value();
    let (s, _) = h.end(&r.span_id).await;
    eprintln!(
        "live sol: 1 invocation, {:?}, error={:?}, {} lines, prompt_chars={}, final_text={:?}",
        s.state,
        s.error_code,
        s.transcript_lines,
        prompt.chars().count(),
        s.final_text
    );
    assert_eq!(s.state, SpanState::Done);
    assert_eq!(s.error_code, None);
    assert_eq!(s.final_text.as_deref(), Some(marker.as_str()));
    assert!(fs::read_dir(&h.project).assert_value().next().is_none());
    let audit = h.db.list_audit_logs(Some(&s.id), 10).await.assert_value();
    assert!(!audit.iter().any(|r| r.entry.action == "readonly_warning"));
}
