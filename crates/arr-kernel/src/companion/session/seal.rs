use std::{
    fs,
    path::{Path, PathBuf},
};

type Check<T = ()> = Result<T, String>;

const GUARD: &str = "crates/arr-kernel-api/src/guard.rs";
const BUS: &str = "crates/arr-kernel-api/src/bus.rs";
const SESSION: &str = "crates/arr-kernel/src/companion/session.rs";
const DECISIONS: &str = "crates/arr-kernel/src/storage/repo/decisions.rs";
const FACTORY: &str = "from_verified_companion";
const ENTRY: &str = "resolve_decision_with_attribution_for_test";

pub(in crate::companion) fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

// Retain complete quoted tokens for the two literal audits. Never tokenize
// their contents as Rust, including in byte strings or raw strings.
fn lex(source: &str) -> Check<Vec<&str>> {
    let mut tokens = Vec::new();
    let mut s = source;
    while !s.is_empty() {
        s = s.trim_start();
        if s.is_empty() {
            break;
        }
        if s.starts_with("//") {
            s = s.split_once('\n').map_or("", |(_, rest)| rest);
            continue;
        }
        if let Some(mut rest) = s.strip_prefix("/*") {
            let mut depth = 1;
            while depth != 0 {
                if let Some(next) = rest.strip_prefix("/*") {
                    depth += 1;
                    rest = next;
                } else if let Some(next) = rest.strip_prefix("*/") {
                    depth -= 1;
                    rest = next;
                } else {
                    let ch = rest.chars().next().ok_or("unclosed comment")?;
                    rest = &rest[ch.len_utf8()..];
                }
            }
            s = rest;
            continue;
        }
        let prefixless = s.strip_prefix(['b', 'c']).unwrap_or(s);
        if let Some(raw) = prefixless.strip_prefix('r') {
            let body = raw.trim_start_matches('#');
            let hashes = &raw[..raw.len() - body.len()];
            if let Some(body) = body.strip_prefix('"') {
                let end = format!("\"{hashes}");
                let (_, rest) = body.split_once(&end).ok_or("unclosed raw string")?;
                tokens.push(&s[..s.len() - rest.len()]);
                s = rest;
                continue;
            }
            if hashes == "#" {
                s = body;
                continue;
            }
        }
        let c = s.chars().next().ok_or("missing character")?;
        let quoted_char = prefixless
            .strip_prefix('\'')
            .is_some_and(|tail| tail.starts_with('\\') || tail.chars().nth(1) == Some('\''));
        let n = if prefixless.starts_with('"') || quoted_char {
            let quote = prefixless.as_bytes()[0];
            let mut escaped = false;
            let end = prefixless.as_bytes()[1..]
                .iter()
                .position(|&b| {
                    if escaped {
                        escaped = false;
                    } else if b == b'\\' {
                        escaped = true;
                    } else if b == quote {
                        return true;
                    }
                    false
                })
                .ok_or("unclosed literal")?;
            s.len() - prefixless.len() + end + 2
        } else if c.is_alphanumeric() || c == '_' {
            s.find(|ch: char| !ch.is_alphanumeric() && ch != '_')
                .unwrap_or(s.len())
        } else {
            c.len_utf8()
        };
        tokens.push(&s[..n]);
        s = &s[n..];
    }
    Ok(tokens)
}

fn end_group(tokens: &[&str], start: usize) -> Check<usize> {
    let mut depth = 0;
    for (i, token) in tokens.iter().enumerate().skip(start) {
        match *token {
            "{" | "(" | "[" => depth += 1,
            "}" | ")" | "]" => depth -= 1,
            _ => continue,
        }
        if depth == 0 {
            return Ok(i + 1);
        }
    }
    Err("unclosed group".into())
}

fn item_end(tokens: &[&str], mut i: usize) -> Check<usize> {
    while let Some(token) = tokens.get(i) {
        match *token {
            "(" | "[" => i = end_group(tokens, i)?,
            "{" => return end_group(tokens, i),
            ";" | "," => return Ok(i + 1),
            _ => i += 1,
        }
    }
    Err("unclosed cfg item".into())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Production,
    Test,
    Utility,
}

fn modes(tokens: &[&str]) -> Check<Vec<Mode>> {
    let mut result = vec![Mode::Production; tokens.len()];
    for (i, parts) in tokens.windows(4).enumerate() {
        if parts != ["#", "[", "cfg", "("] || result[i] != Mode::Production {
            continue;
        }
        let end = end_group(tokens, i + 1)?;
        let mode = match &tokens[i + 4..end - 2] {
            ["test"] => Mode::Test,
            ["feature", "=", "\"test-util\""]
            | ["any", "(", "test", ",", "feature", "=", "\"test-util\"", ")"] => Mode::Utility,
            _ => continue,
        };
        result[i..item_end(tokens, end)?].fill(mode);
    }
    Ok(result)
}

pub(in crate::companion) fn production(source: &str) -> Check<Vec<&str>> {
    let tokens = lex(source)?;
    let modes = modes(&tokens)?;
    Ok(tokens
        .into_iter()
        .zip(modes)
        .filter_map(|(token, mode)| (mode == Mode::Production).then_some(token))
        .collect())
}

fn occurrences<'a>(
    tokens: &'a [&'a str],
    needle: &'a [&'a str],
) -> impl Iterator<Item = usize> + 'a {
    tokens
        .windows(needle.len())
        .enumerate()
        .filter_map(move |(i, s)| (s == needle).then_some(i))
}

fn unique(tokens: &[&str], needle: &[&str]) -> Check<usize> {
    let mut found = occurrences(tokens, needle);
    let i = found.next().ok_or_else(|| format!("missing {needle:?}"))?;
    if found.next().is_some() {
        return Err(format!("duplicate {needle:?}"));
    }
    Ok(i)
}

fn body(tokens: &[&str], item: usize) -> Check<std::ops::Range<usize>> {
    let i = item
        + tokens[item..]
            .iter()
            .position(|t| *t == "{")
            .ok_or("missing body")?;
    Ok(i + 1..end_group(tokens, i)? - 1)
}

fn sealed_type(tokens: &[&str], name: &str) -> Check {
    let start = unique(tokens, &["pub", "struct", name])?;
    let prefix = &tokens[..start];
    let attrs = prefix
        .iter()
        .rposition(|t| matches!(*t, "}" | ";"))
        .map_or(0, |i| i + 1);
    if prefix[attrs..].contains(&"Deserialize") {
        return Err(format!("{name} deserializable"));
    }
    Ok(())
}

fn scan(path: &str, source: &str) -> Check {
    let path = path.replace('\\', "/");
    let tokens = lex(source)?;
    let cfg = modes(&tokens)?;
    let test = path.split('/').any(|part| part == "tests");
    let mut prod = Vec::new();
    for (i, (&token, mode)) in tokens.iter().zip(&cfg).enumerate() {
        if token == FACTORY && (test || *mode != Mode::Production) {
            let trusted = path == GUARD
                && *mode == Mode::Utility
                && body(&tokens, unique(&tokens, &["fn", "companion_for_test"])?)?.contains(&i);
            if !trusted {
                return Err("test bypasses companion_for_test".into());
            }
        }
        if !test && *mode == Mode::Production {
            prod.push(token);
        }
    }
    if test {
        return Ok(());
    }
    let t = prod.as_slice();
    if path == SESSION {
        let site = unique(t, &[FACTORY])?;
        let function = unique(t, &["fn", "actor_for"])?;
        if !body(t, function)?.contains(&site)
            || t.get(site + 1) != Some(&"(")
            || !t[..site].ends_with(&["ActorContext", ":", ":"])
        {
            return Err("factory outside actor_for".into());
        }
    } else if path == GUARD {
        if unique(t, &[FACTORY])? != unique(t, &["fn", FACTORY])? + 1 {
            return Err("untrusted factory".into());
        }
        sealed_type(t, "ActorContext")?;
    } else if t.contains(&FACTORY) {
        return Err("untrusted factory".into());
    }
    if path == BUS {
        sealed_type(t, "Envelope")?;
    }
    attribution(&path, t, &tokens, &cfg)
}

fn attribution(path: &str, prod: &[&str], all: &[&str], cfg: &[Mode]) -> Check {
    if occurrences(all, &["fn", ENTRY]).count() != usize::from(path == DECISIONS) {
        return Err("unexpected attribution test definition".into());
    }
    let mut constructors = 0;
    for start in occurrences(all, &["impl", "TestOnly", "{"]) {
        let range = body(all, start)?;
        for offset in occurrences(&all[range.clone()], &["fn", "new"]) {
            constructors += 1;
            if path != GUARD || cfg[range.start + offset] != Mode::Utility {
                return Err("ungated TestOnly constructor".into());
            }
        }
    }
    if path == GUARD && constructors != 1 {
        return Err("expected one test constructor".into());
    }
    if occurrences(prod, &["TestOnly", ":", ":", "new"])
        .next()
        .is_some()
    {
        return Err("production TestOnly path".into());
    }
    if path != DECISIONS {
        if prod.contains(&ENTRY)
            || occurrences(prod, &["DecisionAttribution", "{"])
                .next()
                .is_some()
        {
            return Err("production attribution bypass".into());
        }
        return Ok(());
    }
    let entry = unique(prod, &[ENTRY])?;
    if !prod[..entry].ends_with(&[
        "#", "[", "doc", "(", "hidden", ")", "]", "pub", "async", "fn",
    ]) || !prod[entry + 1..].starts_with(&[
        "(",
        "&",
        "self",
        ",",
        "_",
        ":",
        "arr_kernel_api",
        ":",
        ":",
        "TestOnly",
    ]) {
        return Err("unexpected test entry".into());
    }
    let fields = &prod[body(
        prod,
        unique(prod, &["pub", "struct", "DecisionAttribution"])?,
    )?];
    for i in occurrences(fields, &["pub"]) {
        if !fields[i..].starts_with(&["pub", "(", "crate", ")"]) {
            return Err("public attribution field".into());
        }
    }
    Ok(())
}

// This crate has no TOML dependency. Tokenize headers and values (including
// multiline arrays, quoted keys and renamed dependencies) and reject any
// test-util use outside the two permitted dependency tables.
fn manifest(source: &str) -> Check {
    let mut section = Vec::<String>::new();
    let mut array = 0i32;
    for raw in source.lines() {
        let mut line = String::new();
        let mut quote = None;
        let mut escaped = false;
        for ch in raw.chars() {
            if escaped {
                escaped = false;
                line.push(ch);
            } else if ch == '\\' && quote == Some('"') {
                escaped = true;
                line.push(ch);
            } else if Some(ch) == quote {
                quote = None;
            } else if quote.is_none() && matches!(ch, '"' | '\'') {
                quote = Some(ch);
            } else if quote.is_none() && ch == '#' {
                break;
            } else if !ch.is_whitespace() {
                line.push(ch);
            }
        }
        if quote.is_some() {
            return Err("unterminated TOML string".into());
        }
        if line.is_empty() {
            continue;
        }
        if array == 0 && line.starts_with('[') && line.ends_with(']') {
            section = line
                .trim_matches(['[', ']'])
                .split('.')
                .map(str::to_owned)
                .collect();
            continue;
        }
        let dev = section.first().is_some_and(|s| s == "dev-dependencies")
            || (section.first().is_some_and(|s| s == "target")
                && section.get(2).is_some_and(|s| s == "dev-dependencies"));
        let value = if array == 0 {
            line.split_once('=').map_or(line.as_str(), |(_, v)| v)
        } else {
            &line
        };
        if !dev && (value.contains("test-util") || value.contains("\\u") || value.contains("\\U")) {
            return Err("test-util outside dev-dependencies".into());
        }
        array += value.matches('[').count() as i32 - value.matches(']').count() as i32;
    }
    if array != 0 {
        return Err("unclosed TOML array".into());
    }
    Ok(())
}

fn walk(root: &Path, dir: &Path) -> Result<(), Box<dyn std::error::Error>> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let name = entry.file_name();
        if matches!(name.to_str(), Some("target" | "node_modules" | ".git")) {
            continue;
        }
        let ty = entry.file_type()?;
        if ty.is_dir() {
            walk(root, &path)?;
            continue;
        }
        let rel = path
            .strip_prefix(root)?
            .to_str()
            .ok_or("non-Unicode path")?
            .replace('\\', "/");
        let check = if name == "Cargo.toml" {
            manifest(&fs::read_to_string(&path)?)
        } else if rel.ends_with(".rs")
            && (rel.contains("/tests/")
                || rel.starts_with("tests/")
                || ((rel.starts_with("crates/")
                    || rel.starts_with("tools/")
                    || rel.starts_with("src-tauri/"))
                    && rel.contains("/src/")))
        {
            scan(&rel, &fs::read_to_string(&path)?)
        } else {
            continue;
        };
        check.map_err(|e| format!("{rel}: {e}"))?;
    }
    Ok(())
}

#[test]
fn workspace_is_sealed() -> Result<(), Box<dyn std::error::Error>> {
    let root = root();
    for dir in ["crates", "crates/modules", "src-tauri/src", "tools"] {
        fs::read_dir(root.join(dir))?;
    }
    for file in [GUARD, SESSION, BUS, DECISIONS] {
        fs::File::open(root.join(file))?;
    }
    walk(&root, &root)
}

#[test]
fn lexical_boundaries_and_cfg_items() -> Check {
    let source = r###"/* /* nested */ */ r#"a"b"# '"' '\n' // ignored
        #[cfg(test)] mod x { fn f() { } }
        #[cfg(test)] fn y() { let _ = "}"; }
        live"###;
    assert_eq!(
        production(source)?,
        [r##"r#"a"b"#"##, "'\"'", "'\\n'", "live"]
    );
    Ok(())
}

#[test]
fn reject_factory_bypasses() {
    let call = format!("ActorContext::{FACTORY}(v)");
    let valid = format!("fn actor_for() {{ {call} }}");
    assert!(scan(SESSION, &valid).is_ok());
    assert!(scan(SESSION, &format!("{valid} {call}")).is_err());
    assert!(scan(
        SESSION,
        &format!("fn actor_for() {{}} fn bad() {{ {call} }}")
    )
    .is_err());
    for source in [&call, &format!("#[cfg(test)] fn bad() {{ {call} }}")] {
        assert!(scan("crates/modules/x/src/lib.rs", source).is_err());
        assert!(scan(r"tools\x\tests\bad.rs", source).is_err());
    }
}

#[test]
fn reject_test_feature_leaks() {
    let dep = "arr-kernel-api = { features = [\n 'test-util' ] }";
    for section in [
        "dependencies",
        "target.'cfg(unix)'.dependencies",
        "build-dependencies",
    ] {
        assert!(manifest(&format!("[{section}]\n{dep}")).is_err());
    }
    assert!(manifest("[features]\nleak=['arr-kernel-api/test-util']").is_err());
    assert!(
        manifest("[dependencies.alias]\npackage='arr-kernel-api'\nfeatures=['test-util']").is_err()
    );
    assert!(manifest(&format!("[target.'cfg(unix)'.dev-dependencies]\n{dep}")).is_ok());
}

#[test]
fn reject_deserializable_evidence() -> Check {
    for name in ["ActorContext", "Envelope"] {
        let source = format!("#[derive(Clone, serde::Deserialize)] pub struct {name} {{}}");
        assert!(sealed_type(&lex(&source)?, name).is_err());
    }
    Ok(())
}

#[test]
fn reject_attribution_bypasses() -> Result<(), Box<dyn std::error::Error>> {
    let decisions = fs::read_to_string(root().join(DECISIONS))?;
    let guard = fs::read_to_string(root().join(GUARD))?;
    assert!(scan(DECISIONS, &format!("{decisions}\nfn f() {{ x.{ENTRY}() }}")).is_err());
    assert!(scan(DECISIONS, &format!("{decisions}\nfn {ENTRY}() {{}}")).is_err());
    assert!(scan(
        DECISIONS,
        &decisions.replace("pub(crate) actor_sig:", "pub actor_sig:")
    )
    .is_err());
    let cfg = "#[cfg(any(test, feature = \"test-util\"))]";
    let mut ungated = guard.clone();
    let implementation = ungated.find("impl TestOnly {").ok_or("missing impl")?;
    let attribute = ungated[..implementation].rfind(cfg).ok_or("missing cfg")?;
    ungated.replace_range(attribute..attribute + cfg.len(), "");
    assert!(scan(GUARD, &ungated).is_err());
    assert!(scan(
        GUARD,
        &format!("{guard}\n{cfg} impl TestOnly {{ fn new() {{}} }}")
    )
    .is_err());
    assert!(scan("x", "DecisionAttribution { x: 1 }").is_err());
    assert!(scan("x", "use crate::TestOnly::new;").is_err());
    Ok(())
}
