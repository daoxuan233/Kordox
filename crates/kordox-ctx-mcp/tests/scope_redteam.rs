mod common;
use common::{call, Fixture};
use kordox_ctx_mcp::{protocol::Server, scope::Scope};
use serde_json::{json, Value};
use std::{fs, path::Path};

fn put(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

#[test]
fn hard_denials_even_with_negated_ignore_rules_and_bundle_aliases() {
    let f = Fixture::new();
    let private = "audit-content-canary";
    let forbidden = [
        ".git/config",
        ".env",
        ".env.backup",
        "a/nested.PEM",
        "a/key.key",
        "id_rsa",
        ".ssh/config",
        ".kordox/verify.toml",
        ".kordox/ctx/other/patch",
        ".kordox/ctx/assigned/data/id_local",
        ".kordox/ctx/assigned/.kordox/config",
    ];
    for path in forbidden {
        put(&f.work.join(path), private);
    }
    put(&f.work.join(".gitignore"), "!*.pem\n!.env\n");
    put(&f.bundle.join("visible"), "ordinary-content-canary");
    put(&f.tmp.path().join("outside"), private);
    let mut s = f.server();
    let outside = f.tmp.path().join("outside");
    for path in forbidden.into_iter().chain([
        "../outside",
        "bundle:../other/patch",
        outside.to_str().unwrap(),
    ]) {
        let r = call(&mut s, "read_range", json!({"path":path,"start":0}));
        assert!(r.get("error").is_some(), "{path}");
        assert!(!r.to_string().contains(private));
    }
    assert_eq!(
        call(
            &mut s,
            "read_range",
            json!({"path":"bundle:visible","start":0})
        )["result"]["structuredContent"]["content"],
        "ordinary-content-canary"
    );
    assert!(call(&mut s, private, json!({"x":private}))
        .get("error")
        .is_some());
    let audit = fs::read_to_string(&f.audit).unwrap();
    assert!(!audit.contains("canary"));
    let rows: Vec<Value> = audit
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(rows.len(), forbidden.len() + 5);
    assert!(rows.iter().all(|r| r.as_object().unwrap().len() == 7
        && r["ts"].is_number()
        && r["duration_ms"].is_number()));
    assert!(rows[..forbidden.len() + 3]
        .iter()
        .all(|r| r["status"] == "error"
            && r["status_code"] == -32001
            && r["bytes"] == 0
            && r["rel_path"].is_null()));
    let ok = &rows[rows.len() - 2];
    assert_eq!(ok["rel_path"], ".kordox/ctx/assigned/visible");
    assert_eq!(ok["bytes"], "ordinary-content-canary".len());
    assert_eq!(ok["tool"], "read_range");
    assert_eq!(ok["status_code"], 0);
    assert_eq!(ok["status"], "ok");
    assert_eq!(rows.last().unwrap()["tool"], "unknown");
}

#[test]
fn gitignore_is_nested_and_applies_to_explicit_reads_and_index() {
    let f = Fixture::new();
    put(
        &f.work.join(".gitignore"),
        "\u{feff}/root.go\n*.tmp\nskip/\n.kordox/\n",
    );
    put(&f.work.join("sub/.gitignore"), "!keep.tmp\nlocal.rs\n");
    put(&f.bundle.join(".gitignore"), "skip.rs\n");
    put(&f.bundle.join("readable.rs"), "bundle data");
    for name in [
        "root.go",
        "sub/drop.tmp",
        "sub/local.rs",
        "sub/skip/f.rs",
        ".kordox/ctx/assigned/skip.rs",
    ] {
        put(&f.work.join(name), "pub fn hidden_unique() {}");
    }
    for name in ["sub/keep.tmp", "sub/root.go"] {
        put(&f.work.join(name), "func visible_unique() {}");
    }
    let mut s = f.server();
    for name in ["bundle:readable.rs", ".kordox/ctx/assigned/readable.rs"] {
        assert_eq!(
            call(&mut s, "read_range", json!({"path":name,"start":0}))["result"]
                ["structuredContent"]["content"],
            "bundle data"
        );
    }
    for name in [
        "root.go",
        "sub/drop.tmp",
        "sub/local.rs",
        "sub/skip/f.rs",
        "bundle:skip.rs",
    ] {
        assert!(call(&mut s, "read_range", json!({"path":name,"start":0}))
            .get("error")
            .is_some());
    }
    for name in ["sub/keep.tmp", "sub/root.go"] {
        assert!(call(&mut s, "read_range", json!({"path":name,"start":0}))
            .get("result")
            .is_some());
    }
    let r = call(&mut s, "symbol_search", json!({"q":"hidden_unique"}));
    assert_eq!(r["result"]["structuredContent"]["symbols"], json!([]));
    let r = call(&mut s, "symbol_search", json!({"q":"visible_unique"}));
    assert_eq!(
        r["result"]["structuredContent"]["symbols"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    put(&f.work.join("sub/.gitignore"), "*");
    assert!(call(
        &mut s,
        "read_range",
        json!({"path":"sub/root.go","start":0})
    )
    .get("error")
    .is_some());
}

#[test]
fn invalid_roots_devices_and_streams() {
    let f = Fixture::new();
    // Path::join on a verbatim Windows path folds ".." before Scope sees it.
    let traversal = format!(
        "{0}{1}sub{1}..",
        f.work.display(),
        std::path::MAIN_SEPARATOR
    );
    for root in [
        Path::new("."),
        &f.work.join("missing"),
        Path::new(&traversal),
    ] {
        assert!(Scope::new(root, Some(&f.bundle)).is_err());
        assert!(Scope::new(&f.work, Some(root)).is_err());
    }
    let scope = Scope::new(&f.work, Some(&f.bundle)).unwrap();
    for name in [
        "CON",
        "prn.txt",
        "AUX",
        "Nul.",
        "COM1",
        "com9.rs",
        "LPT1.data",
        "LPT9",
        "x.rs:stream",
    ] {
        #[cfg(unix)]
        put(&f.work.join(name), "device-alias");
        assert!(scope.open(Path::new(name)).is_err(), "{name}");
    }
    assert!(Scope::new(&f.work, Some(&f.work)).is_err());
    let other = f.work.join(".kordox/private");
    fs::create_dir_all(&other).unwrap();
    assert!(Scope::new(&f.work, Some(&other)).is_err());
    for rel in [
        "private/.kordox/ctx/b",
        ".kordox/ctx/b/.kordox/ctx/c",
        "id_keys/b",
    ] {
        let invalid = f.work.join(rel);
        fs::create_dir_all(&invalid).unwrap();
        assert!(Scope::new(&f.work, Some(&invalid)).is_err());
    }
}

#[cfg(windows)]
fn directory_link(target: &Path, link: &Path) {
    // Both paths are private test fixtures. Use a junction without requiring developer mode.
    fn plain(p: &Path) -> String {
        let p = p.to_str().unwrap();
        p.strip_prefix(r"\\?\").unwrap_or(p).replace('/', "\\")
    }
    let r = std::process::Command::new("cmd")
        .args(["/d", "/c", "mklink", "/j"])
        .arg(plain(link))
        .arg(plain(target))
        .output()
        .unwrap();
    assert!(r.status.success(), "{}", String::from_utf8_lossy(&r.stderr));
}
#[cfg(unix)]
fn directory_link(target: &Path, link: &Path) {
    std::os::unix::fs::symlink(target, link).unwrap();
}

#[test]
fn linked_directory_never_becomes_a_root_or_index_input() {
    let f = Fixture::new();
    let outside = f.tmp.path().join("other");
    put(&outside.join("source.rs"), "pub fn outside_canary() {}");
    let link = f.bundle.join("link");
    directory_link(&outside, &link);
    assert!(Scope::new(&f.work, Some(&link)).is_err());
    let mut s = f.server();
    assert!(call(
        &mut s,
        "read_range",
        json!({"path":"bundle:link/source.rs","start":0})
    )
    .get("error")
    .is_some());
    let r = call(&mut s, "symbol_search", json!({"q":"outside_canary"}));
    assert_eq!(r["result"]["structuredContent"]["symbols"], json!([]));
    assert!(!fs::read_to_string(f.audit)
        .unwrap()
        .contains("outside_canary"));
}

#[test]
fn external_bundle_is_scoped_separately() {
    let f = Fixture::new();
    let bundle = f
        .tmp
        .path()
        .join("host~data/id_controller/.kordox/materialized");
    put(&bundle.join("patch"), "bytes");
    put(&bundle.join("private.pem"), "blocked");
    put(&f.work.join("note"), "local");
    let s = Scope::new(&f.work, Some(&bundle)).unwrap();
    for path in [bundle.join("patch"), f.work.join("note")] {
        assert_eq!(
            s.open(&path).unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied
        );
        assert!(s
            .open(Path::new(&format!("bundle:{}", path.display())))
            .is_err());
    }
    assert!(s.open(Path::new("note")).is_ok());
    assert!(s.open(Path::new("bundle:patch")).is_ok());
    assert!(s.open(Path::new("bundle:private.pem")).is_err());
    assert!(s.open(&f.bundle.join("patch")).is_err());
}

#[test]
fn audit_must_be_outside_both_readable_roots() {
    let f = Fixture::new();
    let bundle = f.tmp.path().join("separate");
    fs::create_dir(&bundle).unwrap();
    for dir in [&f.work, &bundle] {
        for path in [dir.to_owned(), dir.join("new.jsonl")] {
            let scope = Scope::new(&f.work, Some(&bundle)).unwrap();
            assert!(Server::new(scope, &path, None).is_err());
        }
        assert!(!dir.join("context-mcp.jsonl").exists());
        assert!(!dir.join("new.jsonl").exists());
    }
}

#[test]
fn linked_file_is_never_read_or_indexed() {
    let f = Fixture::new();
    let outside = f.tmp.path().join("outside.rs");
    put(&outside, "pub fn outside_file_marker() {}");
    for path in [f.work.join("link.rs"), f.bundle.join("link.rs")] {
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &path).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_file(&outside, &path).unwrap();
    }
    let mut s = f.server();
    for path in ["link.rs", "bundle:link.rs", ".kordox/ctx/assigned/link.rs"] {
        assert_eq!(
            call(&mut s, "read_range", json!({"path":path,"start":0}))["error"]["code"],
            -32001
        );
    }
    assert_eq!(
        call(&mut s, "symbol_search", json!({"q":"outside_file_marker"}))["result"]
            ["structuredContent"]["symbols"],
        json!([])
    );
}
