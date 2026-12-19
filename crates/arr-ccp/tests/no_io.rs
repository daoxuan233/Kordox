use std::{fs, path::Path};

// Keep literal contents intact: a URL or a raw test string is not a Rust comment.
fn without_comments(source: &str) -> String {
    let b = source.as_bytes();
    let mut out = b.to_vec();
    let mut i = 0;
    while i < b.len() {
        let start = i;
        if b[i..].starts_with(b"//") {
            i += b[i..]
                .iter()
                .position(|&c| c == b'\n')
                .unwrap_or(b.len() - i);
        } else if b[i..].starts_with(b"/*") {
            let mut depth = 1;
            i += 2;
            while depth > 0 && i < b.len() {
                if b[i..].starts_with(b"/*") {
                    depth += 1;
                    i += 2;
                } else if b[i..].starts_with(b"*/") {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            assert_eq!(depth, 0, "unterminated block comment");
        } else {
            // r"..." / r###"..."### (also after b or c).
            if b[i] == b'r' {
                let hashes = b[i + 1..].iter().take_while(|&&c| c == b'#').count();
                let quote = i + 1 + hashes;
                if b.get(quote) == Some(&b'"') {
                    let end = [&b"\""[..], &b[i + 1..quote]].concat();
                    let offset = b[quote + 1..]
                        .windows(end.len())
                        .position(|w| w == end)
                        .unwrap();
                    i = quote + 1 + offset + end.len();
                    continue;
                }
            }
            if b[i] == b'"' {
                i += 1;
                while i < b.len() {
                    match b[i] {
                        b'\\' => i += 2,
                        b'"' => {
                            i += 1;
                            break;
                        }
                        _ => i += 1,
                    }
                }
            } else if b[i..].starts_with(b"'\\") {
                // Escaped char literal (not a lifetime); skip the escaped byte
                // before looking for its closing quote.
                i += 3;
                i += b[i..].iter().position(|&c| c == b'\'').unwrap() + 1;
            } else if b[i..].starts_with(b"'\"'") {
                i += 3;
            } else {
                i += 1;
            }
            continue;
        }
        for c in &mut out[start..i] {
            if *c != b'\n' {
                *c = b' ';
            }
        }
    }
    String::from_utf8(out).unwrap()
}

const FIXED: &str = "fixed_ephemeral_key_for_testing_only";

fn check_tree(root: &Path, dir: &Path) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            check_tree(root, &path);
            continue;
        }
        let source = without_comments(&fs::read_to_string(&path).unwrap());
        let rel = path.strip_prefix(root).unwrap();
        assert_eq!(
            source.matches(FIXED).count(),
            usize::from(rel == Path::new("noise/fixed_ephemeral.rs")),
            "{}",
            path.display()
        );
        let compact: String = source.split_whitespace().collect();
        for banned in ["std::fs", "std::net", "std::process", "std::env", "tokio"] {
            assert!(!compact.contains(banned), "{}: {banned}", path.display());
        }
        // Also catch grouped imports, e.g. use std::{net::TcpStream, ...}.
        for group in compact.split("std::{").skip(1) {
            let group = group.split(';').next().unwrap();
            for part in group.split(|c: char| !c.is_alphanumeric() && c != '_') {
                assert!(
                    !matches!(part, "fs" | "net" | "env" | "process"),
                    "{}: {part}",
                    path.display()
                );
            }
        }
    }
}

#[test]
fn protocol_has_no_io() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    check_tree(&src, &src);
    let noise = without_comments(&fs::read_to_string(src.join("noise.rs")).unwrap());
    let lines: Vec<_> = noise
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    assert_eq!(
        lines
            .iter()
            .filter(|&&l| l == "mod fixed_ephemeral;")
            .count(),
        1
    );
    assert!(lines
        .windows(2)
        .any(|w| w == ["#[cfg(test)]", "mod fixed_ephemeral;"]));
    assert!(src.join("noise/fixed_ephemeral.rs").is_file());
}

#[test]
fn comments_do_not_mask_code_or_trigger_scans() {
    let source = r####"/// std::fs
/* tokio /* std::env */ still a comment */ use std::net;
let a = "https://example.com/"; // std::process
let b = br##"a "quoted" /* tokio */"##; use std::env;
let c = '"'; let d = '\"'; /* std::fs */"####;
    let cleaned = without_comments(source);
    assert!(!cleaned.contains("std::fs") && !cleaned.contains("std::process"));
    assert!(cleaned.contains("use std::net;") && cleaned.contains("use std::env;"));
    assert!(
        cleaned.contains("https://example.com/") && cleaned.contains(r##""quoted" /* tokio */"##)
    );
}
