use arr_kernel_api::verify::{UntrustedVerifyLog, MAX_VERIFY_EXCERPT_BYTES};
use arr_types::redact::Redactor;

const OPEN: &str = "<verifier-log untrusted=\"true\">\n";
const CLOSE: &str = "</verifier-log>";
const OMITTED: &str = "[Log or affected files truncated]\n";
pub(super) const MIDDLE_OMITTED: &str =
    "[Middle of verifier log omitted; inspect full verifier archive]";
const HEAD_LINES: usize = 40;
const TAIL_LINES: usize = 160;
const DIAGNOSTIC_LINES: usize = 60;
const FILE_BUDGET: usize = 2048;

/// Redact before selecting lines, so a PEM block spanning an omitted region is still hidden.
pub fn clip_verify_log(log: &[u8], files: &[String], redact: &Redactor) -> UntrustedVerifyLog {
    clip_redacted_verify_log(&redact_verify_log(log, redact), files, redact)
}

/// A single pipe's transcript. Do not join pipes until both have been redacted.
pub(super) fn redact_verify_log(log: &[u8], redact: &Redactor) -> String {
    let raw = normalize_log(log);
    strip_ansi(&redact.text_with_embedded_json(&raw))
}

pub(super) fn normalize_log(log: &[u8]) -> String {
    strip_ansi(&decode_log(log))
}

pub(super) fn clip_redacted_verify_log(
    text: &str,
    files: &[String],
    redact: &Redactor,
) -> UntrustedVerifyLog {
    let middle_omitted = text.lines().any(|line| line == MIDDLE_OMITTED);
    let lines: Vec<_> = text.lines().collect();
    let line_count = lines.len();
    let tail = line_count.saturating_sub(TAIL_LINES);
    let mut keep = vec![false; line_count];
    keep[..HEAD_LINES.min(line_count)].fill(true);
    keep[tail..].fill(true);
    for (at, _) in lines
        .iter()
        .enumerate()
        .filter(|(at, line)| *at >= HEAD_LINES && *at < tail && diagnostic(line))
        .take(DIAGNOSTIC_LINES)
    {
        keep[at.saturating_sub(3)..(at + 4).min(line_count)].fill(true);
    }
    let selected: Vec<_> = lines
        .into_iter()
        .zip(keep)
        .filter_map(|(line, keep)| keep.then_some(line))
        .collect();
    let (files, files_clipped) = render_files(files, redact);
    let budget = MAX_VERIFY_EXCERPT_BYTES - OPEN.len() - CLOSE.len() - files.len() - selected.len();
    let mut sizes: Vec<_> = selected.iter().map(|line| escaped_len(line)).collect();
    let truncated = middle_omitted
        || selected.len() != line_count
        || files_clipped
        || sizes.iter().sum::<usize>() > budget;
    let cap = if truncated {
        fair_line_cap(&mut sizes, budget - OMITTED.len())
    } else {
        budget
    };

    let mut excerpt = String::with_capacity(MAX_VERIFY_EXCERPT_BYTES.min(text.len() + 256));
    excerpt.push_str(OPEN);
    if truncated {
        excerpt.push_str(OMITTED);
    }
    excerpt.push_str(&files);
    for line in selected {
        push_line(&mut excerpt, line, cap);
        excerpt.push('\n');
    }
    excerpt.push_str(CLOSE);
    UntrustedVerifyLog { excerpt, truncated }
}

fn diagnostic(line: &str) -> bool {
    if line == MIDDLE_OMITTED
        || line.trim_start().starts_with("-->")
        || line.trim_start().starts_with("E   ")
        || line.trim_start().starts_with('\u{25cf}')
    {
        return true;
    }
    let line = line.to_ascii_lowercase();
    ["error", "fail", "panic", "exception", "fatal", "assertion"]
        .iter()
        .any(|word| line.contains(word))
}

fn fair_line_cap(sizes: &mut [usize], mut budget: usize) -> usize {
    sizes.sort_unstable();
    for (index, &size) in sizes.iter().enumerate() {
        let share = budget / (sizes.len() - index);
        if size > share {
            return share;
        }
        budget -= size;
    }
    sizes.last().copied().unwrap_or_default()
}

fn render_files(files: &[String], redact: &Redactor) -> (String, bool) {
    if files.is_empty() {
        return (String::new(), false);
    }
    let mut output = String::from("Affected files:\n");
    let mut truncated = false;
    for file in files {
        let available = FILE_BUDGET - output.len();
        if available <= 6 {
            return (output, true);
        }
        let file = redact.text(&strip_ansi(file)).replace(['\n', '\t'], " ");
        output.push_str("- ");
        truncated |= push_line(&mut output, &file, (available - 3).min(512));
        output.push('\n');
    }
    (output, truncated)
}

fn escaped(ch: char) -> Option<&'static str> {
    match ch {
        '&' => Some("&amp;"),
        '<' => Some("&lt;"),
        '>' => Some("&gt;"),
        _ => None,
    }
}

fn width(ch: char) -> usize {
    escaped(ch).map_or_else(|| ch.len_utf8(), str::len)
}

fn escaped_len(text: &str) -> usize {
    text.chars().map(width).sum()
}

fn push_prefix(output: &mut String, text: &str, mut budget: usize) {
    for ch in text.chars() {
        let bytes = width(ch);
        if bytes > budget {
            break;
        }
        budget -= bytes;
        if let Some(entity) = escaped(ch) {
            output.push_str(entity);
        } else {
            output.push(ch);
        }
    }
}

fn push_line(output: &mut String, line: &str, budget: usize) -> bool {
    if escaped_len(line) <= budget {
        push_prefix(output, line, budget);
        return false;
    }
    if budget >= 3 {
        let front = (budget - 3) / 2;
        let back = budget - 3 - front;
        push_prefix(output, line, front);
        output.push_str("...");
        let mut bytes = 0;
        let mut start = line.len();
        for (index, ch) in line.char_indices().rev() {
            bytes += width(ch);
            if bytes > back {
                break;
            }
            start = index;
        }
        push_prefix(output, &line[start..], back);
    }
    true
}

fn decode_log(mut bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len());
    while let Err(error) = std::str::from_utf8(bytes) {
        let (valid, rest) = bytes.split_at(error.valid_up_to());
        text.push_str(std::str::from_utf8(valid).unwrap_or_default());
        if let Some(&b @ 0x80..=0x9f) = rest.first() {
            text.push(char::from(b));
            bytes = &rest[1..];
        } else {
            text.push('\u{fffd}');
            bytes = &rest[error.error_len().unwrap_or(rest.len())..];
        }
    }
    text.push_str(std::str::from_utf8(bytes).unwrap_or_default());
    text
}

fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        let sequence = if ch == '\x1b' {
            match chars.next_if(|next| (' '..='~').contains(next)) {
                Some('[') => '\u{009b}',
                Some(']') => '\u{009d}',
                Some('P' | 'X' | '^' | '_') => '\u{0090}',
                Some(' '..='/') => {
                    while chars.next_if(|next| (' '..='/').contains(next)).is_some() {}
                    chars.next_if(|next| ('0'..='~').contains(next));
                    continue;
                }
                _ => continue,
            }
        } else {
            ch
        };
        match sequence {
            '\u{009b}' => {
                while chars.next_if(|next| (' '..='?').contains(next)).is_some() {}
                chars.next_if(|next| ('@'..='~').contains(next));
            }
            '\u{0090}' | '\u{0098}' | '\u{009d}' | '\u{009e}' | '\u{009f}' => {
                while let Some(next) = chars.next() {
                    if next == '\u{009c}'
                        || (sequence == '\u{009d}' && next == '\x07')
                        || (next == '\x1b' && chars.next_if_eq(&'\\').is_some())
                    {
                        break;
                    }
                }
            }
            '\n' | '\t' => out.push(sequence),
            '\u{061c}'
            | '\u{200e}'
            | '\u{200f}'
            | '\u{2028}'..='\u{202e}'
            | '\u{2066}'..='\u{206f}' => (),
            ch if !ch.is_control() => out.push(ch),
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clips_mixed_output_without_echoing_nested_json_or_pem_secrets() {
        let log = br#"build started
INFO payload {
  "apiKey":
    "my-secret-value",
  "result":[{"environment":
    {"a":"private-one","b":"private-two"}}]
} done
{"context":[{"api\u004bey":"private-three","message":"build diagnostic"}]}
ERROR logs: [not valid JSON] {"token":"private-four"} {"message":"plain message"}
plain assignment token={
  "arbitrary":"private-six"
}
-----BEGIN OPENSSH PRIVATE KEY-----
private-five
-----END OPENSSH PRIVATE KEY-----
build finished
"#;
        let output = clip_verify_log(log, &[], Redactor::diagnostics());
        for secret in [
            "my-secret-value",
            "private-one",
            "private-two",
            "private-three",
            "private-four",
            "private-five",
            "private-six",
        ] {
            assert!(!output.excerpt.contains(secret), "{}", output.excerpt);
        }
        for detail in [
            "INFO payload",
            "done",
            "build diagnostic",
            "plain message",
            "build finished",
        ] {
            assert!(output.excerpt.contains(detail), "{}", output.excerpt);
        }
    }
}
