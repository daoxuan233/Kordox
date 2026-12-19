mod common;
use base64::{engine::general_purpose::STANDARD, Engine};
use common::{call, Fixture};
use kordox_ctx_mcp::{
    protocol::{Limits, Server},
    scope::Scope,
};
use serde_json::{json, Value};
use std::{fs, process::Command};

fn payload(r: &Value) -> &str {
    r["result"]["content"][0]["text"].as_str().unwrap()
}

fn page(r: &Value, limit: usize) -> &Value {
    assert!(serde_json::to_vec(r).unwrap().len() <= limit);
    let page = &r["result"]["structuredContent"];
    assert_eq!(&serde_json::from_str::<Value>(payload(r)).unwrap(), page);
    for field in ["encoding", "nextOffset"] {
        assert_eq!(r["result"]["_meta"].get(field), Some(&page[field]));
    }
    page
}

#[test]
fn r3_bundle_120kb_read_range_reconstructs_final_hunk() -> Result<(), Box<dyn std::error::Error>> {
    use arr_kernel_api::context::{
        BundleInput, ContextBundleProvider, ContextSource, EntryKind, MIN_CHUNK_BYTES,
    };
    use arr_mod_context::BundleStore;

    // Same two-file patch as r3_archive_roundtrip, including the last file
    // beyond the preview cutoff. Exercise the real chunk store and publication.
    let mut original = b"diff --git a/first.txt b/first.txt\n--- a/first.txt\n+++ b/first.txt\n@@ -1 +1,7200 @@\n-before\n".to_vec();
    original.extend(b"+0123456789abcdef\n".repeat(7200));
    original.extend_from_slice(b"diff --git a/last.txt b/last.txt\n--- a/last.txt\n+++ b/last.txt\n@@ -1 +1 @@\n-before\n+final hunk\n");
    assert!(original.len() >= 120 * 1024);
    let tmp = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR"))?;
    let root = tmp.path().canonicalize()?;
    let work = root.join("card");
    fs::create_dir(&work)?;
    let store = BundleStore::new(&root, MIN_CHUNK_BYTES);
    let manifest = store.build(
        None,
        vec![BundleInput {
            path: "diff.patch".into(),
            kind: EntryKind::Diff,
            source: ContextSource::Bytes(original.clone()),
        }],
    )?;
    let bundle = store.materialize(&manifest, &work)?;
    assert_eq!(fs::read(bundle.join("diff.patch"))?, original);
    let mut server = Server::new(
        Scope::new(&work, Some(&bundle))?,
        &root.join("calls.jsonl"),
        None,
    )?;
    let mut bytes = Vec::new();
    let mut offset = 0;
    loop {
        let response = call(
            &mut server,
            "read_range",
            json!({
                "path":"bundle:diff.patch", "start":offset, "end":original.len()
            }),
        );
        let part = page(&response, 64 * 1024);
        assert_eq!(part["encoding"], "utf-8");
        bytes.extend_from_slice(part["content"].as_str().ok_or("missing page")?.as_bytes());
        if part["nextOffset"].is_null() {
            assert!(offset > 0);
            break;
        }
        let next = part["nextOffset"].as_u64().ok_or("invalid offset")?;
        assert!(next > offset && next < original.len() as u64);
        assert_eq!(next, bytes.len() as u64);
        offset = next;
    }
    assert!(bytes.ends_with(b"+final hunk\n"));
    assert_eq!(bytes, original);
    Ok(())
}

#[test]
fn page_through_final_hunk_without_losing_utf8_bytes() {
    let f = Fixture::new();
    let mut bytes = b"@@ first @@\n".to_vec();
    bytes.resize(65535, b'+');
    bytes.extend_from_slice("\u{754c}".as_bytes());
    bytes.resize(120 * 1024 - 14, b'-');
    bytes.extend_from_slice(b"@@ last hunk @");
    assert_eq!(bytes.len(), 120 * 1024);
    fs::write(f.bundle.join("diff"), &bytes).unwrap();
    let mut s = f.server();
    let mut rebuilt = Vec::new();
    loop {
        let start = rebuilt.len();
        let r = call(
            &mut s,
            "read_range",
            json!({"path":".kordox/ctx/assigned/diff","start":start,"end":bytes.len()}),
        );
        let page = page(&r, 65536);
        assert_eq!(page["encoding"], "utf-8");
        rebuilt.extend_from_slice(page["content"].as_str().unwrap().as_bytes());
        if let Some(next) = page["nextOffset"].as_u64() {
            assert_eq!(next as usize, rebuilt.len());
            assert!(rebuilt.len() > start);
        } else {
            break;
        }
    }
    assert_eq!(rebuilt, bytes);
}

#[test]
fn binary_byte_offsets_are_lossless_and_end_is_exclusive() {
    let f = Fixture::new();
    let bytes = vec![0xff; 120000];
    fs::write(f.bundle.join("b"), &bytes).unwrap();
    let mut s = f.server();
    let mut out = Vec::new();
    loop {
        let r = call(
            &mut s,
            "read_range",
            json!({"path":"bundle:b","start":17+out.len(),"end":110111}),
        );
        let page = page(&r, 65536);
        assert_eq!(page["encoding"], "base64");
        out.extend(STANDARD.decode(page["content"].as_str().unwrap()).unwrap());
        if page["nextOffset"].is_null() {
            break;
        }
        assert_eq!(page["nextOffset"], 17 + out.len());
    }
    assert_eq!(out, bytes[17..110111]);
}

#[test]
fn rank_and_symbol_limits_use_real_declarations() {
    let f = Fixture::new();
    for (file, text) in [
        ("z.rs", "pub fn hub() {}\n// fn phantom() {}\n"),
        ("a.ts", "export function typed(): void { hub(); }\n"),
        ("b.js", "function scripted() { hub(); }"),
        ("c.py", "def pythonic():\n    hub()\n"),
        ("d.go", "func fallback() {}\n"),
    ] {
        fs::write(f.work.join(file), text).unwrap();
    }
    fs::write(
        f.work.join("many.rs"),
        (0..80)
            .map(|i| format!("fn search_{i}() {{}}\n"))
            .collect::<String>(),
    )
    .unwrap();
    let mut s = f.server();
    for budget in [0, 1, 8, 4096] {
        let r = call(&mut s, "repo_map", json!({"token_budget":budget}));
        assert!(payload(&r).len() <= budget * 4);
        if budget == 4096 {
            assert!(payload(&r).starts_with("z.rs: hub"));
        }
    }
    for (q, symbol) in [
        ("typd", "typed"),
        ("scrip", "scripted"),
        ("pyth", "pythonic"),
        ("fall", "fallback"),
        ("hu", "hub"),
    ] {
        let r = call(&mut s, "symbol_search", json!({"q":q}));
        assert_eq!(
            r["result"]["structuredContent"]["symbols"][0]["name"],
            symbol
        );
    }
    let r = call(&mut s, "symbol_search", json!({"q":"search_"}));
    assert_eq!(
        r["result"]["structuredContent"]["symbols"]
            .as_array()
            .unwrap()
            .len(),
        50
    );
    let r = call(&mut s, "symbol_search", json!({"q":"phantom"}));
    assert_eq!(r["result"]["structuredContent"]["symbols"], json!([]));
    let r = call(&mut s, "callers_callees", json!({"symbol":"hub"}));
    assert_eq!(r["result"]["structuredContent"]["approximate"], true);
    assert_eq!(
        r["result"]["structuredContent"]["callers"],
        json!(["pythonic", "scripted", "typed"])
    );
    let r = call(&mut s, "callers_callees", json!({"symbol":"typed"}));
    assert_eq!(r["result"]["structuredContent"]["callees"], json!(["hub"]));
}

fn git(f: &Fixture, args: &[&str]) -> String {
    let o = Command::new("git")
        .arg("-C")
        .arg(&f.work)
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    String::from_utf8(o.stdout).unwrap().trim().to_owned()
}

#[test]
fn lexical_graph_ranking_and_budget() {
    let f = Fixture::new();
    fs::write(f.work.join("shared.go"), "func common_name() {}\n").unwrap();
    for name in ["first", "second"] {
        fs::write(
            f.work.join(format!("{name}.go")),
            format!("func {name}() {{ common_name() }}\n"),
        )
        .unwrap();
    }
    fs::write(
        f.work.join("defs.go"),
        (0..75)
            .map(|i| format!("func item_{i}() {{}}\n"))
            .collect::<String>(),
    )
    .unwrap();
    let mut s = f.server();
    let r = call(&mut s, "repo_map", json!({"token_budget":4}));
    assert!(payload(&r).starts_with("shared.go:"));
    assert!(payload(&r).len() <= 16);
    let r = call(&mut s, "symbol_search", json!({"q":"itm"}));
    assert_eq!(
        r["result"]["structuredContent"]["symbols"]
            .as_array()
            .unwrap()
            .len(),
        50
    );
    let r = call(&mut s, "callers_callees", json!({"symbol":"missing"}));
    assert_eq!(r["result"]["structuredContent"]["approximate"], true);
}

#[test]
fn ignored_historical_blob_stays_out_of_contract_diff() {
    let f = Fixture::new();
    git(&f, &["init", "-q"]);
    fs::write(f.work.join("excluded.rs"), "pub fn excluded_contract() {}").unwrap();
    git(&f, &["add", "excluded.rs"]);
    git(&f, &["commit", "-qm", "baseline"]);
    fs::write(f.work.join(".gitignore"), "/excluded.rs\n").unwrap();
    fs::remove_file(f.work.join("excluded.rs")).unwrap();
    let mut s = f.server();
    let r = call(&mut s, "contract_diff", json!({}));
    assert_eq!(payload(&r), "");
}

#[test]
fn contract_diff_never_follows_a_gitfile_redirect_after_startup() {
    let outside = Fixture::new();
    git(&outside, &["init", "-q"]);
    fs::write(outside.work.join("api.rs"), "pub fn foreign_contract() {}").unwrap();
    git(&outside, &["add", "api.rs"]);
    git(&outside, &["commit", "-qm", "external"]);
    let foreign = git(&outside, &["rev-parse", "HEAD"]);
    let target = git(&outside, &["rev-parse", "--absolute-git-dir"]);
    let redirect = format!("gitdir: {target}\n");

    let empty = Fixture::new();
    let mut server = empty.server();
    fs::write(empty.work.join(".git"), &redirect).unwrap();
    let denied = call(&mut server, "contract_diff", json!({"since":foreign}));
    assert_eq!(denied["error"]["code"], -32001);

    for separate in [true, false] {
        let f = Fixture::new();
        if separate {
            git(&f, &["init", "-q", "--separate-git-dir=../metadata"]);
        } else {
            git(&f, &["init", "-q"]);
        }
        fs::write(f.work.join("api.rs"), "pub fn local_contract() {}").unwrap();
        git(&f, &["add", "api.rs"]);
        git(&f, &["commit", "-qm", "local"]);
        let local = git(&f, &["rev-parse", "HEAD"]);
        let mut server = f.server();
        fs::remove_file(f.work.join("api.rs")).unwrap();
        let before = call(&mut server, "contract_diff", json!({}));
        assert!(payload(&before).contains("local_contract"));

        let dotgit = f.work.join(".git");
        fs::rename(&dotgit, f.tmp.path().join("original")).unwrap();
        fs::write(&dotgit, &redirect).unwrap();
        assert_eq!(git(&f, &["rev-parse", "HEAD"]), foreign);
        let denied = call(&mut server, "contract_diff", json!({"since":foreign}));
        assert_eq!(denied["error"]["code"], -32001);
        assert!(!denied.to_string().contains("foreign_contract"));
        if separate {
            // The startup gitdir is still intact, so both paths must use its objects.
            for args in [json!({}), json!({"since":local})] {
                let after = call(&mut server, "contract_diff", args);
                assert_eq!(payload(&after), payload(&before));
            }
        }
    }
}

#[test]
fn public_contracts_against_pinned_baseline_and_explicit_sha() {
    let f = Fixture::new();
    git(&f, &["init", "-q"]);
    fs::write(
        f.work.join("api.rs"),
        "pub fn same() { x(); }\npub fn old() {}",
    )
    .unwrap();
    fs::write(
        f.work.join("gone.ts"),
        "export interface Gone { x: number; }",
    )
    .unwrap();
    git(&f, &["add", "api.rs", "gone.ts"]);
    git(&f, &["commit", "-qm", "baseline"]);
    let first = git(&f, &["rev-parse", "HEAD"]);
    let mut s = f.server();
    fs::remove_file(f.work.join("gone.ts")).unwrap();
    fs::write(
        f.work.join("api.rs"),
        "pub fn same() { y(); }\nfn hidden() {}\npub fn new(x: i32) {}",
    )
    .unwrap();
    fs::write(
        f.work.join("api.ts"),
        "export function added(x: string) { return x; }",
    )
    .unwrap();
    git(&f, &["add", "-A"]);
    git(&f, &["commit", "-qm", "second"]);
    let r = call(&mut s, "contract_diff", json!({}));
    let d = payload(&r);
    for word in [
        "- api.rs: pub fn old",
        "+ api.rs: pub fn new",
        "- gone.ts: export interface Gone",
        "+ api.ts: export function added",
    ] {
        assert!(d.contains(word), "{d}");
    }
    for word in ["hidden", "same", "return"] {
        assert!(!d.contains(word));
    }
    assert_eq!(
        d,
        payload(&call(&mut s, "contract_diff", json!({"since":first})))
    );
    assert_eq!(
        "",
        payload(&call(
            &mut s,
            "contract_diff",
            json!({"since":git(&f,&["rev-parse","HEAD"])})
        ))
    );
    fs::write(
        f.work.join("wide.rs"),
        (0..5000)
            .map(|i| format!("pub fn item{i}() {{}}\n"))
            .collect::<String>(),
    )
    .unwrap();
    let r = call(&mut s, "contract_diff", json!({}));
    assert!(payload(&r).len() > 60000);
    assert!(r.to_string().len() <= 65536);
}

#[test]
fn escaped_pages_and_large_request_budgets_obey_controller_limits() {
    let f = Fixture::new();
    let data = "\"\n\\\u{0}\u{754c}".repeat(153);
    fs::write(f.work.join("escaped"), &data).unwrap();
    fs::write(
        f.work.join("long-source-name.rs"),
        "pub fn long_symbol() {}",
    )
    .unwrap();
    let mut s = Server::with_limits(
        Scope::new(&f.work, None).unwrap(),
        &f.audit,
        None,
        Limits::new(Some(512), Some(2)).unwrap(),
    )
    .unwrap();
    let mut rebuilt = String::new();
    loop {
        let r = s.dispatch(json!({"jsonrpc":"2.0","id":"escaped\"id".repeat(4),
            "method":"tools/call","params":{"name":"read_range","arguments":{"path":"escaped","start":rebuilt.len()}}})).unwrap();
        let p = page(&r, 512);
        let part = p["content"].as_str().unwrap();
        assert!(!part.is_empty());
        rebuilt.push_str(part);
        if p["nextOffset"].is_null() {
            break;
        }
        assert_eq!(p["nextOffset"], rebuilt.len());
    }
    assert_eq!(rebuilt, data);
    let r = call(&mut s, "repo_map", json!({"token_budget":usize::MAX}));
    assert_eq!(payload(&r).len(), 8);
    let r = call(
        &mut s,
        "read_range",
        json!({"path":"escaped","start":data.len()}),
    );
    assert_eq!(
        page(&r, 512),
        &json!({"content":"","encoding":"utf-8","nextOffset":null})
    );
}

#[test]
fn source_tools_exclude_materialized_inputs_in_every_layout() {
    for location in [".kordox/ctx/assigned", "../external", "artifacts"] {
        let f = Fixture::new();
        git(&f, &["init", "-q"]);
        let dir = f.work.join(location);
        fs::create_dir_all(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        fs::write(f.work.join("src.rs"), "pub fn source() {}").unwrap();
        for root in [&dir, &f.bundle] {
            fs::write(root.join("foo.rs"), "pub fn material_old() {}").unwrap();
        }
        git(&f, &["add", "-f", "."]);
        git(&f, &["commit", "-qm", "baseline"]);
        for root in [&dir, &f.bundle] {
            fs::write(root.join("foo.rs"), "pub fn material_new() { source(); }").unwrap();
        }
        let mut s = Server::new(Scope::new(&f.work, Some(&dir)).unwrap(), &f.audit, None).unwrap();
        assert_eq!(payload(&call(&mut s, "contract_diff", Value::Null)), "");
        assert!(
            !payload(&call(&mut s, "repo_map", json!({"token_budget":4096})))
                .contains("material_new")
        );
        assert_eq!(
            call(&mut s, "symbol_search", json!({"q":"material_new"}))["result"]
                ["structuredContent"]["symbols"],
            json!([])
        );
        assert_eq!(
            call(&mut s, "callers_callees", json!({"symbol":"source"}))["result"]
                ["structuredContent"]["callers"],
            json!([])
        );
    }
}

#[test]
fn contract_diff_attributes_impl_methods_and_fields_to_their_types() {
    let f = Fixture::new();
    git(&f, &["init", "-q"]);
    let decls = "pub struct A { pub x: i32 }\npub struct B(pub i32);";
    let a = "impl A { pub fn new() -> Self { todo!() } }";
    let b = "impl B { pub fn new() -> Self { todo!() } }";
    fs::write(f.work.join("api.rs"), format!("{decls}\n{a}\n{b}")).unwrap();
    git(&f, &["add", "api.rs"]);
    git(&f, &["commit", "-qm", "baseline"]);
    fs::write(
        f.work.join("api.rs"),
        format!("{}\n{b}", decls.replace("i32", "u32")),
    )
    .unwrap();
    let mut s = f.server();
    let r = call(&mut s, "contract_diff", json!({}));
    let lines: Vec<_> = payload(&r).lines().collect();
    assert!(lines.contains(&"- api.rs: impl A: pub fn new ( ) -> Self"));
    assert_eq!(lines.len(), 5, "{lines:?}");
    assert_eq!(lines.iter().filter(|s| s.contains("pub struct")).count(), 4);
}
