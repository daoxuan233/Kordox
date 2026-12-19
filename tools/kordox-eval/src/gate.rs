use std::collections::BTreeMap;
use std::fmt;
use std::io::Write;
use std::ops::Range;
use std::path::{Component, Path};

use arr_types::redact::Redactor;
use ring::hmac;
use serde_json::Value;
use tempfile::NamedTempFile;

use crate::rules::{
    bearer_ranges, credential_hit, has_pem_marker, numeric_home_ranges, private_redactions,
    provider_ranges, sensitive, sensitive_assignments, space,
};
use crate::trace::{invalid, io_error, lines, Buffer};
use crate::{self_check, validate, Error, Rejection, Trace, REDACTION_VERSION};

#[derive(Debug, Default, Clone, Copy)]
pub struct RecordingPolicy {
    pub enabled_for_project: bool,
}

pub struct RedactionKey(hmac::Key);

impl RedactionKey {
    /// The caller supplies the private installation salt; it is not trace metadata.
    pub fn new(salt: &[u8; 32]) -> Self {
        Self(hmac::Key::new(hmac::HMAC_SHA256, salt))
    }

    fn alias(&self, tag: &str, raw: &str) -> String {
        let mut mac = hmac::Context::with_key(&self.0);
        mac.update(tag.as_bytes());
        if tag == "acct:" && raw.contains('@') {
            mac.update(raw.to_ascii_lowercase().as_bytes());
        } else {
            mac.update(raw.as_bytes());
        }
        format!("{tag}{}", hex::encode(&mac.sign().as_ref()[..12]))
    }
}

impl fmt::Debug for RedactionKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("RedactionKey([redacted])")
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum RecordOutcome {
    Disabled,
    Persisted,
}

/// Prepare an entire trace in memory before creating any file. The caller
/// must supply an existing traces directory and an opaque local filename.
pub fn record(
    policy: RecordingPolicy,
    key: &RedactionKey,
    dir: &Path,
    filename: &str,
    trace: &Trace,
    mut on_rejected: impl FnMut(Rejection),
) -> Result<RecordOutcome, Error> {
    if !policy.enabled_for_project {
        return Ok(RecordOutcome::Disabled);
    }
    let path = Path::new(filename);
    let mut parts = path.components();
    if !matches!(parts.next(), Some(Component::Normal(name)) if name == filename)
        || parts.next().is_some()
        || !filename.ends_with(".jsonl")
        || filename.len() > 255
        || !filename
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        || self_check(filename).is_some()
    {
        return Err(Error::InvalidTarget);
    }

    let mut raw = Buffer::default();
    raw.push(&trace.header)?;
    for row in &trace.records {
        raw.push(row)?;
    }
    let clean = redact_buffer(&raw.into_bytes(), key)
        .and_then(|clean| validate(&clean).map(|_| clean))
        .inspect_err(|err| {
            if let Error::Rejected(hit) = err {
                on_rejected(*hit);
            }
        })?;

    let mut tmp = NamedTempFile::new_in(dir).map_err(|err| io_error("create trace", &err))?;
    tmp.write_all(&clean)
        .map_err(|err| io_error("write trace", &err))?;
    tmp.flush().map_err(|err| io_error("flush trace", &err))?;
    tmp.as_file()
        .sync_all()
        .map_err(|err| io_error("sync trace", &err))?;
    tmp.persist(dir.join(path))
        .map_err(|err| io_error("persist trace", &err.error))?;
    Ok(RecordOutcome::Persisted)
}

fn redact_buffer(raw: &[u8], key: &RedactionKey) -> Result<Vec<u8>, Error> {
    let source = std::str::from_utf8(raw).map_err(|_| invalid(1, "serialization"))?;
    let base = Redactor::diagnostics();
    let mut cleaned = Buffer::default();
    for (line, row) in lines(source) {
        let mut original: Value = serde_json::from_str(row).map_err(|_| invalid(line, "JSON"))?;
        protect_credentials(&mut original, line, 0)?;
        let mut value = original.clone();
        base.value(&mut value);
        augment(&mut value, Some(&original), base, key, line, 0)?;
        if line == 1 {
            value["redaction"] = REDACTION_VERSION.into();
        }
        cleaned.push(&value)?;
    }
    Ok(cleaned.into_bytes())
}

fn identifier(key: &str) -> Option<&'static str> {
    let canonical = key.replace(['_', '-'], "").to_ascii_lowercase();
    match canonical.as_str() {
        "email" | "accountemail" | "accountid" => Some("acct:"),
        "device" | "deviceid" => Some("dev:"),
        "scope" | "scopekey" | "quotascope" | "quotascopekey" => Some("scope:"),
        _ => None,
    }
}

fn embedded(text: &str) -> Option<Value> {
    if text.trim_start().starts_with(['{', '[']) {
        serde_json::from_str(text).ok()
    } else {
        None
    }
}

// Even the shared redactor can insert a home or token placeholder mid-credential.
// Find every span on the same original text and consume the union, not just the
// first match (e.g. an assignment containing a URL or a bearer token).
fn mask_credentials(text: &mut String, line: usize) -> Result<(), Error> {
    // An unescaped '@' can be part of the password, but not of the host.
    let urls = text.match_indices("://").filter_map(|(i, delimiter)| {
        let start = i + delimiter.len();
        let authority = text[start..]
            .split(|ch| space(ch) || "/?#".contains(ch))
            .next()?;
        let at = authority.rfind('@')?;
        (at > 0).then_some((start..start + at, "[redacted]"))
    });
    let tokens = provider_ranges(text)
        .chain(bearer_ranges(text))
        .map(|range| (range, "redacted"));
    let mut spans: Vec<_> = urls.chain(tokens).collect();
    for (_, value) in sensitive_assignments(text, true) {
        // The mirror stops at the first quote, even if it is escaped. Do
        // not erase the escape and expose the remainder to the next pass.
        if text[value.end..].starts_with(['"', '\'']) && text[..value.end].ends_with('\\') {
            return Err(Error::Rejected(Rejection {
                rule_id: "credential-assignment",
                line,
            }));
        }
        spans.push((value, "redacted"));
    }
    if spans.is_empty() {
        return Ok(());
    }
    // Never cut a PEM marker out from under the shared stateful PEM redactor.
    if has_pem_marker(text) {
        return Err(Error::Rejected(Rejection {
            rule_id: "pem-private-key",
            line,
        }));
    }
    spans.sort_by_key(|(range, _)| range.start);
    let mut masked = String::new();
    let mut end = 0;
    for (range, replacement) in spans {
        if range.start >= end {
            masked.push_str(&text[end..range.start]);
            masked.push_str(replacement);
        }
        end = end.max(range.end);
    }
    masked.push_str(&text[end..]);
    *text = masked;
    Ok(())
}

fn protect_credentials(value: &mut Value, line: usize, depth: usize) -> Result<(), Error> {
    if depth >= 128 {
        return Err(invalid(line, "redaction depth"));
    }
    match value {
        Value::Object(fields) => {
            for (mut name, mut val) in std::mem::take(fields) {
                if sensitive(&name) {
                    val = "redacted".into();
                } else if identifier(&name).is_none() {
                    // Leave identifier values intact for whole-value HMAC below.
                    protect_credentials(&mut val, line, depth + 1)?;
                }
                mask_credentials(&mut name, line)?;
                if fields.insert(name, val).is_some() {
                    return Err(invalid(line, "redacted field collision"));
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                protect_credentials(item, line, depth + 1)?;
            }
        }
        Value::String(s) => {
            if let Some(mut nested) = embedded(s) {
                protect_credentials(&mut nested, line, depth + 1)?;
                *s = nested.to_string();
            } else {
                mask_credentials(s, line)?;
            }
        }
        _ => (),
    }
    Ok(())
}

fn augment(
    value: &mut Value,
    original: Option<&Value>,
    base: &Redactor,
    key: &RedactionKey,
    line: usize,
    depth: usize,
) -> Result<(), Error> {
    if depth >= 128 {
        return Err(invalid(line, "redaction depth"));
    }
    match value {
        Value::Object(fields) => {
            let originals: BTreeMap<_, _> = original
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
                .map(|(name, val)| (base.text(name), val))
                .collect();
            if original
                .and_then(Value::as_object)
                .is_some_and(|obj| obj.len() != originals.len())
            {
                return Err(invalid(line, "redacted field collision"));
            }
            for (name, mut val) in std::mem::take(fields) {
                let source = originals.get(&name).copied();
                if sensitive(&name) {
                    val = "redacted".into();
                } else if let Some(tag) = identifier(&name) {
                    if !val.is_null() {
                        let raw = source
                            .unwrap_or(&val)
                            .as_str()
                            .ok_or_else(|| invalid(line, "identifier"))?;
                        val = key.alias(tag, raw).into();
                    }
                } else {
                    augment(&mut val, source, base, key, line, depth + 1)?;
                }
                let name = redact_text(&name, key, line)?;
                if fields.insert(name, val).is_some() {
                    return Err(invalid(line, "redacted field collision"));
                }
            }
        }
        Value::Array(items) => {
            for (i, item) in items.iter_mut().enumerate() {
                augment(
                    item,
                    original.and_then(|array| array.get(i)),
                    base,
                    key,
                    line,
                    depth + 1,
                )?;
            }
        }
        Value::String(s) => {
            // The base redactor normalizes standalone embedded JSON. Retain its shape.
            if let Some(mut nested) = embedded(s) {
                let input = original.and_then(Value::as_str).and_then(embedded);
                augment(&mut nested, input.as_ref(), base, key, line, depth + 1)?;
                *s = nested.to_string();
            } else {
                *s = redact_text(s, key, line)?;
            }
        }
        _ => (),
    }
    Ok(())
}

fn replace_ranges(
    text: &str,
    ranges: impl Iterator<Item = Range<usize>>,
    replacement: impl Fn(&str) -> String,
) -> String {
    let mut result = String::new();
    let mut prefix = 0;
    for range in ranges {
        if range.start >= prefix {
            result.push_str(&text[prefix..range.start]);
            result.push_str(&replacement(&text[range.clone()]));
            prefix = range.end;
        }
    }
    result.push_str(&text[prefix..]);
    result
}

fn emails(text: &str) -> impl Iterator<Item = Range<usize>> + '_ {
    text.match_indices('@').filter_map(|(i, _)| {
        // Never destroy the '@' evidence of a missed password-bearing authority.
        let prefix = &text[..i];
        let authority = prefix.rsplit(['/', '@']).next()?;
        if authority.contains(':')
            && !authority.contains(space)
            && prefix[..prefix.len() - authority.len()].ends_with("://")
        {
            return None;
        }
        let local = prefix
            .rsplit(|ch: char| !ch.is_ascii_alphanumeric() && !"._%+-".contains(ch))
            .next()?
            .trim_start_matches('.');
        let domain = text[i + 1..]
            .split(|ch: char| !ch.is_ascii_alphanumeric() && !".-".contains(ch))
            .next()?
            .trim_end_matches('.');
        let (host, suffix) = domain.rsplit_once('.')?;
        (!local.is_empty() && !host.is_empty() && !suffix.is_empty())
            .then_some(i - local.len()..i + 1 + domain.len())
    })
}

fn redact_text(text: &str, key: &RedactionKey, line: usize) -> Result<String, Error> {
    // Reject residual credentials before a placeholder or alias can hide the hit.
    if let Some(hit) = credential_hit(text, line) {
        return Err(Error::Rejected(hit));
    }
    let text = replace_ranges(text, numeric_home_ranges(text), |_| "<home>".into());
    let text = replace_ranges(&text, private_redactions(&text), |_| {
        "<private endpoint>".into()
    });
    let alias = |mail: &str| key.alias("acct:", mail);
    Ok(replace_ranges(&text, emails(&text), alias))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mask_nested_values_but_never_truncate_an_escaped_assignment() -> Result<(), Error> {
        let mut text = ["label='db_passwd=10.", "0.0.5/tail'"].concat();
        mask_credentials(&mut text, 2)?;
        assert_eq!(text, "label='db_passwd=redacted'");
        let mut url = ["demo://", ":hidden!tail@sample.test"].concat();
        mask_credentials(&mut url, 2)?;
        assert_eq!(url, "demo://[redacted]@sample.test");
        let mut quoted = r#"db_passwd="value\"tail""#.to_owned();
        assert_eq!(
            mask_credentials(&mut quoted, 2),
            Err(Error::Rejected(Rejection {
                rule_id: "credential-assignment",
                line: 2
            }))
        );
        Ok(())
    }

    #[test]
    fn mask_only_through_the_last_at_in_each_authority() -> Result<(), Error> {
        let url = ["https://user", ":p@ss@word@example.com"].concat();
        for suffix in ["/@x", "?q=@x", "#@x", " @x", "\u{feff}@x"] {
            let mut text = format!("{url}{suffix}");
            mask_credentials(&mut text, 2)?;
            assert_eq!(text, format!("https://[redacted]@example.com{suffix}"));
        }
        Ok(())
    }

    #[test]
    fn aliases_never_consume_a_password_suffix() {
        let url = ["https://deploy", ":Tr0ub4dor!x9@example.com/repo"].concat();
        let text = format!("{url} Mixed@Example.com");
        let mut candidates = emails(&text).map(|range| &text[range]);
        assert_eq!(candidates.next(), Some("Mixed@Example.com"));
        assert_eq!(candidates.next(), None);

        // ECMAScript treats BOM as whitespace, but not NEXT LINE.
        for (separator, count) in [('\u{feff}', 1), ('\u{85}', 0)] {
            let text = format!("{}:{separator}Mixed@Example.com", "https://deploy");
            assert_eq!(emails(&text).count(), count);
        }
    }

    #[test]
    fn residual_credentials_fail_closed_before_aliases_or_placeholders() {
        let key = RedactionKey::new(&[0; 32]);
        let url = ["ssh://git", ":hunter2$$z@git.example.org:22/r"];
        let pem = ["-----BEGIN ", "PRIVATE KEY-----\nABCD1234"];
        let assignment = ["db_passwd=10.", "0.0.5/s3cretTail"];
        for (rule_id, fragments) in [
            ("credential-url", url),
            ("provider-credential", ["sk-", "0123456789abcdef"]),
            ("bearer-credential", ["Bearer ", "0123456789abcdef=="]),
            ("pem-private-key", pem),
            ("credential-assignment", assignment),
        ] {
            let text = format!("/{} {}", "home/fixture", fragments.concat());
            assert_eq!(
                redact_text(&text, &key, 8),
                Err(Error::Rejected(Rejection { rule_id, line: 8 }))
            );
        }
    }
}
