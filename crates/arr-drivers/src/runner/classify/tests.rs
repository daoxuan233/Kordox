use arr_types::execution::{CODE_RULES_V1, STATUS_RULES_V1};
use serde_json::json;

use crate::{
    runner::{
        contract::AgentEvent,
        parsers::{codex::CodexParser, ParserFactory, StreamParser},
    },
    test_support::AssertValue as _,
};

use super::*;

const NOW_MS: i64 = 1_797_000_000_000;
const RETRY: &str = "Unexpected status 429 Too Many Requests; retry after 12s.";

// Adapt the assertions to real parser output, including terminal diagnostics
// that carry no provider evidence.
enum Pending {
    Message,
    Oversized,
}

struct ParserFixture {
    parser: ParserId,
    codex: CodexParser,
    other: Box<dyn StreamParser>,
    pending: Option<Pending>,
}
use ParserFixture as Extractor;

struct Observation {
    origin: Record,
    evidence: Option<super::ProviderFailure>,
    http_status: Option<u16>,
    provider_code: Option<String>,
}
use Observation as ProviderFailure;

struct Record {
    parser: ParserId,
    parser_version: u16,
    record: String,
    text_source: TextSource,
}

impl ParserFixture {
    fn new(parser: ParserId) -> Self {
        Self {
            parser,
            codex: CodexParser::default(),
            other: parser.create(),
            pending: None,
        }
    }
    fn feed(&mut self, line: &Value) -> Option<Observation> {
        let bytes = line.to_string();
        let previous = self.pending.take();
        let events = if self.parser == ParserId::CodexExecJson {
            let events = self.codex.parse_line(bytes.as_bytes());
            self.pending = self.codex.pending_diagnostic().map(|message| {
                if message.len() > MAX_MESSAGE_BYTES {
                    Pending::Oversized
                } else {
                    Pending::Message
                }
            });
            events
        } else {
            self.other.parse_line(bytes.as_bytes())
        };
        events.into_iter().find_map(|event| {
            let AgentEvent::Error { provider, .. } = event else {
                return None;
            };
            let origin = if let Some(evidence) = &provider {
                let origin = &evidence.origin;
                Record {
                    parser: origin.parser,
                    parser_version: origin.parser_version,
                    record: origin.record.clone(),
                    text_source: origin.text_source,
                }
            } else {
                let codex = self.parser == ParserId::CodexExecJson;
                let terminal = if codex {
                    &line["error"]["message"]
                } else {
                    &line["result"]["error"]
                };
                Record {
                    parser: self.parser,
                    parser_version: super::PARSER_VERSION,
                    record: if codex { "turn.failed" } else { "result" }.into(),
                    text_source: if nonempty(terminal).is_some() {
                        TextSource::Terminal
                    } else if previous.is_some() {
                        TextSource::PendingDiagnostic
                    } else {
                        TextSource::None
                    },
                }
            };
            Some(Observation {
                origin,
                http_status: provider.as_ref().and_then(|e| e.http_status),
                provider_code: provider.as_ref().and_then(|e| e.provider_code.clone()),
                evidence: provider,
            })
        })
    }
    fn finish(&mut self) -> Option<Observation> {
        let events = if self.parser == ParserId::CodexExecJson {
            let events = self.codex.finish();
            assert!(self.codex.pending_diagnostic().is_none());
            self.pending = None;
            events
        } else {
            self.other.finish()
        };
        assert!(!events.iter().any(|e| matches!(e, AgentEvent::Error { .. })));
        None
    }
}

fn classify(observation: Option<&Observation>, now_ms: i64) -> Classification {
    super::classify(observation.and_then(|o| o.evidence.as_ref()), now_ms)
}

fn replay(parser: ParserId, terminal_record: &str, fixture: &str) -> serde_json::Result<()> {
    let cases: Vec<Value> = serde_json::from_str(fixture)?;
    for case in cases {
        let name = case["name"].as_str().assert_value();
        let lines = case["lines"].as_array().assert_value();
        let failure_at = case["failure_at"].as_u64().map(|index| index as usize);
        let mut extractor = Extractor::new(parser);
        let mut evidence = None;
        for (index, line) in lines.iter().enumerate() {
            let extracted = extractor.feed(line);
            assert_eq!(
                extracted.is_some(),
                failure_at == Some(index),
                "{name}, line {index}"
            );
            if extracted.is_some() {
                evidence = extracted;
            }
        }
        assert_eq!(evidence.is_some(), failure_at.is_some(), "{name}");
        assert!(extractor.finish().is_none(), "{name}");
        assert!(extractor.pending.is_none(), "{name}");
        if let Some(evidence) = &evidence {
            let origin = &evidence.origin;
            assert_eq!(origin.parser, parser, "{name}");
            assert_eq!(origin.parser_version, 1, "{name}");
            assert_eq!(origin.record, terminal_record, "{name}");
            assert_eq!(
                case["text_source"],
                match origin.text_source {
                    TextSource::Terminal => "terminal",
                    TextSource::PendingDiagnostic => "pending_diagnostic",
                    TextSource::None => "none",
                },
                "{name}"
            );
        }
        if case["expected"].is_null() {
            assert!(evidence.is_none(), "{name}");
            continue;
        }
        let result = classify(evidence.as_ref(), NOW_MS);
        assert_eq!(
            json!({
                "class": Value::from(result.class),
                "retry_after_ms": result.retry_after_ms,
                "reset_at_ms": result.reset_at_ms,
                "window": result.window.map(|window| match window {
                    QuotaWindow::Daily => "daily",
                    QuotaWindow::Weekly => "weekly",
                    QuotaWindow::Monthly => "monthly",
                }),
                "rule_id": result.rule_id,
            }),
            case["expected"],
            "{name}"
        );
    }
    Ok(())
}

#[test]
fn golden_codex_streams() -> serde_json::Result<()> {
    replay(
        ParserId::CodexExecJson,
        "turn.failed",
        include_str!("fixtures/codex.json"),
    )
}

#[test]
fn golden_agy_streams() -> serde_json::Result<()> {
    replay(
        ParserId::AgyStreamJson,
        "result",
        include_str!("fixtures/agy.json"),
    )
}

#[test]
fn failure_class_wire_values_match_0013() -> serde_json::Result<()> {
    use FailureClass::*;
    for (class, wire) in [
        (RateLimited, r#""rate_limited""#),
        (QuotaExhausted, r#""quota_exhausted""#),
        (AuthExpired, r#""auth_expired""#),
        (ProviderUnavailable, r#""provider_unavailable""#),
        (ContextOverflow, r#""context_overflow""#),
        (SandboxDenied, r#""sandbox_denied""#),
        (Timeout, r#""timeout""#),
        (Cancelled, r#""cancelled""#),
        (ToolError, r#""tool_error""#),
        (Unknown, r#""unknown""#),
    ] {
        assert_eq!(serde_json::to_string(&Value::from(class))?, wire);
    }
    Ok(())
}

fn failed_turn(extractor: &mut Extractor, error: Value) -> ProviderFailure {
    extractor
        .feed(&json!({"type":"turn.failed","error":error}))
        .assert_value()
}

#[test]
fn matches_only_whole_parser_specific_sentences() {
    for message in [
        "rate limit",
        "Unexpected status 429 Too Many Requests; retry after 12s",
        "Unexpected status 429 Too Many Requests; retry after .",
        "Tool output: Unexpected status 429 Too Many Requests; retry after 12s.",
        "Unexpected status 429 Too Many Requests; retry after 12s.\nTool output.",
        "Request rejected with status 429 Too Many Requests; retry after 250ms.",
        "You have reached the weekly usage limit. Try again at tomorrow 2 PM.",
    ] {
        let mut extractor = Extractor::new(ParserId::CodexExecJson);
        let evidence = failed_turn(&mut extractor, json!({"message":message}));
        assert_eq!(
            classify(Some(&evidence), NOW_MS),
            Classification::UNKNOWN,
            "{message}"
        );
    }
    let mut extractor = Extractor::new(ParserId::AgyStreamJson);
    let evidence = extractor
        .feed(&json!({"event":"result","result":{"status":"FAILED","error":RETRY}}))
        .assert_value();
    assert_eq!(classify(Some(&evidence), NOW_MS), Classification::UNKNOWN);
}

#[test]
fn oversized_messages_overwrite_but_are_never_clipped_into_matches() {
    let mut extractor = Extractor::new(ParserId::CodexExecJson);
    assert!(extractor
        .feed(&json!({"type":"error","message":RETRY}))
        .is_none());
    let oversized = format!("{RETRY}{}", "\u{00e9}".repeat(MAX_MESSAGE_BYTES));
    assert!(extractor
        .feed(&json!({"type":"error","message":oversized}))
        .is_none());
    assert!(matches!(extractor.pending, Some(Pending::Oversized)));
    let evidence = failed_turn(&mut extractor, Value::Null);
    assert_eq!(evidence.origin.text_source, TextSource::PendingDiagnostic);
    assert_eq!(classify(Some(&evidence), NOW_MS), Classification::UNKNOWN);

    let mut extractor = Extractor::new(ParserId::CodexExecJson);
    assert!(extractor
        .feed(&json!({"type":"error","message":RETRY}))
        .is_none());
    let evidence = failed_turn(&mut extractor, json!({"message":oversized}));
    assert_eq!(evidence.origin.text_source, TextSource::Terminal);
    assert_eq!(classify(Some(&evidence), NOW_MS), Classification::UNKNOWN);
    assert!(extractor.pending.is_none());
}

#[test]
fn whitespace_is_nonempty_pending_fields_are_not_evidence_and_finish_closes_stream() {
    let mut extractor = Extractor::new(ParserId::CodexExecJson);
    assert!(extractor
        .feed(&json!({"type":"error","message":RETRY}))
        .is_none());
    assert!(extractor
        .feed(&json!({"type":"error","message":" ","http_status":429}))
        .is_none());
    let evidence = failed_turn(&mut extractor, json!({"message":42}));
    assert_eq!(evidence.origin.text_source, TextSource::PendingDiagnostic);
    assert_eq!(evidence.http_status, None);
    assert_eq!(classify(Some(&evidence), NOW_MS), Classification::UNKNOWN);

    let mut extractor = Extractor::new(ParserId::CodexExecJson);
    assert!(extractor
        .feed(&json!({"type":"error","message":RETRY}))
        .is_none());
    assert!(extractor.finish().is_none());
    assert!(extractor.pending.is_none());
    assert!(extractor.feed(&json!({"type":"turn.failed"})).is_none());

    let mut extractor = Extractor::new(ParserId::CodexExecJson);
    let evidence = failed_turn(&mut extractor, Value::Null);
    assert_eq!(evidence.origin.text_source, TextSource::None);
    assert_eq!(classify(Some(&evidence), NOW_MS), Classification::UNKNOWN);
}

#[test]
fn other_parsers_never_supply_provider_failure_evidence() {
    for parser in [
        ParserId::PlainText,
        ParserId::TransportEvents,
        ParserId::ClaudeStreamJson,
        ParserId::JsonlText,
    ] {
        let mut extractor = Extractor::new(parser);
        for line in [
            json!({"type":"error","message":RETRY}),
            json!({"type":"turn.failed","error":{"http_status":429}}),
            json!({"event":"result","result":{"status":"FAILED","http_status":429}}),
        ] {
            assert!(extractor.feed(&line).is_none());
        }
        assert!(extractor.finish().is_none());
    }
}

#[test]
fn structured_status_outranks_text_and_unknown_fields_do_not() {
    let mut extractor = Extractor::new(ParserId::CodexExecJson);
    let evidence = failed_turn(
        &mut extractor,
        json!({"http_status":503,"provider_code":"unmapped","message":RETRY}),
    );
    assert_eq!(evidence.provider_code.as_deref(), Some("unmapped"));
    assert_eq!(
        classify(Some(&evidence), NOW_MS),
        Classification {
            class: FailureClass::ProviderUnavailable,
            rule_id: Some("structured.v1.http_503"),
            ..Classification::UNKNOWN
        }
    );

    let mut extractor = Extractor::new(ParserId::CodexExecJson);
    let evidence = failed_turn(
        &mut extractor,
        json!({"http_status":"429","provider_code":"unmapped","message":RETRY}),
    );
    assert_eq!(evidence.http_status, None);
    assert_eq!(
        classify(Some(&evidence), NOW_MS).retry_after_ms,
        Some(12_000)
    );
}

#[test]
fn relative_reset_uses_injected_time_and_checked_arithmetic() {
    let mut extractor = Extractor::new(ParserId::CodexExecJson);
    let evidence = failed_turn(
        &mut extractor,
        json!({"message":"You have reached the weekly usage limit. Try again in 2h30m."}),
    );
    let result = classify(Some(&evidence), NOW_MS);
    assert_eq!(result.class, FailureClass::QuotaExhausted);
    assert_eq!(result.reset_at_ms, Some(NOW_MS + 9_000_000));
    assert_eq!(result.window, Some(QuotaWindow::Weekly));
    assert_eq!(result.rule_id, Some("codex_exec_json.v1.weekly_reset_in"));
    assert_eq!(
        classify(Some(&evidence), i64::MAX),
        Classification {
            reset_at_ms: None,
            ..result
        }
    );
}

#[test]
fn durations_reject_bad_syntax_and_overflow() {
    for (text, expected) in [
        ("0s", Some(0)),
        ("15s", Some(15_000)),
        ("150ms", Some(150)),
        ("1h15m1s5ms", Some(4_501_005)),
        ("9223372036854775807ms", Some(i64::MAX)),
        ("9223372036854775808ms", None),
        ("9223372036854775807s", None),
        ("9223372036854775s808ms", None),
        ("-1s", None),
        ("1s2h", None),
        ("1h1h", None),
        ("1s additional output", None),
        ("", None),
    ] {
        assert_eq!(duration_ms(text), expected, "{text}");
    }
}

#[test]
fn absolute_times_require_valid_dates_and_unambiguous_zones_or_epoch_units() {
    for (text, expected) in [
        ("1970-01-01T00:00:00Z", Some(0)),
        ("1969-12-31T23:59:59.9999Z", Some(-1)),
        ("1970-01-01t00:00:00.1z", Some(100)),
        ("2024-02-29T23:59:59.125-03:30", Some(1_709_263_799_125)),
        ("2026-12-14T00:00:00+08:00", Some(1_797_177_600_000)),
        ("0s", Some(0)),
        ("1797177600", Some(1_797_177_600_000)),
        ("1797177600000", Some(1_797_177_600_000)),
        ("9223372036854775807ms", Some(i64::MAX)),
        ("9223372036854775808ms", None),
        ("9223372036854775807s", None),
        ("123", None),
        ("2023-02-29T00:00:00Z", None),
        ("2024-00-01T00:00:00Z", None),
        ("2024-01-00T00:00:00Z", None),
        ("2024-01-01T24:00:00Z", None),
        ("2024-01-01T00:00:00.Z", None),
        ("2024-01-01T00:00:00", None),
        ("2024-01-01T00:00:00-00:00", None),
        ("2024-01-01T00:00:00+12:60", None),
        ("2024-01-01T00:00:00+1:30", None),
        ("tomorrow at 2 PM", None),
    ] {
        assert_eq!(absolute_ms(text), expected, "{text}");
    }
}

#[test]
fn rule_ids_are_unique() {
    let rules = CODE_RULES_V1
        .iter()
        .map(|(_, rule)| rule)
        .chain(STATUS_RULES_V1.iter().map(|(_, rule)| rule))
        .chain(
            CODEX_SIGNATURES_V1
                .iter()
                .chain(AGY_SIGNATURES_V1)
                .map(|signature| &signature.rule),
        );
    let mut ids = std::collections::HashSet::new();
    for rule in rules {
        assert!(ids.insert(rule.id), "duplicate rule ID: {}", rule.id);
    }
}
