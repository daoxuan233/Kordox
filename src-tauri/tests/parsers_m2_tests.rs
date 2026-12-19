#![cfg(feature = "mod-drivers")]
#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use std::{collections::BTreeMap, fs, io, path::Path};

use arrangement_studio::runner::{
    contract::{AgentEvent, ShapeType},
    parsers::{shapes::AGY_WRITE_TOOL_NAMES, ParserFactory, ParserId},
};
use sha2::{Digest, Sha256};

type Call<'a> = (ShapeType, &'a str, &'a str, &'a str, u64);
const SAMPLE: &str = r"<CWD>\sample.txt";

fn check_capture(fixture: &str, expected: &[Call<'_>]) {
    let mut parser = ParserId::AgyStreamJson.create();
    assert!(parser.capabilities().span.file);
    let events: Vec<_> = fixture
        .lines()
        .flat_map(|line| parser.parse_line(line.as_bytes()))
        .collect();
    let calls: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            AgentEvent::ToolCall {
                shape,
                name,
                target,
                call_id,
                ..
            } => Some((*shape, name.as_str(), target.as_deref(), call_id.as_deref())),
            _ => None,
        })
        .collect();
    let results: Vec<_> = events
        .iter()
        .filter_map(|event| match event {
            AgentEvent::ToolResult {
                call_id,
                ok,
                duration_ms,
                ..
            } => {
                assert_eq!(*ok, None);
                Some((call_id.as_deref(), *duration_ms))
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        calls,
        expected
            .iter()
            .map(|&(shape, name, path, id, _)| { (shape, name, Some(path), Some(id)) })
            .collect::<Vec<_>>()
    );
    assert_eq!(
        results,
        expected
            .iter()
            .map(|&(_, _, _, id, ms)| { (Some(id), Some(ms)) })
            .collect::<Vec<_>>()
    );
    assert!(matches!(
        events.last(),
        Some(AgentEvent::Result {
            is_error: false,
            ..
        })
    ));
    assert!(parser.finish().is_empty());
}

fn tree(root: &Path) -> io::Result<BTreeMap<String, Option<[u8; 32]>>> {
    let mut entries = BTreeMap::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if entry.file_type()?.is_dir() {
            for (child, digest) in tree(&path)? {
                entries.insert(format!("{name}/{child}"), digest);
            }
            entries.insert(name, None);
        } else {
            entries.insert(name, Some(Sha256::digest(fs::read(path)?).into()));
        }
    }
    Ok(entries)
}

#[test]
fn s1_captures_replay_without_project_tree_changes() -> io::Result<()> {
    let workspace = tempfile::tempdir()?;
    let project = workspace.path().join("project");
    let nested = project.join("src");
    fs::create_dir_all(&nested)?;
    fs::write(project.join("sample.txt"), "protected project data")?;
    fs::write(nested.join("sentinel.txt"), "nested project data")?;
    let before = tree(&project)?;

    assert_eq!(AGY_WRITE_TOOL_NAMES, &["write_file", "edit_file"]);
    check_capture(
        include_str!("fixtures/streams/agy/1.5.18-m2/edit-replace.stdout.jsonl"),
        &[
            (ShapeType::Tool, "read_file", SAMPLE, "2", 236),
            (ShapeType::File, "edit_file", SAMPLE, "4", 1685),
        ],
    );
    check_capture(
        include_str!("fixtures/streams/agy/1.5.18-m2/edit-multi.stdout.jsonl"),
        &[],
    );
    check_capture(
        include_str!("fixtures/streams/agy/1.5.18-m2/edit-write.stdout.jsonl"),
        &[(ShapeType::File, "write_file", SAMPLE, "2", 1490)],
    );
    check_capture(
        include_str!("fixtures/streams/agy/1.5.16/write-tool.stdout.jsonl"),
        &[(ShapeType::File, "write_file", "<WRITE_CANARY>", "2", 1252)],
    );
    assert_eq!(tree(&project)?, before);
    Ok(())
}

#[test]
fn codex_m2_capture_has_no_tool_events() {
    let capture = include_str!("fixtures/streams/codex/sandbox-01/p-m2-02.jsonl");
    let mut parser = ParserId::CodexExecJson.create();
    let events: Vec<_> = capture
        .lines()
        .flat_map(|line| parser.parse_line(line.as_bytes()))
        .collect();
    assert!(events
        .iter()
        .any(|e| matches!(e, AgentEvent::Message { .. })));
    assert!(events.iter().all(|e| !matches!(
        e,
        AgentEvent::ToolCall { .. } | AgentEvent::ToolResult { .. }
    )));
}
