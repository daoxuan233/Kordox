use super::*;
use crate::test_support::AssertValue;
use arr_kernel_api::exec::ProcessControl;
use arr_types::{execution::ExitInfo, types::Effort};
use async_trait::async_trait;
use std::io::Cursor;

#[tokio::test]
async fn remote_prompt_limit_precedes_utf8_decoding() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("prompt.txt");
    let body = "x".repeat(1024 * 1024);
    tokio::fs::write(&path, &body).await?;
    assert_eq!(read_prompt(&path).await?, body);
    for suffix in ["x", "\u{20ac}"] {
        tokio::fs::write(&path, format!("{body}{suffix}")).await?;
        assert_eq!(
            read_prompt(&path).await.err().map(|e| e.code),
            Some(ErrorCode::PromptTooLarge)
        );
    }
    tokio::fs::write(&path, b"invalid\0prompt").await?;
    assert_eq!(
        read_prompt(&path).await.err().map(|e| e.code),
        Some(wire::protocol_error().code)
    );
    Ok(())
}

struct FailingGit {
    lines: Option<mpsc::Receiver<Result<RawLine, AppError>>>,
    reaped: oneshot::Receiver<Result<(), AppError>>,
}

#[async_trait]
impl ProcessHandle for FailingGit {
    fn lines(&mut self) -> Option<mpsc::Receiver<Result<RawLine, AppError>>> {
        self.lines.take()
    }

    fn cancel_handle(&self) -> Arc<dyn ProcessControl> {
        panic!("cancellation alone cannot confirm Git cleanup")
    }

    async fn wait(&mut self) -> Result<ExitInfo, AppError> {
        Err(git::conflict("Git wait failed"))
    }

    async fn kill_tree(&mut self) -> Result<(), AppError> {
        (&mut self.reaped).await.map_err(|_| unknown())?
    }
}

#[tokio::test]
async fn local_git_errors_wait_for_the_tree_even_after_remote_exit() {
    for failure in ["missing pipe", "read", "wait"] {
        for confirmed in [true, false] {
            let (tx, lines) = mpsc::channel(1);
            if failure == "read" {
                assert!(tx.try_send(Err(git::conflict("Git read failed"))).is_ok());
            }
            drop(tx);
            let (publish, reaped) = oneshot::channel();
            let mut child = FailingGit {
                lines: (failure != "missing pipe").then_some(lines),
                reaped,
            };
            let result = git_output(&mut child);
            tokio::pin!(result);
            tokio::select! { biased;
                _ = &mut result => panic!("Git returned before the tree receipt"),
                _ = std::future::ready(()) => (),
            }
            let receipt = if confirmed { Ok(()) } else { Err(unknown()) };
            assert!(publish.send(receipt).is_ok());
            let harvest = result.await;
            assert_eq!(cleanup_receipt(true, &harvest).is_ok(), confirmed);
            let error = harvest.err().assert_value();
            assert_eq!(tree_unconfirmed(&error), !confirmed);
            assert_eq!(
                error.code,
                if confirmed {
                    ErrorCode::MergeConflict
                } else {
                    ErrorCode::RemoteResultUnknown
                }
            );
        }
    }
}

#[tokio::test]
async fn create_requires_a_matching_decodable_acceptance_or_rejection() {
    for reply in [
        "",
        "{truncated",
        r#"{"jsonrpc":"2.0","id":1,"result":{"spanId":"requested"}}"#,
        r#"{"jsonrpc":"2.0","id":1,"result":{"spanId":"other","state":"running"}}"#,
        r#"{"jsonrpc":"2.0","id":2,"error":{"code":-32602,"message":"wrong request"}}"#,
        r#"{"jsonrpc":"1.0","id":1,"error":{"code":-32602,"message":"wrong version"}}"#,
    ] {
        let mut bytes = reply.as_bytes().to_vec();
        if !bytes.is_empty() {
            bytes.push(b'\n');
        }
        let mut session = Session::new(wire::Wire::new(Cursor::new(bytes), tokio::io::sink()));
        let start = RunStart {
            span_id: "requested".into(),
            driver_id: "codex".into(),
            model: "fixture".into(),
            effort: Effort::Medium,
            prompt: String::new(),
            workspace_ref: None,
            allowed_paths: None,
            write_scope: WriteScope::ReadOnly,
        };
        let error = start_run(&mut session, start, None)
            .await
            .err()
            .assert_value();
        assert_eq!(error.code, ErrorCode::RemoteResultUnknown);
        assert!(tree_unconfirmed(&error), "{reply}");
    }
}
