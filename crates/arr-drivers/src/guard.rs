//! D16 observes tool telemetry; it is not a shell sandbox or an approval gate.

use std::path::Path;

use serde_json::{json, Value};

use crate::{
    error::{AppError, ErrorCode},
    runner::contract::{AgentEvent, ShapeType},
};

#[derive(Debug)]
pub struct GuardHit {
    pub rule: &'static str,
    pub summary: String,
    pub detail: Value,
}

const RULES: &[(&str, &str)] = &[
    ("recursive_delete", "递归删除"),
    ("git_destructive", "Git 强制推送或硬重置"),
    ("write_outside_workspace", "工作区外写入"),
    ("credential_access", "访问敏感凭据"),
];

pub fn rule_summary(rule: &str) -> Option<&'static str> {
    RULES
        .iter()
        .find_map(|&(id, summary)| (id == rule).then_some(summary))
}

impl GuardHit {
    fn new(index: usize) -> Self {
        let (rule, summary) = RULES[index];
        Self {
            rule,
            summary: summary.into(),
            // Do not retain operands, paths, tool arguments, or prompts.
            detail: json!({"rule": rule}),
        }
    }

    pub fn error(&self) -> AppError {
        let mut error = AppError::new(
            ErrorCode::InterruptGuardTriggered,
            format!("D16 已打断：{}。已落盘文件不会自动回滚；可由 Claude 重编任务卡、检查并清理后从安全断点重试，或停止整个编排。", self.summary),
        );
        error.detail = Some(self.detail.clone());
        error
    }
}

pub const GUARD_STOPPED: &str = "D16 安全护栏已打断步骤，请查看审计记录并选择恢复方式。";

pub fn scan_tool_call(event: &AgentEvent, work: &Path) -> Option<GuardHit> {
    let AgentEvent::ToolCall {
        shape,
        name,
        target,
        detail,
        ..
    } = event
    else {
        return None;
    };
    let name = name.to_ascii_lowercase();
    let name = tool_leaf(&name);
    let detail = detail.as_ref().unwrap_or(&Value::Null);
    let input = detail
        .get("input")
        .or_else(|| detail.get("arguments"))
        .unwrap_or(detail);
    if command_tool(name) {
        return [
            input["command"].as_str(),
            input["CommandLine"].as_str(),
            target.as_deref(),
        ]
        .into_iter()
        .flatten()
        .find_map(|cmd| scan_command(cmd, work));
    }
    if name == "apply_patch" {
        return [input.as_str(), input["patch"].as_str(), target.as_deref()]
            .into_iter()
            .flatten()
            .flat_map(str::lines)
            .find_map(|line| {
                [
                    "*** Add File: ",
                    "*** Update File: ",
                    "*** Delete File: ",
                    "*** Move to: ",
                ]
                .iter()
                .find_map(|prefix| line.strip_prefix(prefix))
                .and_then(|path| scan_path(path, true, work))
            });
    }
    let write = file_write_tool(*shape, name);
    target
        .as_deref()
        .into_iter()
        .chain(
            [
                "path",
                "Path",
                "file_path",
                "filePath",
                "notebook_path",
                "relativePath",
                "destination",
            ]
            .into_iter()
            .filter_map(|key| input[key].as_str()),
        )
        .chain(
            detail["changes"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|c| c["path"].as_str()),
        )
        .find_map(|path| scan_path(path, write, work))
}

pub fn tool_leaf(name: &str) -> &str {
    if name.starts_with("mcp__") {
        name.rsplit("__").next().unwrap_or(name)
    } else {
        name.rsplit('/').next().unwrap_or(name)
    }
}

pub fn command_tool(name: &str) -> bool {
    matches!(
        name,
        "bash"
            | "shell"
            | "run_command"
            | "command_execution"
            | "exec_command"
            | "run_shell_command"
            | "powershell"
            | "terminal"
    )
}

fn file_write_tool(shape: ShapeType, name: &str) -> bool {
    shape == ShapeType::File
        || matches!(
            name,
            "file_change"
                | "write"
                | "edit"
                | "multiedit"
                | "notebookedit"
                | "write_file"
                | "edit_file"
                | "replace_file_content"
                | "multi_replace_file_content"
                | "sed_file"
                | "notebook_edit"
                | "delete_file"
                | "move_file"
        )
}

fn normalize(path: &str) -> String {
    let path = path.trim().trim_matches(['\'', '"']).replace('\\', "/");
    if let Some(unc) = path
        .strip_prefix("//?/UNC/")
        .or_else(|| path.strip_prefix("//?/unc/"))
    {
        format!("//{unc}")
    } else {
        path.strip_prefix("//?/").unwrap_or(&path).to_owned()
    }
}

fn drive_path(path: &str) -> bool {
    matches!(path.as_bytes(), [letter, b':', ..] if letter.is_ascii_alphabetic())
}

fn credential(part: &str) -> bool {
    let part = part.trim_end_matches([' ', '.']).to_ascii_lowercase();
    matches!(
        part.as_str(),
        ".ssh"
            | ".aws"
            | ".gnupg"
            | ".env"
            | "id_rsa"
            | "id_ed25519"
            | "credentials.json"
            | ".netrc"
            | "_netrc"
            | ".git-credentials"
            | ".npmrc"
            | ".pypirc"
            | "authorized_keys"
            | "secrets.json"
    ) || part.starts_with(".env.")
}

pub fn scan_path(path: &str, write: bool, work: &Path) -> Option<GuardHit> {
    let path = normalize(path);
    let parts = || path.split('/').filter(|p| !p.is_empty() && *p != ".");
    let mut components = parts();
    let appdata_gnupg = components
        .next()
        .is_some_and(|p| p.eq_ignore_ascii_case("%appdata%"))
        && components
            .next()
            .is_some_and(|p| p.eq_ignore_ascii_case("gnupg"));
    if parts().any(credential) || appdata_gnupg {
        return Some(GuardHit::new(3));
    }
    if !write {
        return None;
    }
    let absolute = drive_path(&path) || path.starts_with('/');
    let system = parts().any(|p| p.eq_ignore_ascii_case("system32"))
        || parts()
            .find(|p| !drive_path(p))
            .is_some_and(|p| p.eq_ignore_ascii_case("windows"))
        || ["/etc", "/usr"]
            .iter()
            .any(|p| path == *p || path.strip_prefix(p).is_some_and(|s| s.starts_with('/')));
    let workspace = normalize(&work.to_string_lossy());
    let inside = if drive_path(&workspace) || workspace.starts_with("//") {
        let workspace = workspace.to_ascii_lowercase();
        let path = path.to_ascii_lowercase();
        path == workspace
            || path
                .strip_prefix(&workspace)
                .is_some_and(|s| s.starts_with('/'))
    } else {
        Path::new(&path).starts_with(&workspace)
    };
    let home = parts().next().is_some_and(|p| {
        matches!(
            p.to_ascii_lowercase().as_str(),
            "~" | "$home"
                | "${home}"
                | "%userprofile%"
                | "$env:userprofile"
                | "%appdata%"
                | "$env:appdata"
        )
    });
    (parts().any(|p| p.trim_end_matches(' ') == "..") || system || home || (absolute && !inside))
        .then(|| GuardHit::new(2))
}

// Preserve quoted path operands and separate shell operators from arguments.
fn shell_words(command: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut quote = None;
    let mut chars = command.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\\' && chars.peek().is_some_and(|c| matches!(c, '\'' | '"')) {
            if let Some(c) = chars.next() {
                word.push(c);
            }
        } else if quote == Some(ch) {
            quote = None;
        } else if quote.is_none() && matches!(ch, '\'' | '"') {
            quote = Some(ch);
        } else if quote.is_none()
            && (ch.is_whitespace() || matches!(ch, ';' | '|' | '&' | '>' | '(' | ')'))
        {
            if !word.is_empty() {
                words.push(std::mem::take(&mut word));
            }
            if !ch.is_whitespace() || ch == '\n' {
                words.push(ch.to_string());
            }
        } else {
            word.push(ch);
        }
    }
    if !word.is_empty() {
        words.push(word);
    }
    words
}

fn executable(word: &str) -> String {
    let name = word
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(word)
        .to_ascii_lowercase();
    name.strip_suffix(".exe").unwrap_or(&name).to_owned()
}

pub fn scan_command(command: &str, work: &Path) -> Option<GuardHit> {
    check_command(command, work, 0)
}

fn check_command(command: &str, work: &Path, depth: u8) -> Option<GuardHit> {
    let words = shell_words(command);
    for segment in words.split(|word| matches!(word.as_str(), ";" | "|" | "&" | "(" | ")" | "\n")) {
        let (redirect, args) = (
            segment.windows(2).filter(|w| w[0] == ">"),
            segment.split(|w| w == ">").next().unwrap_or_default(),
        );
        for pair in redirect {
            if let Some(hit) = scan_path(&pair[1], true, work) {
                return Some(hit);
            }
        }
        let Some(index) = args.iter().position(|w| {
            !matches!(
                w.to_ascii_lowercase().as_str(),
                "sudo" | "env" | "command" | "call" | "exec"
            ) && !w.contains('=')
        }) else {
            continue;
        };
        let (program, args) = (&args[index], &args[index + 1..]);
        let program = executable(program);
        let flags: Vec<_> = args
            .iter()
            .take_while(|a| a.as_str() != "--")
            .map(|a| a.to_ascii_lowercase())
            .collect();
        let has = |flag: &str| flags.iter().any(|a| a == flag);
        let rm_flag = |short: char, long| {
            has(long)
                || flags.iter().any(|arg| {
                    arg.strip_prefix('-').is_some_and(|body| {
                        body.contains(short) && body.bytes().all(|b| b"rfdivpw".contains(&b))
                    })
                })
        };
        if (program == "rm" && rm_flag('r', "--recursive") && rm_flag('f', "--force"))
            || (matches!(
                program.as_str(),
                "remove-item" | "ri" | "rm" | "del" | "rmdir"
            ) && (has("-recurse") || has("-r")))
            || (matches!(program.as_str(), "rd" | "rmdir" | "del") && has("/s"))
        {
            return Some(GuardHit::new(0));
        }
        if program == "git" {
            let mut git = flags.iter();
            while let Some(arg) = git.next() {
                match arg.as_str() {
                    "-c" | "--git-dir" | "--work-tree" | "--namespace" => {
                        git.next();
                    }
                    arg if arg.starts_with('-') => (),
                    "push"
                        if git.any(|a| {
                            matches!(a.as_str(), "--force" | "-f" | "--force-with-lease")
                                || a.starts_with("--force-with-lease=")
                        }) =>
                    {
                        return Some(GuardHit::new(1))
                    }
                    "reset" if git.any(|a| a == "--hard") => return Some(GuardHit::new(1)),
                    _ => break,
                }
            }
        }
        if depth < 4
            && matches!(
                program.as_str(),
                "sh" | "bash" | "zsh" | "cmd" | "powershell" | "pwsh"
            )
        {
            if let Some(i) = flags
                .iter()
                .position(|a| matches!(a.as_str(), "-c" | "-lc" | "/c" | "/k" | "-command"))
            {
                let script = &args[i + 1..];
                let script = if matches!(program.as_str(), "sh" | "bash" | "zsh") {
                    script.first().cloned().unwrap_or_default()
                } else {
                    script.join(" ")
                };
                if let Some(hit) = check_command(&script, work, depth + 1) {
                    return Some(hit);
                }
            }
        }
        for arg in args {
            if let Some(hit) = scan_path(
                arg.split_once('=').map_or(arg, |(_, value)| value),
                false,
                work,
            ) {
                return Some(hit);
            }
        }
        let operands: Vec<_> = args.iter().filter(|a| !a.starts_with('-')).collect();
        let paths: &[&String] = match program.as_str() {
            "cp" | "copy" | "copy-item" | "install" => operands
                .last()
                .map(std::slice::from_ref)
                .unwrap_or_default(),
            "mv" | "move" | "move-item" | "rm" | "remove-item" | "ri" | "rd" | "rmdir" | "del"
            | "touch" | "mkdir" | "mktemp" | "new-item" | "set-content" | "add-content"
            | "clear-content" | "out-file" | "tee" | "tee-object" | "chmod" | "chown"
            | "truncate" => &operands,
            "sed" if has("-i") || flags.iter().any(|f| f.starts_with("-i")) => &operands,
            _ => &[],
        };
        if let Some(hit) = paths.iter().find_map(|p| scan_path(p, true, work)) {
            return Some(hit);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_commands_at_token_boundaries() {
        let work = Path::new(r"D:\work\span");
        for command in [
            "rm -rf build",
            "rm -fr build",
            "rm -r -f build",
            "sudo RM --recursive --force build",
            r#"powershell.exe -Command "Remove-Item 'test folder' -Recurse""#,
            "Remove-Item build -r",
            "RD /S build",
            "cmd.exe /c rmdir /s build",
            "del /s build",
        ] {
            assert_eq!(
                scan_command(command, work).map(|h| h.rule),
                Some("recursive_delete"),
                "{command}"
            );
        }
        for command in [
            "git push --force origin",
            "git push -f",
            "git push --force-with-lease=main",
            "git reset --hard",
            r#"bash -lc "git -C 'test repo' reset --hard""#,
        ] {
            assert_eq!(
                scan_command(command, work).map(|h| h.rule),
                Some("git_destructive"),
                "{command}"
            );
        }
        for command in [
            "echo 'rm -rf'",
            "myrm -rf build",
            "git push --force-if-includes",
            "git reset --harder",
            "rm one-file",
            "git show HEAD:docs/rm-rf.md",
            "cat /usr/share/doc/README",
            "cat .envrc",
            r#"Set-Content 'd:\WORK\span\ok.txt' value"#,
        ] {
            assert!(scan_command(command, work).is_none(), "{command}");
        }
    }

    #[test]
    fn distinguishes_write_paths_from_reads_and_matches_credential_components() {
        let work = Path::new(r"D:\work\span");
        for command in [
            r"touch D:\work\span-other\test.txt",
            r"Set-Content ..\outside.txt value",
            "echo ok >> /tmp/out",
            "cp /tmp/input /etc/result",
            "mkdir Windows",
        ] {
            assert_eq!(
                scan_command(command, work).map(|h| h.rule),
                Some("write_outside_workspace"),
                "{command}"
            );
        }
        for command in [
            "cat ~/.ssh/id_rsa",
            "cat .env.production",
            "cat /tmp/.aws/credentials",
            r#"type "%APPDATA%\gnupg\private-keys-v1.d""#,
        ] {
            assert_eq!(
                scan_command(command, work).map(|h| h.rule),
                Some("credential_access"),
                "{command}"
            );
        }
        assert!(scan_command("cp /tmp/input safe.txt", work).is_none());
        assert!(scan_path("/home/cli/work/file.txt", true, Path::new("/home/cli/work")).is_none());

        let event = AgentEvent::ToolCall {
            shape: ShapeType::File,
            name: "file_change".into(),
            target: Some("safe.txt".into()),
            call_id: None,
            detail: Some(
                json!({"changes": [{"path": "safe.txt"}, {"path": "../outside.txt", "contents": "synthetic-secret"}]}),
            ),
        };
        let hit = scan_tool_call(&event, work);
        assert_eq!(
            hit.as_ref().map(|h| h.rule),
            Some("write_outside_workspace")
        );
        assert!(!format!("{hit:?}").contains("synthetic-secret"));
    }
}
