use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

const REDACTED: &str = "<redacted>";
const REDACTED_PATH: &str = "<redacted path>";

static ASSIGNMENT: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r#"(?:\\*["'])?\b([a-zA-Z_][a-zA-Z0-9_.-]*)(?:\\*["'])?[ \t]*[:=][ \t]*"#)
});
static TOKENS: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"\b(?:(?:sk-|gh[pousr]_|github_pat_|AIza)[A-Za-z0-9_-]{8,}|(?:AKIA|ASIA)[A-Z0-9]{16}|(?i:Bearer)[ \t]+[A-Za-z0-9._~+/-]+=*)",
    )
});
static CREDENTIAL_URL: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"(?i)(?:[a-z][a-z0-9+.-]*://[^/\s@]+|[^/\\\s:@]+:[^/\\\s@]+)@"));
static PATH_TOKEN: LazyLock<Regex> = LazyLock::new(|| pattern(r"[A-Za-z0-9._~+-]{32,}"));
static SLASH_PATH_TOKEN: LazyLock<Regex> = LazyLock::new(|| pattern(r"[A-Za-z0-9._~+/=-]{32,}"));
static HEX_TOKEN: LazyLock<Regex> = LazyLock::new(|| pattern(r"[A-Fa-f0-9]{64}"));
static PEM: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY-----"));
static HOME: LazyLock<Regex> = LazyLock::new(|| {
    let prefix = r"(?: (?: \\{2,4}\?\\{1,2} )? [a-z]:[\\/]+users[\\/]+ | /(?:users|home)/ )";
    let word = r#"[^\\/<>"'\x60\s,;|:)\]{}]+"#;
    pattern(&format!(
        r#"(?ix) {prefix}(?: {word}(?:\x20{word})*[\\/]+ | {word}(?:\x20{word})+(?:["']|$) | {word})"#,
    ))
});

fn pattern(source: &str) -> Regex {
    Regex::new(source).unwrap_or_else(|error| panic!("Invalid redaction pattern: {error}"))
}

pub struct Redactor(Vec<String>);

impl Redactor {
    /// Include credential values selected by the caller's environment policy.
    pub fn from_env(extra_sensitive: impl Fn(&str) -> bool) -> Self {
        let mut values: Vec<_> = std::env::vars_os()
            .filter_map(|(key, value)| {
                let key = key.to_str()?;
                (sensitive_env_name(key) || extra_sensitive(key))
                    .then(|| value.into_string().ok())
                    .flatten()
            })
            .filter(|s| !s.is_empty())
            .collect();
        values.sort_unstable_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        values.dedup();
        Self(values)
    }

    pub fn diagnostics() -> &'static Self {
        static REDACTOR: LazyLock<Redactor> = LazyLock::new(|| Redactor::from_env(|_| false));
        &REDACTOR
    }

    pub fn value(&self, value: &mut Value) {
        self.value_inner(value, &mut false);
    }

    fn value_inner(&self, value: &mut Value, private_key: &mut bool) {
        match value {
            Value::Object(fields) => {
                for (key, mut value) in std::mem::take(fields) {
                    if sensitive_env_name(&key) && !value.is_null() {
                        value = REDACTED.into();
                    } else {
                        self.value_inner(&mut value, private_key);
                    }
                    fields.insert(self.text(&key), value);
                }
            }
            Value::Array(values) => values
                .iter_mut()
                .for_each(|value| self.value_inner(value, private_key)),
            Value::String(text) => *text = self.embedded_json(text, private_key),
            _ => {}
        }
    }

    pub fn text(&self, text: &str) -> String {
        self.stream_text(text, &mut false)
    }

    /// Recognize a credential assignment even if the visible record ends
    /// before the value.
    pub fn has_sensitive_assignment(text: &str) -> bool {
        ASSIGNMENT
            .captures_iter(text)
            .any(|captures| sensitive_env_name(&captures[1]))
    }

    /// A retained edge of a plain-text record must break prefix-token syntax
    /// (including the space in "Bearer ...") and any configured literal secret.
    pub fn is_plain_fragment_boundary(&self, ch: char) -> bool {
        (matches!(ch, ';' | ',' | '|') || (!ch.is_ascii() && ch.is_alphanumeric()))
            && !self.0.iter().any(|secret| secret.contains(ch))
    }

    /// Findings may cite paths that themselves contain credentials.
    pub fn location(&self, path: &str) -> String {
        let sensitive = |path: &str| {
            path.contains('=')
                || CREDENTIAL_URL.is_match(path)
                || self.text(path) != path
                || path
                    .split(|ch: char| ch.is_whitespace() || "/\\:?#&\"',;()[]{}<>".contains(ch))
                    .any(credential_segment)
                || HEX_TOKEN.is_match(path)
                || PATH_TOKEN.find_iter(path).any(|m| high_entropy(m.as_str()))
        };
        if sensitive(path) {
            return REDACTED_PATH.to_owned();
        }

        // Check percent-decoded raw path segments so encoded '/' (%2F) cannot split high-entropy tokens.
        for raw_segment in path.split(['/', '\\']) {
            let mut seg = std::borrow::Cow::Borrowed(raw_segment);
            for _ in 0..4 {
                let Some(decoded) = percent_decode(&seg) else {
                    break;
                };
                let Ok(decoded) = String::from_utf8(decoded) else {
                    return REDACTED_PATH.to_owned();
                };
                if SLASH_PATH_TOKEN
                    .find_iter(&decoded)
                    .any(|m| high_entropy(m.as_str()))
                {
                    return REDACTED_PATH.to_owned();
                }
                seg = std::borrow::Cow::Owned(decoded);
            }
            if percent_decode(&seg).is_some() {
                return REDACTED_PATH.to_owned();
            }
        }

        let mut candidate = std::borrow::Cow::Borrowed(path);
        for _ in 0..4 {
            let Some(decoded) = percent_decode(&candidate) else {
                return path.to_owned();
            };
            let Ok(decoded) = String::from_utf8(decoded) else {
                return REDACTED_PATH.to_owned();
            };
            if decoded.chars().any(char::is_control)
                || decoded.matches('@').count() > candidate.matches('@').count()
                || sensitive(&decoded)
            {
                return REDACTED_PATH.to_owned();
            }
            candidate = std::borrow::Cow::Owned(decoded);
        }
        // Bound nested encoding work and fail closed if another layer remains.
        if percent_decode(&candidate).is_some() {
            REDACTED_PATH.to_owned()
        } else {
            path.to_owned()
        }
    }

    /// Keep PEM state across records of the same transcript.
    pub fn stream_text(&self, text: &str, private_key: &mut bool) -> String {
        if !*private_key && !PEM.is_match(text) && text.trim_start().starts_with(['{', '[']) {
            return self.embedded_json(text, private_key);
        }
        self.outside_pem(text, private_key, |line| self.plain_text(line))
    }

    /// Redact build output that embeds JSON alongside ordinary diagnostics.
    pub fn text_with_embedded_json(&self, text: &str) -> String {
        self.embedded_json(text, &mut false)
    }

    fn embedded_json(&self, mut text: &str, private_key: &mut bool) -> String {
        let mut output = String::new();
        while !text.is_empty() {
            let line_end = text.find('\n').map_or(text.len(), |i| i + 1);
            let line = &text[..line_end];
            let mut consumed = 0;
            if !*private_key {
                let mut before_pem = PEM.find(line).map_or(line.len(), |m| m.start());
                let mut scan = 0;
                // A brace inside token="...{...}..." is not the start of an
                // independent diagnostic. Leave the complete value to plain_text.
                let mut value_starts = ASSIGNMENT
                    .captures_iter(line)
                    .filter(|c| sensitive_env_name(&c[1]))
                    .filter_map(|c| c.get(0).map(|m| m.end()))
                    .peekable();
                'objects: while let Some(at) =
                    line[scan..before_pem].find(['{', '[']).map(|at| scan + at)
                {
                    while let Some(start) = value_starts.next_if(|&start| start <= at) {
                        let end = start + quoted_value_end(&line[start..]).unwrap_or(0);
                        if at < end {
                            scan = end;
                            if scan >= before_pem {
                                break 'objects;
                            }
                            continue 'objects;
                        }
                    }
                    let mut json =
                        serde_json::Deserializer::from_str(&text[at..]).into_iter::<Value>();
                    let end = match json.next() {
                        Some(Ok(mut value)) => {
                            let prefix = &line[consumed..at];
                            output.push_str(&self.plain_text(prefix));
                            if ASSIGNMENT
                                .captures_iter(prefix)
                                .last()
                                .is_some_and(|captures| {
                                    captures.get(0).is_some_and(|m| m.end() == prefix.len())
                                        && sensitive_env_name(&captures[1])
                                })
                            {
                                output.push_str(REDACTED);
                            } else {
                                self.value(&mut value);
                                output.push_str(&value.to_string());
                            }
                            at + json.byte_offset()
                        }
                        _ => {
                            // A flat diagnostic label such as "[not JSON]" has a known
                            // boundary and cannot contain a nested candidate. Otherwise
                            // even a syntax/depth error may be inside a sensitive parent.
                            if let Some(label) = line[at..before_pem]
                                .strip_prefix('[')
                                .and_then(|s| s.split_once(']'))
                                .map(|(label, _)| label)
                                .filter(|s| {
                                    !s.is_empty()
                                        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b' ')
                                })
                                .filter(|_| !Self::has_sensitive_assignment(&line[scan..at]))
                            {
                                scan = at + label.len() + 2;
                                continue;
                            }
                            output.push_str(&self.plain_text(&line[consumed..at]));
                            output.push_str(REDACTED);
                            match balanced_end(&text[at..]) {
                                Some(len) => at + len,
                                None => {
                                    for marker in PEM.captures_iter(&text[at..]) {
                                        *private_key = &marker[1] == "BEGIN";
                                    }
                                    if text.ends_with('\n') {
                                        output.push('\n');
                                    }
                                    return output;
                                }
                            }
                        }
                    };
                    for marker in PEM.captures_iter(&text[at..end]) {
                        *private_key = &marker[1] == "BEGIN";
                    }
                    consumed = end;
                    if end >= line_end || *private_key {
                        break;
                    }
                    // Quotes opened inside this JSON belong to it, even when
                    // their plain-text boundary would extend to the end of the line.
                    while value_starts.next_if(|&start| start < consumed).is_some() {}
                    if end > before_pem {
                        before_pem = PEM.find(&line[end..]).map_or(line_end, |m| end + m.start());
                    }
                    scan = end;
                }
            }
            if consumed < line_end {
                output.push_str(
                    &self.outside_pem(&line[consumed..], private_key, |line| self.plain_text(line)),
                );
            }
            text = &text[consumed.max(line_end)..];
        }
        output
    }

    fn outside_pem(
        &self,
        text: &str,
        private_key: &mut bool,
        redact_line: impl Fn(&str) -> String,
    ) -> String {
        let mut output = String::new();
        for line in text.split_inclusive('\n') {
            let mut hidden = *private_key;
            for marker in PEM.captures_iter(line) {
                hidden = true;
                *private_key = &marker[1] == "BEGIN";
            }
            if hidden {
                output.push_str(REDACTED);
                if line.ends_with('\n') {
                    output.push('\n');
                }
            } else {
                output.push_str(&redact_line(line));
            }
        }
        output
    }

    fn plain_text(&self, text: &str) -> String {
        let mut text = assignments(text);
        text = TOKENS.replace_all(&text, REDACTED).into_owned();
        text = HOME
            .replace_all(&text, |matched: &regex::Captures<'_>| {
                if matched[0].ends_with(['/', '\\']) {
                    "<home>/"
                } else if matched[0].ends_with('"') {
                    "<home>\""
                } else if matched[0].ends_with('\'') {
                    "<home>'"
                } else {
                    "<home>"
                }
            })
            .into_owned();
        for secret in &self.0 {
            text = text.replace(secret, REDACTED);
        }
        text
    }
}

// Locate only the outer boundary, never re-enter a failed value as a new
// diagnostic. Unlike deserialization, this does not recurse on the stack.
fn balanced_end(value: &str) -> Option<usize> {
    let mut closers = Vec::new();
    let mut quote = None;
    let mut escaped = false;
    for (i, b) in value.bytes().enumerate() {
        if let Some(q) = quote {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == q {
                quote = None;
            }
            continue;
        }
        match b {
            b'"' | b'\'' => quote = Some(b),
            b'{' => closers.push(b'}'),
            b'[' => closers.push(b']'),
            b'}' | b']' => {
                if closers.pop() != Some(b) {
                    return None;
                }
                if closers.is_empty() {
                    return Some(i + 1);
                }
            }
            _ => (),
        }
    }
    None
}

fn percent_decode(value: &str) -> Option<Vec<u8>> {
    fn escape(bytes: &[u8]) -> Option<u8> {
        let [b'%', hi, lo, ..] = bytes else {
            return None;
        };
        Some((char::from(*hi).to_digit(16)? * 16 + char::from(*lo).to_digit(16)?) as u8)
    }

    let bytes = value.as_bytes();
    let first = bytes
        .windows(3)
        .position(|window| escape(window).is_some())?;
    let mut decoded = bytes[..first].to_vec();
    let mut rest = &bytes[first..];
    while let Some((&byte, tail)) = rest.split_first() {
        if let Some(byte) = escape(rest) {
            decoded.push(byte);
            rest = &rest[3..];
        } else {
            decoded.push(byte);
            rest = tail;
        }
    }
    Some(decoded)
}

fn credential_segment(part: &str) -> bool {
    let part = part.trim_end_matches('.').to_ascii_lowercase();
    part == ".docker"
        || part.split('.').any(|stem| {
            matches!(
                stem,
                "netrc"
                    | "_netrc"
                    | "npmrc"
                    | "pypirc"
                    | "aws"
                    | "ssh"
                    | "gnupg"
                    | "kube"
                    | "id_rsa"
                    | "id_dsa"
                    | "id_ecdsa"
                    | "id_ed25519"
            ) || sensitive_env_name(stem)
                || stem.split(['-', '_']).any(|word| {
                    matches!(
                        word,
                        "credential"
                            | "credentials"
                            | "password"
                            | "passwd"
                            | "secret"
                            | "secrets"
                            | "token"
                    )
                })
        })
        || [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"]
            .iter()
            .any(|ext| part.ends_with(ext))
}

// Match the harvest scanner's 32-character token and Shannon entropy thresholds.
fn high_entropy(token: &str) -> bool {
    let mut counts = [0_u64; 128];
    for byte in token.bytes() {
        counts[usize::from(byte)] += 1;
    }
    let len = token.len() as f64;
    counts
        .into_iter()
        .filter(|&count| count != 0)
        .map(|count| {
            let p = count as f64 / len;
            -p * p.log2()
        })
        .sum::<f64>()
        >= 4.0
}

pub fn sensitive_env_name(key: &str) -> bool {
    let key: String = key
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .map(|ch| ch.to_ascii_lowercase())
        .collect();
    matches!(
        key.as_str(),
        "env"
            | "envvars"
            | "environment"
            | "envvalues"
            | "authorization"
            | "credentials"
            | "cookie"
            | "setcookie"
            | "passwd"
            | "pwd"
    ) || [
        "apikey",
        "accesskey",
        "accesskeyid",
        "password",
        "privatekey",
        "credential",
        "databaseurl",
        "connectionstring",
        "secret",
        "token",
    ]
    .iter()
    .any(|suffix| key.ends_with(suffix))
}

// A serialized log can retain escapes on its opening delimiter. Never let
// either scanner restart inside the value at a space or an embedded brace.
fn quoted_value_end(value: &str) -> Option<usize> {
    let mut bytes = value.bytes().enumerate().skip_while(|(_, b)| *b == b'\\');
    let (opening, quote @ (b'"' | b'\'')) = bytes.next()? else {
        return None;
    };
    // An escaped opener is not a delimiter at this decoding level. A bare
    // quote later in an embedded object cannot establish its closing boundary.
    if !opening.is_multiple_of(2) {
        return Some(value.find(['\r', '\n']).unwrap_or(value.len()));
    }
    let mut backslashes = 0usize;
    for (at, byte) in bytes {
        match byte {
            b'\r' | b'\n' => return Some(at),
            b'\\' => backslashes += 1,
            b if b == quote && backslashes.is_multiple_of(2) => return Some(at + 1),
            _ => backslashes = 0,
        }
    }
    Some(value.len())
}

fn assignments(line: &str) -> String {
    let mut output = String::new();
    let mut written = 0;
    for captures in ASSIGNMENT.captures_iter(line) {
        let value_start = captures.get(0).map_or(0, |m| m.end());
        let key = &captures[1];
        if value_start <= written || !sensitive_env_name(key) {
            continue;
        }
        let value = &line[value_start..];
        let end = if let Some(end) = quoted_value_end(value) {
            end
        } else if key.eq_ignore_ascii_case("authorization") || key.eq_ignore_ascii_case("cookie") {
            value.find(['\r', '\n']).unwrap_or(value.len())
        } else {
            value
                .find(|ch: char| ch.is_whitespace() || matches!(ch, ';' | ',' | '|' | '&'))
                .unwrap_or(value.len())
        };
        if end > 0 {
            output.push_str(&line[written..value_start]);
            output.push_str(REDACTED);
            written = value_start + end;
        }
    }
    output.push_str(&line[written..]);
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_never_echoes_an_overwritten_value() {
        let redact = Redactor(vec![]);
        let raw = r#"{"message":{"token":"overwritten value"},"message":"public"}"#;
        assert_eq!(redact.text(raw), r#"{"message":"public"}"#);
    }

    #[test]
    fn quotes_inside_consumed_json_do_not_hide_the_next_object() {
        let redact = Redactor(vec![]);
        let line = concat!(
            r#"{"log":"token=\"inside\""}"#,
            r#"{"credentials":["first","private tail"],"ok":true}"#,
            r#" token="before {} private suffix"; done"#,
        );
        let expected = concat!(
            r#"{"log":"token=<redacted>"}"#,
            r#"{"credentials":"<redacted>","ok":true}"#,
            " token=<redacted>; done",
        );
        assert_eq!(redact.text_with_embedded_json(line), expected);
        assert_eq!(redact.text(line), expected);
    }

    #[test]
    fn escaped_quoted_assignments_in_json_strings_keep_the_entire_record_private() {
        let redact = Redactor(vec![]);
        for quote in [r#"\""#, r"\'", r#"\\\""#, r"\\\'"] {
            for braces in ["{}", "{not json}", "[{}]", r#"{"k":"v's private suffix"}"#] {
                let log = format!("token={quote}prefix {braces} private suffix{quote}\npublic");
                let expected = "token=<redacted>\npublic";
                assert_eq!(redact.text(&log), expected);
                let outer = serde_json::json!({"log": log, "status":"ok"});
                let safe = serde_json::json!({"log":expected, "status":"ok"});
                assert_eq!(
                    redact.text_with_embedded_json(&outer.to_string()),
                    safe.to_string()
                );
                let twice = serde_json::json!({"record": outer.to_string()});
                assert_eq!(
                    redact.text(&twice.to_string()),
                    serde_json::json!({"record": safe.to_string()}).to_string()
                );
            }
        }
    }

    #[test]
    fn assignment_scanners_use_backslash_parity_at_the_current_decoding_level() {
        let redact = Redactor(vec![]);
        for quote in ['"', '\''] {
            for opening in 0..=3 {
                for closing in 0..=3 {
                    let delimiter = format!("{}{quote}", "\\".repeat(opening));
                    let log = format!(
                        "{delimiter}token{delimiter}: {delimiter}first\\{quote} {{}} \
                         second\\\\\\{quote} [1] private tail{}{quote}; after\nnext",
                        "\\".repeat(closing)
                    );
                    let suffix = if opening.is_multiple_of(2) && closing.is_multiple_of(2) {
                        "; after"
                    } else {
                        ""
                    };
                    let expected = format!("{delimiter}token{delimiter}: <redacted>{suffix}\nnext");
                    assert_eq!(redact.text(&log), expected);
                    assert_eq!(redact.text_with_embedded_json(&log), expected);
                    let outer = serde_json::json!({"log":log, "ok":true});
                    assert_eq!(
                        redact.text(&outer.to_string()),
                        serde_json::json!({"log":expected, "ok":true}).to_string()
                    );
                }
            }
        }
    }

    #[test]
    fn embedded_json_redacts_multiline_values_and_preserves_surrounding_diagnostics() {
        let redact = Redactor(vec![]);
        let text = r#"warning [not JSON] payload {
  "items": [{
    "api\u004bey"
       :
       "split-value-fixture", "message": "detail kept"
  }],
  "credentials":
    {"arbitrary": ["nested-value-fixture"]}
} done {"token":
 "another-value-fixture"} finished
"#;
        let output = redact.text_with_embedded_json(text);
        for hidden in [
            "split-value-fixture",
            "nested-value-fixture",
            "another-value-fixture",
        ] {
            assert!(!output.contains(hidden), "{output}");
        }
        for kept in [
            "warning [not JSON] payload",
            "detail kept",
            "done",
            "finished",
        ] {
            assert!(output.contains(kept), "{output}");
        }
        assert!(!redact
            .text_with_embedded_json("partial {\n\"credentials\": [\n\"partial-value-fixture\"\n")
            .contains("partial-value-fixture"));
        let mixed = r#"payload {"privateKey":"-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----"} {
  "token": "after-pem-value-fixture",
  "message": "after-PEM detail"
}"#;
        let output = redact.text_with_embedded_json(mixed);
        assert!(!output.contains("after-pem-value-fixture"), "{output}");
        assert!(output.contains("after-PEM detail"), "{output}");
    }

    #[test]
    fn embedded_json_depth_and_syntax_errors_never_restart_inside_credentials() {
        let redact = Redactor(vec![]);
        let deep = format!(
            "{{\n\"credentials\": [\"outer-fixture\",\n{}{{\"ordinary\":\"inner-fixture\"}}{}]}}",
            "[".repeat(192),
            "]".repeat(192),
        );
        assert!(matches!(serde_json::from_str::<Value>(&deep),
            Err(error) if error.to_string().contains("recursion limit")));
        for input in [
            deep.as_str(),
            "{\n\"credentials\": [invalid,\n{\"ordinary\":\"inner-fixture\"}]}",
        ] {
            assert_eq!(
                redact.text_with_embedded_json(&format!(
                    "diagnostic {input}\nerror[E0308]: type mismatch\n"
                )),
                "diagnostic <redacted>\nerror[E0308]: type mismatch\n"
            );
        }
    }

    #[test]
    fn serialized_diagnostic_strings_share_the_outer_failure_boundary() {
        let redact = Redactor(vec![]);
        let deep = format!(
            r#"{{"credentials":["first",{}"last, private suffix"{}]}}"#,
            "[".repeat(192),
            "]".repeat(192),
        );
        for inner in [
            deep.as_str(),
            r#"{"credentials":[bad,"quoted } ]","private suffix"]}"#,
        ] {
            let outer = serde_json::json!({"log": format!("check {inner}\nerror: type mismatch")});
            let expected = serde_json::json!({"log":"check <redacted>\nerror: type mismatch"});
            assert_eq!(redact.text(&outer.to_string()), expected.to_string());
            assert_eq!(redact.text(inner), REDACTED);
        }
        let quoted =
            serde_json::json!({"log":r#"token="prefix {unparsed} private suffix"; error"#});
        assert_eq!(
            redact.text(&quoted.to_string()),
            r#"{"log":"token=<redacted>; error"}"#
        );
        let mut split = serde_json::json!([
            "{ invalid -----BEGIN PRIVATE KEY-----",
            "private suffix",
            "-----END PRIVATE KEY-----",
            "public"
        ]);
        redact.value(&mut split);
        assert_eq!(
            split,
            serde_json::json!([REDACTED, REDACTED, REDACTED, "public"])
        );
    }

    #[test]
    fn locations_hide_credentials_but_keep_ordinary_paths() {
        let redactor = Redactor(vec![]);
        let opaque = ["Q8fXzM1h", "YtJs5LUv", "b2cWdZp6", "T0nGk7ER"].concat();
        for path in [
            "https://fixture:example%40host/file".into(),
            "refs/user%40example.test".into(),
            "config/%61pi%5Fkey%3Dfixture".into(),
            "config/api%255fkey%253dfixture".into(),
            "inbox%2fcredentials%2fdata.json".into(),
            "inbox/.env.local:18".into(),
            "src\\private\\id_ed25519".into(),
            "fixtures/credentials/client.json".into(),
            "failure opening [./.npmrc]".into(),
            format!("cache/{opaque}/data.txt"),
            format!(
                "cache/{}%2F{}%2F{}/data.txt",
                &opaque[..10],
                &opaque[10..20],
                &opaque[20..]
            ),
            format!("cache/{}%252F{}/data.txt", &opaque[..16], &opaque[16..]),
            "f".repeat(64),
        ] {
            assert_eq!(redactor.location(&path), REDACTED_PATH);
        }
        for path in [
            "common/HEAD",
            "src/@types/index.ts",
            "dir/hello%20world.txt:4",
            "dir/.dockerignore",
        ] {
            assert_eq!(redactor.location(path), path);
        }
    }
}
