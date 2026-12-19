#![cfg(feature = "mod-drivers")]
#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;

use arrangement_studio::{
    ipc::dto::TranscriptStream,
    runner::{
        contract::{AgentEvent, RawLine},
        parsers::{ParserFactory, ParserId},
    },
};
use pretty_assertions::assert_eq;

const GOLDEN: &str = include_str!("fixtures/streams/be-06-golden.json");

fn check(
    id: ParserId,
    stream: TranscriptStream,
    name: &str,
    fixture: &[u8],
) -> Result<(), serde_json::Error> {
    let golden: BTreeMap<String, Vec<AgentEvent>> = serde_json::from_str(GOLDEN)?;
    let mut parser = id.create();
    let mut actual = Vec::new();
    for bytes in fixture.split_inclusive(|byte| *byte == b'\n') {
        actual.extend(parser.feed(&RawLine {
            stream,
            bytes: bytes.to_vec(),
            received_at: 0,
        }));
    }
    actual.extend(parser.finish());
    assert_eq!(actual, golden[name], "{name}");
    assert!(parser.finish().is_empty());

    if id == ParserId::AgyStreamJson && stream == TranscriptStream::Stdout {
        let deltas: String = actual
            .iter()
            .filter_map(|event| match event {
                AgentEvent::TextDelta { text } => {
                    assert!(!text.is_empty());
                    Some(text.as_str())
                }
                _ => None,
            })
            .collect();
        assert!(matches!(
            actual.last(),
            Some(AgentEvent::Result { final_text, .. })
                if final_text.as_deref().unwrap_or_default() == deltas
        ));
    }
    Ok(())
}

macro_rules! golden {
    ($test:ident, $parser:ident, $stream:ident, $path:literal) => {
        #[test]
        fn $test() -> Result<(), serde_json::Error> {
            check(
                ParserId::$parser,
                TranscriptStream::$stream,
                $path,
                include_bytes!(concat!("fixtures/streams/", $path)),
            )
        }
    };
}

golden!(
    agy_reply,
    AgyStreamJson,
    Stdout,
    "agy/1.5.16/reply.stdout.jsonl"
);
golden!(
    agy_read,
    AgyStreamJson,
    Stdout,
    "agy/1.5.16/readonly-tool.stdout.jsonl"
);
golden!(
    agy_read_plan,
    AgyStreamJson,
    Stdout,
    "agy/1.5.16/readonly-tool-plan.stdout.jsonl"
);
golden!(
    agy_shell,
    AgyStreamJson,
    Stdout,
    "agy/1.5.16/write-shell.stdout.jsonl"
);
golden!(
    agy_shell_plan,
    AgyStreamJson,
    Stdout,
    "agy/1.5.16/write-shell-plan.stdout.jsonl"
);
golden!(
    agy_write,
    AgyStreamJson,
    Stdout,
    "agy/1.5.16/write-tool.stdout.jsonl"
);
golden!(
    agy_write_plan,
    AgyStreamJson,
    Stdout,
    "agy/1.5.16/write-tool-plan.stdout.jsonl"
);
golden!(
    agy_error,
    AgyStreamJson,
    Stdout,
    "agy/1.5.16/error.stdout.jsonl"
);
golden!(
    agy_stderr,
    AgyStreamJson,
    Stderr,
    "agy/1.5.16/error.stderr.txt"
);
golden!(
    codex_reply,
    CodexExecJson,
    Stdout,
    "codex/0.171.0/reply.stdout.jsonl"
);
golden!(
    codex_blocked,
    CodexExecJson,
    Stdout,
    "codex/0.171.0/readonly-tool-blocked.stdout.jsonl"
);
golden!(
    codex_blocked_stderr,
    CodexExecJson,
    Stderr,
    "codex/0.171.0/readonly-tool-blocked.stderr.txt"
);
golden!(
    codex_error,
    CodexExecJson,
    Stdout,
    "codex/0.171.0/error.stdout.jsonl"
);
golden!(
    codex_stderr,
    CodexExecJson,
    Stderr,
    "codex/0.171.0/error.stderr.txt"
);
