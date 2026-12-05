use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

const REDACTED: &str = "<redacted>";

static ASSIGNMENT: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r#"(?:\\?["'])?\b([a-zA-Z_][a-zA-Z0-9_.-]*)(?:\\?["'])?[ \t]*[:=][ \t]*"#)
});
static QUOTED: LazyLock<Regex> =
    LazyLock::new(|| pattern(r#"^(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')"#));
static TOKENS: LazyLock<Regex> = LazyLock::new(|| {
    pattern(
        r"\b(?:(?:sk-|ghp_|github_pat_|AIza)[A-Za-z0-9_-]{8,}|(?i:Bearer)[ \t]+[A-Za-z0-9._~+/-]+=*)",
    )
});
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
            Value::String(text) => *text = self.stream_text(text, private_key),
            _ => {}
        }
    }

    pub fn text(&self, text: &str) -> String {
        self.stream_text(text, &mut false)
    }

    /// Keep PEM state across records of the same transcript.
    pub fn stream_text(&self, text: &str, private_key: &mut bool) -> String {
        if !*private_key && !PEM.is_match(text) {
            if let Ok(mut value @ (Value::Object(_) | Value::Array(_))) = serde_json::from_str(text)
            {
                let original = value.clone();
                self.value_inner(&mut value, private_key);
                return if value == original {
                    text.to_owned()
                } else {
                    value.to_string()
                };
            }
        }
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
                output.push_str(&self.plain_text(line));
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
        let end = if let Some(quoted) = QUOTED.find(value) {
            quoted.end()
        } else if value.starts_with(['\'', '"'])
            || value.starts_with("\\\"")
            || value.starts_with("\\'")
            || key.eq_ignore_ascii_case("authorization")
            || key.eq_ignore_ascii_case("cookie")
        {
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
