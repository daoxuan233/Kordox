use std::{fs, io, path::Path};

// An exception is one declaration, not permission to branch anywhere in that file.
const REGISTERED: &[(&str, &str, &str)] = &[
    (
        "arr-types/src/catalog.rs",
        r#""claude","#,
        "built-in DriverSpec data",
    ),
    (
        "arr-types/src/catalog.rs",
        r#"("codex", include_str!("../../../catalog/drivers/codex.json")),"#,
        "built-in DriverSpec data",
    ),
    (
        "arr-types/src/template.rs",
        r#""claude" | "lead" | "planner" => Planner,"#,
        "v1.1 role decoding",
    ),
    (
        "arr-types/src/template.rs",
        r#""gemini" | "collaborator" | "review" | "reviewer" => Reviewer,"#,
        "v1.1 role decoding",
    ),
    (
        "arr-types/src/template.rs",
        r#""codex" | "execute" | "executor" => Executor,"#,
        "v1.1 role decoding",
    ),
    (
        "arr-types/src/drivers.rs",
        r#""agy" | "claude" | "codex" | "custom-deepseek" | "ssh" | "lan""#,
        "reserved built-in identities, not routing",
    ),
    (
        "arr-kernel/src/storage/lane.rs",
        r#"Slot::Planner | Slot::Synthesizer => "claude","#,
        "closed SQL role codes, legacy pins and board projection",
    ),
    (
        "arr-kernel/src/storage/lane.rs",
        r#"Slot::Reviewer => "gemini","#,
        "closed SQL role codes, legacy pins and board projection",
    ),
    (
        "arr-kernel/src/storage/lane.rs",
        r#"Slot::Executor | Slot::Verifier => "codex","#,
        "closed SQL role codes, legacy pins and board projection",
    ),
    (
        "arr-kernel/src/storage/lane.rs",
        r#"Slot::Planner | Slot::Synthesizer => Role::Claude,"#,
        "closed SQL role codes, legacy pins and board projection",
    ),
    (
        "arr-kernel/src/storage/lane.rs",
        r#"Slot::Reviewer => Role::Gemini,"#,
        "closed SQL role codes, legacy pins and board projection",
    ),
    (
        "arr-kernel/src/storage/lane.rs",
        r#"Slot::Executor | Slot::Verifier => Role::Codex,"#,
        "closed SQL role codes, legacy pins and board projection",
    ),
    (
        "arr-kernel/src/storage/lane.rs",
        r#"Role::Claude => Slot::Planner,"#,
        "closed SQL role codes, legacy pins and board projection",
    ),
    (
        "arr-kernel/src/storage/lane.rs",
        r#"Role::Gemini => Slot::Reviewer,"#,
        "closed SQL role codes, legacy pins and board projection",
    ),
    (
        "arr-kernel/src/storage/lane.rs",
        r#"Role::Codex => Slot::Executor,"#,
        "closed SQL role codes, legacy pins and board projection",
    ),
    (
        "arr-kernel/src/storage/lane.rs",
        r#"Role::Claude => &pins.claude,"#,
        "closed SQL role codes, legacy pins and board projection",
    ),
    (
        "arr-kernel/src/storage/lane.rs",
        r#"Role::Gemini => &pins.gemini,"#,
        "closed SQL role codes, legacy pins and board projection",
    ),
    (
        "arr-kernel/src/storage/lane.rs",
        r#"Role::Codex => &pins.codex,"#,
        "closed SQL role codes, legacy pins and board projection",
    ),
    (
        "arr-kernel/src/storage/lane.rs",
        r#"Role::Claude => BoardLaneRole::Claude,"#,
        "closed SQL role codes, legacy pins and board projection",
    ),
    (
        "arr-kernel/src/storage/lane.rs",
        r#"Role::Gemini => BoardLaneRole::Gemini,"#,
        "closed SQL role codes, legacy pins and board projection",
    ),
    (
        "arr-kernel/src/storage/lane.rs",
        r#"Role::Codex => BoardLaneRole::Codex,"#,
        "closed SQL role codes, legacy pins and board projection",
    ),
    (
        "arr-kernel/src/aliases/model.rs",
        r#"pub(super) const CODEX_EFFORT_ARGS: PinnedEffort = PinnedEffort("codex");"#,
        "pinned CLI effort flag check, not role routing",
    ),
    (
        "arr-kernel/src/aliases/model.rs",
        r#"&& (driver == "codex" || safe(&invoke.effort_args))"#,
        "pinned CLI read-only effort flag check, not role routing",
    ),
    (
        "arr-kernel/src/aliases/resolve.rs",
        r#"&& driver == "claude""#,
        "CLI read-only safety check, not role routing",
    ),
    (
        "arr-kernel/src/aliases/validate.rs",
        r#"let effort_safe = driver != "codex""#,
        "V-21 CLI read-only effort flag check, not role routing",
    ),
    (
        "arr-types/src/template.rs",
        r#"&& crate::catalog::pinned_template("claude", "readonly-chat").is_some_and(|pin| {"#,
        "pinned CLI read-only --tools token check, not role routing",
    ),
    (
        "arr-types/src/template.rs",
        r#"if driver == "claude" {"#,
        "per-driver read-only dangerous flag filter, not role routing",
    ),
    (
        "arr-kernel/src/orchestrator/race/report.rs",
        r#""claude""#,
        "display-safe model family token allowlist, not role routing",
    ),
    (
        "arr-kernel/src/orchestrator/race/report.rs",
        r#"| "gemini""#,
        "display-safe model family token allowlist, not role routing",
    ),
    (
        "arr-kernel/src/orchestrator/race/report.rs",
        r#"| "codex""#,
        "display-safe model family token allowlist, not role routing",
    ),
];

fn test_only_cfg(text: &str) -> bool {
    let Some(predicate) = text
        .strip_prefix("#[cfg(")
        .and_then(|s| s.strip_suffix(")]"))
    else {
        return false;
    };
    let predicate = predicate.trim();
    let Some(args) = predicate
        .strip_prefix("all(")
        .and_then(|s| s.strip_suffix(')'))
    else {
        return predicate == "test";
    };
    // Only a top-level conjunct requires test. In particular, any(test, windows)
    // and not(test) can both compile into a production binary.
    let mut depth = 0;
    let mut quoted = false;
    let mut escaped = false;
    args.split(|ch| {
        match ch {
            _ if escaped => escaped = false,
            '\\' if quoted => escaped = true,
            '"' => quoted = !quoted,
            '(' if !quoted => depth += 1,
            ')' if !quoted => depth -= 1,
            ',' if !quoted && depth == 0 => return true,
            _ => {}
        }
        false
    })
    .any(|arg| arg.trim() == "test")
}

fn violations(file: &str, source: &str) -> Vec<usize> {
    let mut found = vec![];
    let mut test = false;
    let mut depth = 0i32;
    for (line, text) in source.lines().enumerate() {
        let text = text.split("//").next().unwrap_or_default().trim();
        if test_only_cfg(text) {
            test = true;
            continue;
        }
        if test {
            if depth == 0 && text.starts_with("#[") {
                continue;
            }
            depth += text.matches('{').count() as i32 - text.matches('}').count() as i32;
            if depth == 0 && text.ends_with(['}', ';', ',']) {
                test = false;
            }
            continue;
        }
        if REGISTERED
            .iter()
            .any(|&(path, pattern, reason)| file == path && text == pattern && !reason.is_empty())
        {
            continue;
        }
        let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
        if [
            "Role::Claude",
            "Role::Codex",
            "Role::Gemini",
            "\"codex\"",
            "\"claude\"",
            "\"gemini\"",
        ]
        .iter()
        .any(|key| compact.contains(*key))
        {
            found.push(line + 1);
        }
    }
    found
}

fn scan(root: &Path, dir: &Path, errors: &mut Vec<String>) -> io::Result<()> {
    for item in fs::read_dir(dir)? {
        let item = item?;
        let path = item.path();
        if item.file_type()?.is_dir() {
            if !["tests", "target", ".git"]
                .iter()
                .any(|&name| item.file_name() == name)
            {
                scan(root, &path, errors)?;
            }
        } else if path.extension().is_some_and(|s| s == "rs") && item.file_name() != "tests.rs" {
            let relative = path
                .strip_prefix(root)
                .map_err(io::Error::other)?
                .to_string_lossy()
                .replace('\\', "/");
            if relative.contains("/src/") {
                for line in violations(&relative, &fs::read_to_string(path)?) {
                    errors.push(format!("{relative}:{line}"));
                }
            }
        }
    }
    Ok(())
}

#[test]
fn no_vendor_role_branching() -> io::Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let mut errors = Vec::new();
    scan(&root, &root, &mut errors)?;
    assert!(
        errors.is_empty(),
        "unregistered vendor branches: {errors:?}"
    );
    Ok(())
}

#[test]
fn catches_scheduling_not_driver_declarations() {
    for injected in [
        "if role == Role::Codex { queue(); }",
        "match lane { BoardLaneRole::Claude => {} }",
        "if executable != \"gemini\" { return; }",
        "matches!(driver_id, \"codex\")",
    ] {
        assert_eq!(violations("arr-types/src/catalog.rs", injected), [1]);
    }
    let data = r#"("codex", include_str!("../../../catalog/drivers/codex.json")),"#;
    assert!(violations("arr-types/src/catalog.rs", data).is_empty());
    assert!(violations("x.rs", "#[cfg(test)]\nmod tests { let _ = Role::Codex; }").is_empty());
}

#[test]
fn conditional_tests_do_not_hide_production_branches() {
    for cfg in [
        "all(test, windows)",
        "all(unix, test)",
        r#"all(feature = "cli", test)"#,
    ] {
        let source =
            format!("#[cfg({cfg})]\nmod tests {{\nlet _ = Role::Claude;\n}}\nlet _ = Role::Codex;");
        assert_eq!(violations("x.rs", &source), [5]);
    }
    for cfg in [
        "any(test, windows)",
        "all(not(test), unix)",
        "all(any(unix, test, windows), debug_assertions)",
        r#"all(feature = "test", unix)"#,
    ] {
        let source = format!("#[cfg({cfg})]\nmod worker {{ let _ = Role::Gemini; }}");
        assert_eq!(violations("x.rs", &source), [2]);
    }
}
