pub use arr_types::guard::*;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::contract::{AgentEvent, ShapeType};
    use serde_json::json;
    use std::path::Path;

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
