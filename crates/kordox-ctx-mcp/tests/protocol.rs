mod common;
use common::{call, Fixture};
use kordox_ctx_mcp::protocol::serve;
use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};

#[test]
fn stdio_lifecycle() {
    let f = Fixture::new();
    std::fs::write(f.work.join("note"), "hello").unwrap();
    std::fs::write(f.bundle.join("note"), "not assigned").unwrap();
    let mut proc = Command::new(env!("CARGO_BIN_EXE_kordox-ctx-mcp"))
        .arg("--worktree")
        .arg(&f.work)
        .args(["--max-response-bytes", "512", "--max-repo-map-tokens", "2"])
        .arg("--audit")
        .arg(&f.audit)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = proc.stdin.take().unwrap();
    for req in [
        json!({"id":"i","method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}),
        json!({"method":"notifications/initialized","params":null}),
        json!({"id":2,"method":"ping","params":null}),
        json!({"id":3,"method":"tools/list","params":null}),
        json!({"id":4,"method":"tools/call","params":{"name":"read_range","arguments":{"path":"note","start":0}}}),
        json!({"id":5,"method":"files/write"}),
        json!({"id":7,"method":"tools/call","params":{"name":"read_range","arguments":{"path":"bundle:note","start":0}}}),
        json!({"id":8,"method":"tools/call","params":{"name":"repo_map","arguments":{"token_budget":1000000}}}),
        json!({"id":6,"method":"shutdown"}),
    ] {
        let mut req = req;
        req["jsonrpc"] = json!("2.0");
        writeln!(input, "{req}").unwrap();
    }
    drop(input);
    let out = proc.wait_with_output().unwrap();
    assert!(out.status.success());
    let replies: Vec<Value> = std::str::from_utf8(&out.stdout)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(replies.len(), 8);
    assert_eq!(replies[0]["result"]["protocolVersion"], "2025-03-26");
    assert_eq!(replies[0]["id"], "i");
    assert_eq!(replies[1]["result"], json!({}));
    let names: Vec<_> = replies[2]["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        [
            "repo_map",
            "symbol_search",
            "read_range",
            "callers_callees",
            "contract_diff"
        ]
    );
    assert_eq!(
        replies[3]["result"]["structuredContent"]["content"],
        "hello"
    );
    assert_eq!(replies[4]["error"]["code"], -32601);
    assert_eq!(replies[5]["error"]["code"], -32001);
    assert!(
        replies[6]["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .len()
            <= 8
    );
    assert_eq!(replies[7]["result"], Value::Null);
    let audit = std::fs::read_to_string(&f.audit).unwrap();
    let first: Value = serde_json::from_str(audit.lines().next().unwrap()).unwrap();
    assert_eq!(
        (first["rel_path"].as_str(), first["status"].as_str()),
        (Some("note"), Some("ok"))
    );
    assert!(!audit.contains("hello"));
}

#[test]
fn framed_ping_uses_exact_byte_count() {
    let f = Fixture::new();
    let body = json!({"jsonrpc":"2.0","id":"frame","method":"ping"}).to_string();
    for headers in [
        format!(
            "Content-Length: {}\r\nContent-Type: application/json",
            body.len()
        ),
        format!(
            "X-Trace: test\r\nContent-Type: application/json\r\ncontent-length: {}",
            body.len()
        ),
    ] {
        let wire = format!("{headers}\r\n\r\n{body}");
        let mut out = Vec::new();
        serve(f.server(), wire.as_bytes(), &mut out).unwrap();
        let (header, payload) = std::str::from_utf8(&out)
            .unwrap()
            .split_once("\r\n\r\n")
            .unwrap();
        assert_eq!(header, format!("Content-Length: {}", payload.len()));
        assert_eq!(
            serde_json::from_str::<Value>(payload).unwrap()["id"],
            "frame"
        );
    }
    for bad in [
        "Content-Type: text/plain\r\n\r\n",
        "X-Trace: test\nContent-Length: 4\nContent-Length: 4\n\nnull",
    ] {
        assert!(serve(f.server(), bad.as_bytes(), Vec::new()).is_err());
    }
}

#[test]
fn cli_rejects_limits_above_the_spec() {
    let f = Fixture::new();
    for (flag, value) in [
        ("--max-response-bytes", "65537"),
        ("--max-repo-map-tokens", "16385"),
    ] {
        let out = Command::new(env!("CARGO_BIN_EXE_kordox-ctx-mcp"))
            .arg("--worktree")
            .arg(&f.work)
            .arg("--audit")
            .arg(&f.audit)
            .args([flag, value])
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(!out.status.success());
    }
}

#[test]
fn malformed_requests_cannot_call_tools() {
    let f = Fixture::new();
    let mut s = f.server();
    for (name, args) in [
        ("write", json!({})),
        ("repo_map", json!({"token_budget":-1})),
        ("symbol_search", json!({"q":42})),
        ("callers_callees", json!({"symbol":""})),
        ("read_range", json!({"path":"a","start":2,"end":1})),
        ("contract_diff", json!({"since":"--all"})),
        ("contract_diff", json!({"extra":true})),
    ] {
        assert_eq!(call(&mut s, name, args)["error"]["code"], -32602);
    }
    let mut out = Vec::new();
    serve(s, &b"not-json\n{}\n"[..], &mut out).unwrap();
    let replies: Vec<Value> = std::str::from_utf8(&out)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(replies[0]["error"]["code"], -32700);
    assert_eq!(replies[1]["error"]["code"], -32600);
}
