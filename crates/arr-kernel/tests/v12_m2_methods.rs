use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
};

#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

#[tokio::test]
async fn reserved_and_malformed_fields_do_not_write() -> support::Result {
    let mut lab = support::Lab::new()?;
    lab.seed()?;
    let id = lab.open().await?;
    let counts = |c: &rusqlite::Connection| {
        c.query_row(
            "SELECT
        (SELECT count(*) FROM orchestration_runs),(SELECT sum(rev) FROM orchestration_runs),
        (SELECT count(*) FROM orchestration_steps),(SELECT count(*) FROM decisions),
        (SELECT count(*) FROM approval_audit),(SELECT count(*) FROM companion_outbox)",
            [],
            |r| {
                Ok([
                    r.get::<_, i64>(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                ])
            },
        )
    };
    let before = counts(&lab.sql)?;
    for mode in ["plan_only", "race", "sandbox_write", "direct"] {
        let reply = lab
            .call(id, "orch.start", json!({"mode":mode,"notBefore":null}))
            .await?;
        assert_eq!(reply["error"]["code"], -32602);
        assert_eq!(
            reply["error"]["data"],
            json!({"field":"notBefore","reason":"reserved"})
        );
    }
    for seats in [
        json!(null),
        json!("two"),
        json!([]),
        json!([{"seatId":"a","model":"x"},{"seatId":" a ","model":"y"}]),
        json!([{"seatId":"a","model":"x"},{"seatId":"b","model":" "}]),
    ] {
        let reply = lab
            .call(id, "orch.start", json!({"mode":"race","seats":seats}))
            .await?;
        assert_eq!(reply["error"]["code"], -32602);
        assert_eq!(reply["error"]["data"]["field"], "seats");
    }
    for n in [1, 5] {
        let reply = lab
            .call(
                id,
                "orch.start",
                json!({"mode":"race","seats":vec![json!({});n]}),
            )
            .await?;
        assert_eq!(reply["error"]["data"]["field"], "seats");
    }
    for params in [
        json!({"choice":"stop","newMaxTokens":2}),
        json!({"choice":"raise_budget"}),
    ] {
        let reply = lab.call(id, "decision.resolve", params).await?;
        assert_eq!(reply["error"]["data"]["field"], "newMaxTokens");
    }
    assert_eq!(before, counts(&lab.sql)?);
    arr_kernel::companion::devices::revoke(lab.router.sessions(), support::PHONE).await?;
    for method in [
        "run.start",
        "orch.start",
        "run.stop",
        "decision.resolve",
        "merge.apply",
        "merge.rollback",
        "worktree.discard",
        "push.register",
        "device.self_revoke",
        "device.webauthn_register",
    ] {
        assert_eq!(
            lab.call(id, method, json!({})).await?["error"]["data"]["code"],
            "DEVICE_REVOKED"
        );
    }
    Ok(())
}

// Same lexical rules as the actor-factory seal. Quoted tokens retain their
// original slices so diagnostics can report the line of the impl keyword.
fn lex(source: &str) -> Result<Vec<&str>, String> {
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

fn end_group(tokens: &[&str], start: usize) -> Result<usize, String> {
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

fn item_end(tokens: &[&str], mut i: usize) -> Result<usize, String> {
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

const SINK: &str = "crates/arr-kernel/src/companion/sink.rs";

#[derive(Default)]
struct Scope {
    imports: Vec<(String, String, bool)>,
    implementations: Vec<(String, usize, bool)>,
    children: Vec<Scope>,
}

fn scope(tokens: &[&str], source: &str, test: bool) -> Result<Scope, String> {
    let mut out = Scope::default();
    let mut i = 0;
    let mut test_until = 0;
    while i < tokens.len() {
        if tokens[i..].starts_with(&["#", "[", "cfg", "(", "test", ")", "]"]) {
            i += 7;
            while tokens[i..].starts_with(&["#", "["]) {
                i = end_group(tokens, i + 1)?;
            }
            test_until = item_end(tokens, i)?;
            continue;
        }
        let is_test = test || i < test_until;
        match tokens[i] {
            "use" => {
                let end = tokens[i..]
                    .iter()
                    .position(|s| *s == ";")
                    .map(|j| j + i)
                    .unwrap_or(tokens.len());
                for w in tokens[i..end].windows(3) {
                    if w[1] == "as" {
                        out.imports.push((w[0].into(), w[2].into(), is_test));
                    }
                }
                i = end;
            }
            "{" => {
                let end = end_group(tokens, i)?;
                out.children
                    .push(scope(&tokens[i + 1..end - 1], source, is_test)?);
                i = end;
                continue;
            }
            "impl" => {
                let mut j = i + 1;
                let mut depth = 0;
                let mut name = "";
                while let Some(&token) = tokens.get(j) {
                    match token {
                        "<" => depth += 1,
                        ">" if tokens[j - 1] != "-" && depth > 0 => depth -= 1,
                        _ if depth != 0 => (),
                        "for" => {
                            let offset = tokens[i].as_ptr() as usize - source.as_ptr() as usize;
                            let line = source.as_bytes()[..offset]
                                .iter()
                                .filter(|c| **c == b'\n')
                                .count()
                                + 1;
                            out.implementations.push((name.into(), line, is_test));
                            break;
                        }
                        "{" | ";" | "(" | ")" | "}" | "," | "where" | "=" => break,
                        ":" | "!" => (),
                        _ => name = token,
                    }
                    j += 1;
                }
            }
            _ => (),
        }
        i += 1;
    }
    Ok(out)
}

fn aliases(imports: &[(String, String, bool)], names: &mut HashSet<String>, tests: bool) {
    loop {
        let size = names.len();
        for (from, to, test) in imports {
            if (!*test || tests) && names.contains(from) {
                names.insert(to.clone());
            }
        }
        if names.len() == size {
            break;
        }
    }
}

#[derive(Default)]
struct Hits {
    production: Vec<(String, usize)>,
    tests: Vec<(String, usize)>,
}

impl Hits {
    fn collect(
        &mut self,
        file: &str,
        s: &Scope,
        mut names: HashSet<String>,
        mut tests: HashSet<String>,
    ) {
        aliases(&s.imports, &mut names, false);
        aliases(&s.imports, &mut tests, true);
        for (name, line, test) in &s.implementations {
            if *test && tests.contains(name) {
                self.tests.push((file.into(), *line));
            }
            if !test && names.contains(name) {
                self.production.push((file.into(), *line));
            }
        }
        for nested in &s.children {
            self.collect(file, nested, names.clone(), tests.clone());
        }
    }
}

fn scan(files: HashMap<String, String>) -> Result<Vec<(String, usize)>, String> {
    let mut tree = Vec::new();
    let mut imports = Vec::new();
    for (path, source) in files {
        let tokens = lex(&source)?;
        let test = path
            .split('/')
            .take_while(|s| *s != "src")
            .any(|s| s == "tests")
            || tokens.starts_with(&["#", "!", "[", "cfg", "(", "test", ")", "]"]);
        let scope = scope(&tokens, &source, test)?;
        // Children in other files can also import private parent aliases via super::*.
        let mut scopes = vec![&scope];
        while let Some(s) = scopes.pop() {
            imports.extend(s.imports.iter().cloned());
            scopes.extend(&s.children);
        }
        tree.push((path, scope));
    }
    let mut names = HashSet::from(["FrameSink".to_owned()]);
    aliases(&imports, &mut names, false);
    let mut test_names = names.clone();
    aliases(&imports, &mut test_names, true);
    let mut hits = Hits::default();
    for (path, s) in tree {
        hits.collect(&path, &s, names.clone(), test_names.clone());
    }
    let bad: Vec<_> = hits
        .production
        .iter()
        .filter(|(p, _)| p != SINK)
        .chain(hits.tests.iter().filter(|(p, _)| {
            p.starts_with("crates/modules/")
                && p != "crates/modules/arr-mod-companion/tests/frame_transport.rs"
        }))
        .map(|(p, n)| format!("{p}:{n}"))
        .collect();
    if !bad.is_empty() || hits.production.len() != 1 {
        return Err(format!(
            "Expected one production FrameSink in {SINK}; extra: {bad:?}; found {:?}",
            hits.production
        ));
    }
    Ok(hits.tests)
}

#[test]
fn framesink_production_scan() -> Result<(), Box<dyn std::error::Error>> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut files = HashMap::new();
    for dir in ["crates", "src-tauri", "tools"] {
        for f in ignore::WalkBuilder::new(root.join(dir))
            .standard_filters(false)
            .filter_entry(|f| {
                let name = f.file_name().to_string_lossy();
                name != "target" && !name.starts_with(".tmp")
            })
            .build()
        {
            let f = f?;
            if f.path().extension().is_some_and(|ext| ext == "rs") {
                let name = f
                    .path()
                    .strip_prefix(&root)?
                    .to_string_lossy()
                    .replace('\\', "/");
                files.insert(name, fs::read_to_string(f.path())?);
            }
        }
    }
    let tests = scan(files)?;
    println!("production: {SINK}, test stubs: {tests:?}");
    Ok(())
}

#[test]
fn framesink_production_scan_rejects_extra_impls() -> Result<(), String> {
    for visibility in ["pub", "pub(crate)", "pub(super)", "pub(in crate::x)", ""] {
        let result = scan(HashMap::from([
            (SINK.into(), "impl FrameSink for Gateway {}".into()),
            (
                "x/src/lib.rs".into(),
                format!("{visibility} use api::FrameSink as ParentSink;"),
            ),
            (
                "x/src/tests/extra.rs".into(),
                "use super::*; impl ParentSink for Extra {}".into(),
            ),
        ]));
        assert!(result.is_err_and(|e| e.contains("x/src/tests/extra.rs:1")));
    }
    let check = |extra: &str| {
        scan(HashMap::from([
            (SINK.into(), "impl FrameSink for Gateway {}".into()),
            ("tools/examples/extra.rs".into(), extra.to_owned()),
        ]))
    };
    for (body, line) in [
        (
            "impl<T>\n ::arr_kernel_api::companion::FrameSink\nfor Extra<T>{}",
            1,
        ),
        ("use api::FrameSink as Sink;\nimpl Sink for Extra{}", 2),
        (
            "use api::{Other,\nFrameSink as Sink};\nimpl\n Sink for Extra{}",
            3,
        ),
        (
            "pub use api::FrameSink as A; use self::A as B;\nimpl<T: Send> B for Extra<T>{}",
            2,
        ),
    ] {
        let failure = check(body).expect_err("extra implementation was not detected");
        assert!(
            failure.contains(&format!("tools/examples/extra.rs:{line}")),
            "{failure}"
        );
    }
    let stubs = check(
        r##"use api::FrameSink as Sink;
        // impl Sink for Fake {}
        const TEXT:&str=r#"impl FrameSink for Fake {}"#;
        #[cfg(test)] mod fixture { impl Sink for Stub {} }"##,
    )?;
    assert_eq!(stubs, vec![("tools/examples/extra.rs".into(), 4)]);
    Ok(())
}
