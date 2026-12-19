use std::ops::Range;

pub const SECRET_RULES_SHA256: &str =
    "df24dbe281f52f07120e4a19444c5c60b1e40642aa6540941829d78386ea36f3";
pub const OSS_RULES_SHA256: &str =
    "a908800056fdddf894df024f33399142bc0a034d3b6ca99d24be81b16cc958b0";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rejection {
    pub rule_id: &'static str,
    pub line: usize,
}

type Matcher = fn(&str) -> Option<usize>;

const RULES: [(&str, Matcher); 8] = [
    ("provider-credential", provider),
    ("bearer-credential", bearer),
    ("pem-private-key", pem),
    ("user-home-path", home),
    ("credential-url", credential_url),
    ("credential-assignment", assignment),
    ("private-endpoint", |s| {
        let range = private_ranges(s).next()?;
        Some(
            s[..range.start]
                .char_indices()
                .next_back()
                .map_or(0, |(i, _)| i),
        )
    }),
    ("oss-local-endpoint-or-user", oss),
];

/// Scan trace content without the repository scripts' path filters or exemptions.
/// Returns only the rule id and one-based physical line, never the match.
pub fn self_check(text: &str) -> Option<Rejection> {
    RULES.iter().find_map(|&(rule_id, find)| {
        let offset = find(text)?;
        Some(Rejection {
            rule_id,
            line: 1 + text.as_bytes()[..offset]
                .iter()
                .filter(|&&b| b == b'\n')
                .count(),
        })
    })
}

/// Check credentials independently: an earlier home-path hit must not hide one.
pub(crate) fn credential_hit(text: &str, line: usize) -> Option<Rejection> {
    RULES.iter().find_map(|&(rule_id, find)| {
        if matches!(
            rule_id,
            "user-home-path" | "private-endpoint" | "oss-local-endpoint-or-user"
        ) {
            return None;
        }
        find(text).map(|_| Rejection { rule_id, line })
    })
}

// ECMAScript character classes are not Rust's Unicode word/whitespace classes.
pub(crate) fn space(ch: char) -> bool {
    matches!(
        ch,
        '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
    )
}

fn word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn fold(ch: char) -> char {
    match ch {
        '\u{17f}' => 's',
        '\u{212a}' => 'k',
        _ => ch.to_ascii_lowercase(),
    }
}

fn ascii_prefix_i(text: &str, pattern: &str) -> Option<usize> {
    let mut chars = text.char_indices();
    let mut end = 0;
    for expected in pattern.chars() {
        let (i, ch) = chars.next()?;
        if fold(ch) != expected {
            return None;
        }
        end = i + ch.len_utf8();
    }
    Some(end)
}

fn starts_word(bytes: &[u8], i: usize) -> bool {
    i == 0 || !word(bytes[i - 1])
}

fn provider(text: &str) -> Option<usize> {
    provider_ranges(text).next().map(|range| range.start)
}

pub(crate) fn provider_ranges(text: &str) -> impl Iterator<Item = Range<usize>> + '_ {
    let bytes = text.as_bytes();
    let mut resume = 0;
    bytes.iter().enumerate().filter_map(move |(i, &b)| {
        if i < resume || !matches!(b, b's' | b'g' | b'A') || !starts_word(bytes, i) {
            return None;
        }
        let (prefix, min, fixed) = match &bytes[i..] {
            [b's', b'k', b'-', ..] => (3, 16, false),
            [b'g', b'h', b'p' | b'o' | b'u' | b's' | b'r', b'_', ..] => (4, 16, false),
            tail if tail.starts_with(b"github_pat_") => (11, 16, false),
            [b'A', b'I', b'z', b'a', ..] => (4, 28, false),
            tail if tail.starts_with(b"AKIA") || tail.starts_with(b"ASIA") => (4, 16, true),
            _ => return None,
        };
        let tail = &bytes[i + prefix..];
        let count = tail
            .iter()
            .take(if fixed { min } else { tail.len() })
            .take_while(|&&b| {
                if fixed {
                    b.is_ascii_uppercase() || b.is_ascii_digit()
                } else {
                    word(b) || b == b'-'
                }
            })
            .count();
        // A greedy run may backtrack across a hyphen to satisfy the final boundary.
        if count >= min
            && (min..=count)
                .rev()
                .any(|end| word(tail[end - 1]) != tail.get(end).is_some_and(|&b| word(b)))
        {
            resume = i + prefix + count;
            Some(i..resume)
        } else {
            None
        }
    })
}

fn bearer(text: &str) -> Option<usize> {
    // The /iu mirror folds two additional word characters. The writer can
    // safely mask tokens at all ASCII boundaries, including those two.
    bearer_ranges(text)
        .find(|range| !text[..range.start].ends_with(['\u{17f}', '\u{212a}']))
        .map(|range| range.start)
}

pub(crate) fn bearer_ranges(text: &str) -> impl Iterator<Item = Range<usize>> + '_ {
    text.char_indices().filter_map(move |(i, ch)| {
        if fold(ch) != 'b' || !starts_word(text.as_bytes(), i) {
            return None;
        }
        let end = i + ascii_prefix_i(&text[i..], "bearer")?;
        let tail = &text[end..];
        if !tail.starts_with([' ', '\t']) {
            return None;
        }
        let body = tail.trim_start_matches([' ', '\t']);
        let allowed = |ch| fold(ch).is_ascii_alphanumeric() || "._~+/-".contains(ch);
        let rest = body.trim_start_matches(allowed);
        let token = &body[..body.len() - rest.len()];
        let end = text.len() - rest.trim_start_matches('=').len();
        (token.chars().count() >= 16).then_some(i..end)
    })
}

// The shared redactor tracks both markers across fields, even without a body.
// Keep this writer guard separate from the script's narrower PEM detector.
pub(crate) fn has_pem_marker(text: &str) -> bool {
    text.match_indices("PRIVATE KEY-----").any(|(i, _)| {
        let Some((_, label)) = text[..i].rsplit_once("-----") else {
            return false;
        };
        (label.starts_with("BEGIN ") || label.starts_with("END "))
            && label
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b' ')
    })
}

pub(crate) fn pem(text: &str) -> Option<usize> {
    for (i, marker) in text.match_indices("-----BEGIN ") {
        let tail = &text[i + marker.len()..];
        let label_end = tail
            .bytes()
            .take_while(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || *b == b' ')
            .count();
        if !tail[..label_end].ends_with("PRIVATE KEY") {
            continue;
        }
        let Some(rest) = tail[label_end..].strip_prefix("-----") else {
            continue;
        };
        let rest = rest.trim_start_matches([' ', '\t']);
        let body = ["\r\n", "\n", r"\r\n", r"\n"]
            .iter()
            .find_map(|separator| rest.strip_prefix(separator));
        if body.is_some_and(|body| {
            body.trim_start_matches([' ', '\t'])
                .bytes()
                .take(8)
                .take_while(|b| b.is_ascii_alphanumeric() || b"+/=".contains(b))
                .count()
                == 8
        }) {
            return Some(i);
        }
    }
    None
}

fn home(text: &str) -> Option<usize> {
    let mut prev = None;
    for (i, ch) in text.char_indices() {
        let left = prev;
        prev = Some((i, ch));
        let allowed = left.is_none_or(|(_, p)| space(p) || "\"'=(\u{60}".contains(p));
        let tail = &text[i..];
        let user = if ch == '/' && allowed {
            ["users/", "home/"]
                .iter()
                .find_map(|prefix| ascii_prefix_i(&tail[1..], prefix))
                .map(|n| &tail[1 + n..])
        } else if fold(ch).is_ascii_alphabetic() {
            fn windows_user(tail: &str) -> Option<&str> {
                let path = tail.strip_prefix(':')?;
                if !path.starts_with(['\\', '/']) {
                    return None;
                }
                let path = path.trim_start_matches(['\\', '/']);
                let path = &path[ascii_prefix_i(path, "users")?..];
                path.starts_with(['\\', '/'])
                    .then(|| path.trim_start_matches(['\\', '/']))
            }
            windows_user(&tail[ch.len_utf8()..])
        } else {
            None
        };
        if user
            .and_then(|name| name.chars().next())
            .is_some_and(|u| !space(u) && !"/\\<>\"'\u{60}".contains(u))
        {
            return Some(if ch == '/' {
                left.map_or(0, |(i, _)| i)
            } else {
                i
            });
        }
    }
    None
}

fn credential_url(text: &str) -> Option<usize> {
    url_userinfo(text).find_map(|(start, range)| {
        let host = &text[range.end + 1..];
        let (user, password) = text[range].split_once(':')?;
        (!user.is_empty()
            && !password.is_empty()
            && host
                .chars()
                .next()
                .is_some_and(|ch| !space(ch) && ch != '/'))
        .then_some(start)
    })
}

// The script stops at the first '@'; only the writer looks for the last one.
pub(crate) fn url_userinfo(text: &str) -> impl Iterator<Item = (usize, Range<usize>)> + '_ {
    text.match_indices("://").filter_map(move |(i, _)| {
        let scheme =
            text[..i].rsplit(|ch| !fold(ch).is_ascii_alphanumeric() && !"+.-".contains(ch));
        let start = scheme.take(1).find_map(|s| {
            s.find(|ch: char| fold(ch).is_ascii_alphabetic())
                .map(|offset| i - s.len() + offset)
        })?;
        let authority = i + 3;
        let end = authority + text[authority..].find(|ch| space(ch) || "/@".contains(ch))?;
        (text.as_bytes()[end] == b'@' && end > authority).then_some((start, authority..end))
    })
}

pub(crate) fn sensitive(name: &str) -> bool {
    const SUFFIXES: [&str; 15] = [
        "apikey",
        "api_key",
        "api-key",
        "accesskey",
        "access_key",
        "access-key",
        "token",
        "secret",
        "password",
        "passwd",
        "privatekey",
        "private_key",
        "private-key",
        "databaseurl",
        "connectionstring",
    ];
    // Assignment names only contain ASCII. Check the optional separators independently.
    let name = name.to_ascii_lowercase();
    SUFFIXES.iter().any(|suffix| name.ends_with(suffix))
        || [
            "database_url",
            "database-url",
            "connection_string",
            "connection-string",
        ]
        .iter()
        .any(|suffix| name.ends_with(suffix))
        || ["id", "_id", "-id"].iter().any(|suffix| {
            name.strip_suffix(suffix).is_some_and(|stem| {
                ["accesskey", "access_key", "access-key"]
                    .iter()
                    .any(|key| stem.ends_with(key))
            })
        })
}

fn exempt(value: &str) -> bool {
    if let Some(rest) = value.strip_prefix('$') {
        return !rest.is_empty() && !rest.chars().any(space);
    }
    if let Some(end) = ascii_prefix_i(value, "process.env.") {
        return !value[end..].is_empty()
            && value[end..]
                .chars()
                .all(|ch| fold(ch).is_ascii() && word(fold(ch) as u8));
    }
    ["true", "false", "null", "changeme", "redacted", "example"]
        .iter()
        .any(|candidate| ascii_prefix_i(value, candidate) == Some(value.len()))
}

struct Assignment<'a> {
    start: usize,
    end: usize,
    name: &'a str,
    value: Range<usize>,
}

fn parse_assignment(text: &str, start: usize, mut pos: usize) -> Option<Assignment<'_>> {
    let b = text.as_bytes();
    if matches!(b.get(pos), Some(b'"' | b'\'')) {
        pos += 1;
    }
    let name_start = pos;
    if !matches!(b.get(pos), Some(b'A'..=b'Z' | b'a'..=b'z' | b'_')) {
        return None;
    }
    while b.get(pos).is_some_and(|&b| word(b) || b".-".contains(&b)) {
        pos += 1;
    }
    let name = &text[name_start..pos];
    if matches!(b.get(pos), Some(b'"' | b'\'')) {
        pos += 1;
    }
    pos += text[pos..].len() - text[pos..].trim_start_matches([' ', '\t']).len();
    if !matches!(b.get(pos), Some(b'=' | b':')) {
        return None;
    }
    pos += 1;
    pos += text[pos..].len() - text[pos..].trim_start_matches([' ', '\t']).len();
    let value_start = pos;
    let (value, end) = if let Some(&quote @ (b'"' | b'\'')) = b.get(pos) {
        let rest = &text[pos + 1..];
        let close = rest.find([char::from(quote), '\r', '\n'])? + pos + 1;
        if close == pos + 1 || b[close] != quote {
            return None;
        }
        (pos + 1..close, close + 1)
    } else {
        let end = pos
            + text[pos..]
                .find(|c| space(c) || ",;&|\"'<>".contains(c))
                .unwrap_or(text.len() - pos);
        if end == pos {
            return None;
        }
        (value_start..end, end)
    };
    Some(Assignment {
        start,
        end,
        name,
        value,
    })
}

pub(crate) fn sensitive_assignments(
    text: &str,
    scan_nested: bool,
) -> impl Iterator<Item = (usize, Range<usize>)> + '_ {
    let mut chars = text.char_indices();
    let mut resume = 0;
    std::iter::from_fn(move || {
        for (i, ch) in chars.by_ref() {
            if i < resume {
                continue;
            }
            let matched = (i == 0)
                .then(|| parse_assignment(text, i, i))
                .flatten()
                .or_else(|| {
                    if !(ch.is_ascii() && (word(ch as u8) || ".-".contains(ch))) {
                        parse_assignment(text, i, i + ch.len_utf8())
                    } else {
                        None
                    }
                });
            if let Some(hit) = matched {
                // The /g mirror skips even non-sensitive values. The writer
                // also looks inside them, e.g. a quoted diagnostic message.
                let secret = sensitive(hit.name);
                if secret || !scan_nested {
                    resume = hit.end;
                }
                if secret && !exempt(&text[hit.value.clone()]) {
                    return Some((hit.start, hit.value));
                }
            }
        }
        None
    })
}

fn assignment(text: &str) -> Option<usize> {
    sensitive_assignments(text, false)
        .next()
        .map(|(start, _)| start)
}

fn endpoint(tail: &str) -> Option<usize> {
    let mut end = 0;
    for octet in 0..4 {
        let len = tail[end..]
            .bytes()
            .take(3)
            .take_while(u8::is_ascii_digit)
            .count();
        let part = &tail[end..end + len];
        if len == 0 {
            return None;
        }
        end += len;
        if octet != 3 {
            if tail.as_bytes().get(end) != Some(&b'.') {
                return None;
            }
            end += 1;
        }
        match octet {
            0 if !matches!(part, "10" | "127" | "192" | "172") => return None,
            1 if tail.starts_with("192.") && part != "168" => return None,
            1 if tail.starts_with("172.")
                && (len != 2 || !part.parse::<u8>().is_ok_and(|n| (16..=31).contains(&n))) =>
            {
                return None;
            }
            _ => {}
        }
    }
    Some(end)
}

fn private_ranges(text: &str) -> impl Iterator<Item = Range<usize>> + '_ {
    endpoints(text, |after| {
        after.is_empty()
            || after
                .chars()
                .next()
                .is_some_and(|ch| space(ch) || "/\"'<>".contains(ch))
            || matches!(after.as_bytes(), [b':', b'0'..=b'9', ..])
    })
}

/// The writer also covers punctuation, including a sentence-final dot, but
/// never masks just the first four components of a longer numeric address.
pub(crate) fn private_redactions(text: &str) -> impl Iterator<Item = Range<usize>> + '_ {
    endpoints(text, |after| {
        let tail = after.as_bytes();
        !matches!(tail, [b'0'..=b'9', ..] | [b'.', b'0'..=b'9', ..])
    })
}

fn endpoints(text: &str, boundary: fn(&str) -> bool) -> impl Iterator<Item = Range<usize>> + '_ {
    let bytes = text.as_bytes();
    bytes.iter().enumerate().filter_map(move |(i, &b)| {
        if b != b'1' || (i > 0 && (bytes[i - 1].is_ascii_digit() || bytes[i - 1] == b'.')) {
            return None;
        }
        let end = i + endpoint(&text[i..])?;
        if !boundary(&text[end..]) {
            return None;
        }
        // Strip the optional numeric port as well, but not a URL path.
        let port = text[end..].strip_prefix(':').map_or(0, |tail| {
            tail.bytes().take_while(u8::is_ascii_digit).count()
        });
        Some(i..if port == 0 { end } else { end + 1 + port })
    })
}

pub(crate) fn numeric_home_ranges(text: &str) -> impl Iterator<Item = Range<usize>> + '_ {
    fn separator(tail: &str) -> Option<&str> {
        tail.strip_prefix(r"\\")
            .or_else(|| tail.strip_prefix(['\\', '/']))
    }
    text.char_indices().filter_map(|(i, ch)| {
        if !ch.is_ascii_alphabetic() {
            return None;
        }
        let tail = separator(text[i + 1..].strip_prefix(':')?)?;
        let tail = tail.strip_prefix(['U', 'u'])?.strip_prefix("sers")?;
        let tail = separator(tail)?;
        let digits = tail.bytes().take_while(u8::is_ascii_digit).count();
        (digits > 0).then_some(i..text.len() - tail.len() + digits)
    })
}

fn oss(text: &str) -> Option<usize> {
    const LOCAL: &str = concat!("127", ".0.0.1", ":18765");
    text.find(LOCAL)
        .into_iter()
        .chain(numeric_home_ranges(text).next().map(|r| r.start))
        .min()
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    use super::RULES;

    #[derive(Deserialize)]
    struct Corpus {
        synthetic: bool,
        cases: Vec<Case>,
    }

    #[derive(Deserialize)]
    struct Case {
        name: String,
        text: String,
        rules: Vec<String>,
    }

    #[test]
    fn mirrored_rules_match_the_corpus() -> Result<(), serde_json::Error> {
        let corpus: Corpus =
            serde_json::from_str(include_str!("../tests/fixtures/selfcheck_corpus.json"))?;
        assert!(corpus.synthetic);
        for case in corpus.cases {
            let hits: Vec<_> = RULES
                .iter()
                .filter_map(|&(id, check)| check(&case.text).map(|_| id))
                .collect();
            assert_eq!(hits, case.rules, "{}", case.name);
        }
        Ok(())
    }
}
