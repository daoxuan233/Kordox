use arr_types::execution::{
    Classification, FailureClass, FailureOrigin, ProviderFailure, QuotaWindow, Rule, TextSource,
};
use serde_json::Value;

use super::{contract::ParserId, parsers::nonempty};

const PARSER_VERSION: u16 = 1;
const SIGNATURES_VERSION: u16 = 1;
const MAX_MESSAGE_BYTES: usize = 4096;
const MAX_CODE_BYTES: usize = 128;

pub fn classify(evidence: Option<&ProviderFailure>, now_ms: i64) -> Classification {
    evidence.map_or(Classification::UNKNOWN, |failure| failure.classify(now_ms))
}

pub(super) fn failure(
    parser: ParserId,
    text_source: TextSource,
    text: Option<&str>,
    fields: &Value,
) -> Option<ProviderFailure> {
    let record = match parser {
        ParserId::CodexExecJson => "turn.failed",
        ParserId::AgyStreamJson => "result",
        _ => return None,
    };
    let mut evidence = ProviderFailure {
        origin: FailureOrigin {
            parser,
            parser_version: PARSER_VERSION,
            record: record.into(),
            text_source,
        },
        http_status: fields["http_status"]
            .as_u64()
            .filter(|status| (100..=599).contains(status))
            .and_then(|status| u16::try_from(status).ok()),
        provider_code: nonempty(&fields["provider_code"])
            .filter(|code| code.len() <= MAX_CODE_BYTES)
            .map(str::to_owned),
        retry_after_ms: fields["retry_after_ms"]
            .as_i64()
            .filter(|ms| *ms >= 0)
            .or_else(|| bounded_field(&fields["retry_after"]).and_then(duration_ms)),
        reset_at_ms: fields["reset_at_ms"]
            .as_i64()
            .or_else(|| bounded_field(&fields["reset_at"]).and_then(absolute_ms)),
        window: fields["window"].as_str().and_then(QuotaWindow::from_wire),

        rule_id: None,
    };
    // A recognized structured field wins over any diagnostic text.
    if let Some(rule) = classify(Some(&evidence), 0).rule_id {
        evidence.rule_id = Some(rule.into());
    } else if let Some((rule, signature)) = text
        .and_then(bounded_message)
        .and_then(|text| match_signature(parser, text))
    {
        evidence.rule_id = Some(rule.id.into());
        match signature.time {
            TimeKind::RetryAfter => evidence.retry_after_ms = Some(signature.time_ms),
            TimeKind::ResetAt(window) => {
                evidence.reset_at_ms = Some(signature.time_ms);
                evidence.window = Some(window);
            }
            TimeKind::ResetIn(window) => {
                evidence.retry_after_ms = Some(signature.time_ms);
                evidence.window = Some(window);
            }
        }
    } else if evidence.provider_code.is_none() && evidence.http_status.is_none() {
        return None;
    }
    Some(evidence)
}

fn bounded_message(text: &str) -> Option<&str> {
    (text.len() <= MAX_MESSAGE_BYTES).then_some(text)
}

fn bounded_field(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| text.len() <= MAX_CODE_BYTES)
}

#[derive(Clone, Copy)]
enum TimeKind {
    RetryAfter,
    ResetAt(QuotaWindow),
    ResetIn(QuotaWindow),
}

struct Signature {
    rule: Rule,
    prefix: &'static str,
    time: TimeKind,
}

const CODEX_SIGNATURES_V1: &[Signature] = &[
    // Codex CLI, version unverified, synthetic weekly_limit fixture.
    Signature {
        rule: Rule::new(
            "codex_exec_json.v1.weekly_reset_at",
            FailureClass::QuotaExhausted,
        ),
        prefix: "You have reached the weekly usage limit. Try again at ",
        time: TimeKind::ResetAt(QuotaWindow::Weekly),
    },
    // Codex CLI, version unverified, synthetic relative-reset fixture.
    Signature {
        rule: Rule::new(
            "codex_exec_json.v1.weekly_reset_in",
            FailureClass::QuotaExhausted,
        ),
        prefix: "You have reached the weekly usage limit. Try again in ",
        time: TimeKind::ResetIn(QuotaWindow::Weekly),
    },
    // Codex CLI, version unverified, synthetic retry-after fixture.
    Signature {
        rule: Rule::new("codex_exec_json.v1.retry_after", FailureClass::RateLimited),
        prefix: "Unexpected status 429 Too Many Requests; retry after ",
        time: TimeKind::RetryAfter,
    },
];

const AGY_SIGNATURES_V1: &[Signature] = &[
    // agy CLI, version unverified, synthetic result fixture.
    Signature {
        rule: Rule::new("agy_stream_json.v1.retry_after", FailureClass::RateLimited),
        prefix: "Request rejected with status 429 Too Many Requests; retry after ",
        time: TimeKind::RetryAfter,
    },
];

#[derive(Clone, Copy)]
struct SignatureEvidence {
    time: TimeKind,
    time_ms: i64,
}

fn match_signature(parser: ParserId, text: &str) -> Option<(Rule, SignatureEvidence)> {
    let signatures = match (SIGNATURES_VERSION, parser) {
        (1, ParserId::CodexExecJson) => CODEX_SIGNATURES_V1,
        (1, ParserId::AgyStreamJson) => AGY_SIGNATURES_V1,
        _ => return None,
    };
    let sentence = text.strip_suffix('.')?;
    signatures.iter().find_map(|signature| {
        let time = sentence.strip_prefix(signature.prefix)?;
        let time_ms = match signature.time {
            TimeKind::ResetAt(_) => absolute_ms(time),
            TimeKind::ResetIn(_) | TimeKind::RetryAfter => duration_ms(time),
        }?;
        Some((
            signature.rule,
            SignatureEvidence {
                time: signature.time,
                time_ms,
            },
        ))
    })
}

fn decimal(text: &str) -> Option<i64> {
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

fn duration_ms(mut text: &str) -> Option<i64> {
    let mut total = 0i64;
    let mut previous_scale = i64::MAX;
    while !text.is_empty() {
        let unit_start = text.find(|c: char| !c.is_ascii_digit())?;
        let (digits, unit) = text.split_at(unit_start);
        let (scale, rest) = [("ms", 1), ("s", 1_000), ("m", 60_000), ("h", 3_600_000)]
            .into_iter()
            .find_map(|(suffix, scale)| unit.strip_prefix(suffix).map(|rest| (scale, rest)))?;
        if scale >= previous_scale {
            return None;
        }
        total = total.checked_add(decimal(digits)?.checked_mul(scale)?)?;
        previous_scale = scale;
        text = rest;
    }
    (previous_scale != i64::MAX).then_some(total)
}

fn absolute_ms(text: &str) -> Option<i64> {
    // Explicit epoch units are preferred; bare epoch values are recognized
    // only in the conventional fixed-width seconds/milliseconds forms.
    if let Some(ms) = text.strip_suffix("ms") {
        return decimal(ms);
    }
    if let Some(seconds) = text.strip_suffix('s') {
        return decimal(seconds)?.checked_mul(1_000);
    }
    if let Some(epoch) = decimal(text) {
        return match text.len() {
            10 => epoch.checked_mul(1_000),
            13 => Some(epoch),
            _ => None,
        };
    }
    rfc3339_ms(text)
}

fn rfc3339_ms(text: &str) -> Option<i64> {
    let (date, time) = text.split_once(['T', 't'])?;
    if date.len() != 10 || date.get(4..5)? != "-" || date.get(7..8)? != "-" {
        return None;
    }
    let year = decimal(date.get(..4)?)?;
    let month = decimal(date.get(5..7)?)?;
    let day = decimal(date.get(8..)?)?;
    let month_lengths = [
        31,
        28 + i64::from(is_leap_year(year)),
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let month_index = usize::try_from(month.checked_sub(1)?).ok()?;
    if !(1..=*month_lengths.get(month_index)?).contains(&day) {
        return None;
    }
    let days = days_before_year(year) - days_before_year(1970)
        + month_lengths[..month_index].iter().sum::<i64>()
        + day
        - 1;

    let (clock, offset_ms) = match time.strip_suffix(['Z', 'z']) {
        Some(clock) => (clock, 0),
        None => {
            let zone_start = time.find(['+', '-'])?;
            let (clock, zone) = time.split_at(zone_start);
            if zone.len() != 6 || zone.get(3..4)? != ":" || zone == "-00:00" {
                return None;
            }
            let hours = decimal(zone.get(1..3)?)?;
            let minutes = decimal(zone.get(4..)?)?;
            if hours > 23 || minutes > 59 {
                return None;
            }
            let millis = (hours * 60 + minutes) * 60_000;
            (
                clock,
                if zone.starts_with('-') {
                    -millis
                } else {
                    millis
                },
            )
        }
    };
    let (clock, fraction_ms) = match clock.split_once('.') {
        Some((clock, fraction)) => (clock, fractional_ms(fraction)?),
        None => (clock, 0),
    };
    if clock.len() != 8 || clock.get(2..3)? != ":" || clock.get(5..6)? != ":" {
        return None;
    }
    let hours = decimal(clock.get(..2)?)?;
    let minutes = decimal(clock.get(3..5)?)?;
    let seconds = decimal(clock.get(6..)?)?;
    if hours > 23 || minutes > 59 || seconds > 59 {
        return None;
    }
    // All components are bounded above (year is four digits).
    let local_ms = ((days * 24 + hours) * 60 + minutes) * 60_000 + seconds * 1_000 + fraction_ms;
    Some(local_ms - offset_ms)
}

fn fractional_ms(fraction: &str) -> Option<i64> {
    if fraction.is_empty() || !fraction.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let digits = fraction.bytes().chain([b'0'; 3]).take(3);
    Some(digits.fold(0, |ms, digit| ms * 10 + i64::from(digit - b'0')))
}

fn is_leap_year(year: i64) -> bool {
    year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
}

fn days_before_year(year: i64) -> i64 {
    // Count leap days in the half-open interval [0, year).
    365 * year + (year + 3) / 4 - (year + 99) / 100 + (year + 399) / 400
}

#[cfg(test)]
mod tests;
