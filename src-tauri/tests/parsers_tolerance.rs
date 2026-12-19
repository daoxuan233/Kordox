#![cfg(feature = "mod-drivers")]
#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use arrangement_studio::{
    ipc::dto::TranscriptStream,
    runner::{
        contract::{AgentEvent, ParserCapabilities as SpanCapabilities, RawLine, ShapeType},
        parsers::{ParserCapabilities, ParserFactory, ParserId},
    },
};

const JSON_PARSERS: [ParserId; 2] = [ParserId::AgyStreamJson, ParserId::CodexExecJson];
const ALL_PARSERS: [ParserId; 5] = [
    ParserId::AgyStreamJson,
    ParserId::CodexExecJson,
    ParserId::PlainText,
    ParserId::JsonlText,
    ParserId::ClaudeStreamJson,
];

fn result(text: Option<&str>, is_error: bool, duration_ms: Option<u64>) -> AgentEvent {
    AgentEvent::Result {
        final_text: text.map(str::to_owned),
        is_error,
        duration_ms,
    }
}

fn error(message: &str) -> AgentEvent {
    AgentEvent::Error {
        provider: None,
        code: "PROCESS_EXIT_NONZERO".into(),
        message: message.into(),
    }
}

#[test]
fn registry_capabilities_are_evidence_based() {
    let agy = ParserId::AgyStreamJson.create().capabilities();
    assert_eq!(
        agy,
        ParserCapabilities {
            span: SpanCapabilities {
                file: true,
                usage: true,
                duration: true,
                ..SpanCapabilities::default()
            },
            has_tool_events: true,
            has_remote_job: false,
        }
    );
    assert!(agy.has_structured_usage());
    let codex = ParserId::CodexExecJson.create().capabilities();
    assert_eq!(
        codex,
        ParserCapabilities {
            span: SpanCapabilities {
                file: true,
                mcp: true,
                usage: true,
                ..SpanCapabilities::default()
            },
            has_tool_events: true,
            ..ParserCapabilities::default()
        }
    );
    assert!(codex.has_structured_usage());
    for id in [ParserId::PlainText, ParserId::ClaudeStreamJson] {
        assert_eq!(id.create().capabilities(), ParserCapabilities::default());
    }
}

#[test]
fn empty_stream_finishes_once_for_every_parser() {
    for id in ALL_PARSERS {
        let mut parser = id.create();
        assert_eq!(parser.finish(), [result(None, false, None)], "{id:?}");
        assert!(parser.finish().is_empty(), "{id:?}");
    }
}

#[test]
fn json_noise_is_unknown_and_cannot_end_the_stream() {
    for id in JSON_PARSERS {
        let mut parser = id.create();
        let noise: &[&[u8]] = &[
            b"",
            b" \r\n",
            b"\xFF\xFE",
            br#"{"event":"result","type":"turn.failed""#,
            br#"{"missing_value":}"#,
            br#"{"event":"future.event","type":"future.event"}"#,
            br#"["valid", "not an event"]"#,
            b"AGY_ERROR: {\"error_code\":400}\r\n",
        ];
        for line in noise {
            assert_eq!(parser.parse_line(line), [AgentEvent::Unknown], "{id:?}");
        }
        assert_eq!(parser.finish(), [result(None, false, None)]);
    }
}

#[test]
fn crlf_and_unterminated_terminal_lines_keep_one_result() {
    let cases = [
        (
            ParserId::AgyStreamJson,
            b"{\"event\":\"init\",\"init\":{},\"conversation_id\":\"abc\"}\r\n".as_slice(),
            br#"{"event":"result","result":{"status":"SUCCESS"}}"#.as_slice(),
        ),
        (
            ParserId::CodexExecJson,
            b"{\"type\":\"thread.started\",\"thread_id\":\"abc\"}\r\n".as_slice(),
            br#"{"type":"turn.completed"}"#.as_slice(),
        ),
    ];
    for (id, init, terminal) in cases {
        let mut parser = id.create();
        assert_eq!(
            parser.parse_line(init),
            [AgentEvent::SessionStarted {
                session_ref: Some("abc".into())
            }]
        );
        assert_eq!(parser.parse_line(terminal), [result(None, false, None)]);
        assert_eq!(parser.parse_line(terminal), [AgentEvent::Unknown]);
        assert!(parser.finish().is_empty());
    }
}

#[test]
fn missing_invalid_and_explicit_zero_numbers_are_distinct() {
    let cases = [
        (ParserId::AgyStreamJson,
            br#"{"event":"result","result":{"status":"SUCCESS","duration_seconds":-0.0001,"usage":{"input_tokens":0,"output_tokens":-1}}}"#.as_slice()),
        (ParserId::CodexExecJson,
            br#"{"type":"turn.completed","usage":{"input_tokens":0,"output_tokens":"0","cached_input_tokens":null}}"#.as_slice()),
    ];
    for (id, line) in cases {
        let mut parser = id.create();
        assert_eq!(
            parser.parse_line(line),
            [
                AgentEvent::Usage {
                    input: Some(0),
                    output: None,
                    cached: None
                },
                result(None, false, None),
            ]
        );
    }
}

#[test]
fn agy_uses_terminal_text_but_recovers_streamed_text_at_eof() {
    let first = br#"{"event":"step_update","step_update":{"step_type":"agent_response","state":"ACTIVE","text_delta":"a"}}"#;
    let last = br#"{"event":"step_update","step_update":{"step_type":"agent_response","state":"DONE","text_delta":"b","usage":{"output_tokens":8}}}"#;
    let mut parser = ParserId::AgyStreamJson.create();
    for (line, text) in [(first.as_slice(), "a"), (last.as_slice(), "b")] {
        assert_eq!(
            parser.parse_line(line),
            [AgentEvent::TextDelta { text: text.into() }]
        );
    }
    assert_eq!(parser.finish(), [result(Some("ab"), false, None)]);

    let mut parser = ParserId::AgyStreamJson.create();
    parser.parse_line(first);
    assert_eq!(
        parser.parse_line(br#"{"event":"result","result":{"status":"SUCCESS","response":"different","duration_seconds":0}}"#),
        [result(Some("different"), false, Some(0))]
    );
}

#[test]
fn agy_result_only_argument_error_and_finished_reason_override() {
    let mut parser = ParserId::AgyStreamJson.create();
    assert_eq!(
        parser.parse_line(br#"{"event":"result","result":{"conversation_id":"","status":"ERROR","response":"","error":"empty prompt","finished_reason":"error"}}"#),
        [error("empty prompt"), result(None, true, None)]
    );
    assert!(parser.finish().is_empty());

    let mut parser = ParserId::AgyStreamJson.create();
    assert_eq!(
        parser.parse_line(br#"{"event":"result","result":{"status":"SUCCESS","finished_reason":"error","error":"failed"}}"#),
        [error("failed"), result(None, true, None)]
    );
}

#[test]
fn agy_tools_pair_by_step_index_and_only_use_command_status_header() {
    let mut parser = ParserId::AgyStreamJson.create();
    let active_write = br#"{"event":"step_update","step_update":{"step_type":"tool","step_index":2,"state":"ACTIVE","tool_info":{"name":"write_file","parameters":{"Path":"<PLAN_FILE>"}}}}"#;
    assert_eq!(
        parser.parse_line(active_write),
        [AgentEvent::ToolCall {
            shape: ShapeType::File,
            name: "write_file".into(),
            target: Some("<PLAN_FILE>".into()),
            call_id: Some("2".into()),
            detail: None,
        }]
    );
    assert!(parser.parse_line(active_write).is_empty());
    assert_eq!(
        parser.parse_line(br#"{"event":"step_update","step_update":{"step_type":"tool","step_index":3,"state":"ACTIVE","tool_name":"run_command","tool_info":{"parameters":{"CommandLine":"pwd"}}}}"#),
        [AgentEvent::ToolCall {
            shape: ShapeType::Tool,
            name: "run_command".into(),
            target: Some("pwd".into()),
            call_id: Some("3".into()),
            detail: None,
        }]
    );
    for (line, id, ok) in [
        (br#"{"event":"step_update","step_update":{"step_index":2,"state":"DONE","step_type":"tool"}}"#.as_slice(), "2", None),
        (br#"{"event":"step_update","step_update":{"step_index":3,"state":"DONE","step_type":"tool","tool_info":{"output":"Command exited with code 0.\r\n\r\nCommand exited with code 1."}}}"#.as_slice(), "3", Some(true)),
        (br#"{"event":"step_update","step_update":{"step_index":4,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"output":"Completed At: now\n\nCommand exited with code 1."}}}"#.as_slice(), "4", None),
    ] {
        assert_eq!(
            parser.parse_line(line),
            [AgentEvent::ToolResult {
                call_id: Some(id.into()), ok, duration_ms: None, shape: None, name: None, detail: None,
            }]
        );
    }
}

#[test]
fn codex_warning_is_nonterminal_and_failed_turn_can_use_top_level_detail() {
    let warning = br#"{"type":"item.completed","item":{"type":"error","message":"warning"}}"#;
    let diagnostic = br#"{"type":"error","message":"detail"}"#;
    let mut parser = ParserId::CodexExecJson.create();
    assert_eq!(parser.parse_line(warning), [AgentEvent::Unknown]);
    assert_eq!(parser.parse_line(diagnostic), [AgentEvent::Unknown]);
    assert_eq!(parser.finish(), [result(None, false, None)]);

    let mut parser = ParserId::CodexExecJson.create();
    assert_eq!(parser.parse_line(warning), [AgentEvent::Unknown]);
    assert!(parser.parse_line(br#"{"type":"turn.started"}"#).is_empty());
    assert_eq!(parser.parse_line(diagnostic), [AgentEvent::Unknown]);
    assert_eq!(
        parser.parse_line(br#"{"type":"turn.failed"}"#),
        [error("detail"), result(None, true, None)]
    );
    assert_eq!(parser.parse_line(diagnostic), [AgentEvent::Unknown]);
    assert!(parser.finish().is_empty());
}

#[test]
fn plain_aggregates_utf8_only_and_preserves_line_boundaries() {
    let mut parser = ParserId::PlainText.create();
    for (input, text) in [("one\r\n", "one\n"), ("\n", "\n"), ("\u{4e8c}", "\u{4e8c}")] {
        assert_eq!(
            parser.parse_line(input.as_bytes()),
            [AgentEvent::TextDelta { text: text.into() }]
        );
        assert_eq!(parser.parse_line(b"\xff\xfe\n"), [AgentEvent::Unknown]);
    }
    assert_eq!(
        parser.finish(),
        [result(Some("one\n\n\u{4e8c}"), false, None)]
    );
}

#[test]
fn diagnostics_and_placeholders_never_interpret_input() {
    let json = br#"{"event":"result","result":{"status":"ERROR"},"type":"turn.failed"}"#;
    for id in ALL_PARSERS {
        let mut parser = id.create();
        for stream in [TranscriptStream::Stderr, TranscriptStream::Meta] {
            assert_eq!(
                parser.feed(&RawLine {
                    stream,
                    bytes: json.to_vec(),
                    received_at: 0
                }),
                [AgentEvent::Unknown]
            );
        }
        assert_eq!(parser.finish(), [result(None, false, None)]);
    }
    for id in [ParserId::ClaudeStreamJson] {
        let mut parser = id.create();
        for line in [json.as_slice(), b"\xff\xfe", b""] {
            assert_eq!(parser.parse_line(line), [AgentEvent::Unknown]);
        }
        assert_eq!(parser.finish(), [result(None, false, None)]);
    }
}

#[test]
fn ten_thousand_seeded_truncation_and_insertion_replays() {
    let fixtures = [
        include_bytes!("fixtures/streams/agy/1.5.16/readonly-tool.stdout.jsonl").as_slice(),
        include_bytes!("fixtures/streams/codex/0.171.0/readonly-tool-blocked.stdout.jsonl")
            .as_slice(),
    ];
    let lines = fixtures.map(|fixture| {
        fixture
            .split_inclusive(|byte| *byte == b'\n')
            .collect::<Vec<_>>()
    });
    let mut seed = 0xBE06_2026_u32;
    let mut next = || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed as usize
    };
    let garbage = [
        b"\xff\xfe\n".as_slice(),
        b"garbage\r\n",
        b"{\"future\":true}\n",
    ];

    for trial in 0..10_000 {
        let which = trial % fixtures.len();
        let lines = &lines[which];
        let truncated = next() % lines.len();
        let inserted = next() % lines.len();
        let mut stream = Vec::new();
        for (index, line) in lines.iter().enumerate() {
            if index == inserted {
                stream.extend_from_slice(garbage[next() % garbage.len()]);
            }
            if index == truncated {
                let closing_brace = line.iter().rposition(|byte| *byte == b'}');
                let cut = next() % closing_brace.map_or(1, |position| position + 1);
                stream.extend_from_slice(&line[..cut]);
                stream.push(b'\n');
            } else {
                stream.extend_from_slice(line);
            }
        }

        let mut parser = JSON_PARSERS[which].create();
        let mut events = Vec::new();
        let mut fed = 0;
        for (index, line) in stream.split_inclusive(|byte| *byte == b'\n').enumerate() {
            let batch = parser.parse_line(line);
            if index == inserted || index == truncated + usize::from(inserted <= truncated) {
                assert_eq!(batch, [AgentEvent::Unknown], "trial {trial}, line {index}");
            }
            events.extend(batch);
            fed += 1;
        }
        assert_eq!(fed, lines.len() + 1, "trial {trial}");
        events.extend(parser.finish());
        assert!(parser.finish().is_empty());
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(event, AgentEvent::Result { .. }))
                .count(),
            1,
            "trial {trial}"
        );
        assert!(!events.contains(&AgentEvent::Malformed), "trial {trial}");
    }
}
