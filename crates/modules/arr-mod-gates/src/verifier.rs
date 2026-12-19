use arr_kernel_api::{
    exec::{
        resolve_verifier_program, ProcessHandle, ProcessLauncher, SpawnSpec,
        VERIFY_OUTPUT_CHUNK_BYTES,
    },
    verify::{
        VerifierProvider, VerifyCheckOutcome, VerifyCheckStatus, VerifyError, VerifyInvocation,
        VerifyLogSink, VerifyProfileSpec, MAX_VERIFY_CONFIG_BYTES,
    },
    AppError, ErrorCode,
};
use async_trait::async_trait;
use tokio::sync::watch;

pub(crate) struct Verifier;

#[async_trait]
impl VerifierProvider for Verifier {
    fn parse_profile(&self, config_toml: &str) -> Result<VerifyProfileSpec, AppError> {
        if config_toml.len() > MAX_VERIFY_CONFIG_BYTES || config_toml.contains('\0') {
            return Err(AppError::new(
                ErrorCode::ConfigInvalid,
                "Invalid verify.toml size or encoding",
            ));
        }
        let profile: VerifyProfileSpec = toml::from_str(config_toml).map_err(|error| {
            let position = error.span().map(|span| span.start);
            AppError::new(
                ErrorCode::ConfigInvalid,
                format!("Invalid verify.toml v1 near byte {position:?}"),
            )
        })?;
        profile.validate_fields()?;
        Ok(profile)
    }

    async fn run_check(
        &self,
        process: &dyn ProcessLauncher,
        request: VerifyInvocation<'_>,
        log: &mut VerifyLogSink<'_>,
    ) -> Result<VerifyCheckOutcome, AppError> {
        self.run_check_with_cleanup(process, request, log)
            .await
            .map_err(Into::into)
    }

    async fn run_check_with_cleanup(
        &self,
        process: &dyn ProcessLauncher,
        request: VerifyInvocation<'_>,
        log: &mut VerifyLogSink<'_>,
    ) -> Result<VerifyCheckOutcome, VerifyError> {
        if *request.cancel.borrow() {
            return Err(VerifyError::Cancelled);
        }
        let program = resolve_verifier_program(process, &request.check.run, request.worktree)?;
        let mut spec = SpawnSpec::new(program.path, request.worktree.to_owned(), request.env);
        spec.verify_direct = true;
        spec.verifier_argv0 = program.argv0;
        spec.output_chunk_bytes = VERIFY_OUTPUT_CHUNK_BYTES;
        spec.args = request.check.run[1..].iter().map(Into::into).collect();
        spec.timeout = request.timeout;
        let mut child = process.spawn(spec).await?;
        collect(child.as_mut(), request.cancel, log).await
    }
}

async fn collect(
    child: &mut dyn ProcessHandle,
    cancel: &mut watch::Receiver<bool>,
    log: &mut VerifyLogSink<'_>,
) -> Result<VerifyCheckOutcome, VerifyError> {
    let result = tokio::select! {
        biased;
        _ = cancel.wait_for(|requested| *requested) => Err(VerifyError::Cancelled),
        result = async {
            if let Some(mut lines) = child.lines() {
                while let Some(line) = lines.recv().await {
                    log(line?)?;
                }
            }
            child.wait().await
        } => result.map_err(VerifyError::Check),
    };
    let (status, exit_code) = match result {
        Ok(exit) => (
            match exit.code {
                Some(0) => VerifyCheckStatus::Passed,
                Some(_) => VerifyCheckStatus::Failed,
                None => VerifyCheckStatus::Errored,
            },
            exit.code,
        ),
        Err(error) => {
            child.kill_tree().await.map_err(VerifyError::Cleanup)?;
            match error {
                VerifyError::Check(e) if e.code == ErrorCode::ProcessTimeout => {
                    (VerifyCheckStatus::TimedOut, None)
                }
                error => return Err(error),
            }
        }
    };
    Ok(VerifyCheckOutcome { status, exit_code })
}

#[cfg(test)]
mod tests {
    use super::*;
    use arr_kernel_api::exec::ProcessControl;
    use arr_types::runner::contract::{ExitInfo, RawLine};
    use arr_types::types::TranscriptStream::{Stderr, Stdout};
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    use tokio::sync::mpsc;

    #[derive(Default)]
    struct Stop(AtomicBool);

    impl ProcessControl for Stop {
        fn cancel(&self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    struct Child {
        lines: Option<mpsc::Receiver<Result<RawLine, AppError>>>,
        stop: Arc<Stop>,
        wait_error: Option<AppError>,
    }

    #[async_trait]
    impl ProcessHandle for Child {
        fn lines(&mut self) -> Option<mpsc::Receiver<Result<RawLine, AppError>>> {
            self.lines.take()
        }

        fn cancel_handle(&self) -> Arc<dyn ProcessControl> {
            self.stop.clone()
        }

        async fn wait(&mut self) -> Result<ExitInfo, AppError> {
            self.wait_error
                .take()
                .map_or(Ok(ExitInfo { code: Some(0) }), Err)
        }
    }

    #[tokio::test]
    async fn forwards_interleaved_pem_and_multiline_json_with_original_pipe_identity() {
        let records = [
            (Stdout, "-----BEGIN PRIVATE KEY-----\n"),
            (Stderr, "-----BEGIN PRIVATE KEY-----\n"),
            (Stderr, "fixture-stderr-body\n"),
            (Stderr, "-----END PRIVATE KEY-----\n"),
            (Stdout, "fixture-stdout-body\n"),
            (Stderr, "{\"token\":\n"),
            (Stdout, "-----END PRIVATE KEY-----\n"),
            (Stderr, "\"fixture-value\"}\n"),
        ];
        let (tx, rx) = mpsc::channel(records.len());
        for (stream, record) in records {
            tx.try_send(Ok(RawLine {
                stream,
                bytes: record.as_bytes().to_vec(),
                received_at: 0,
            }))
            .unwrap();
        }
        drop(tx);
        let (_tx, mut cancel) = watch::channel(false);
        let mut child = Child {
            lines: Some(rx),
            stop: Arc::default(),
            wait_error: None,
        };
        let mut lines = Vec::new();
        let result = collect(&mut child, &mut cancel, &mut |line| {
            lines.push((line.stream, String::from_utf8(line.bytes).unwrap()));
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(result.status, VerifyCheckStatus::Passed);
        assert_eq!(
            lines
                .iter()
                .map(|(stream, line)| (*stream, line.as_str()))
                .collect::<Vec<_>>(),
            records
        );
    }

    #[tokio::test]
    async fn cancellation_kills_the_tree_even_with_open_output_pipes() {
        let (_open_pipe, lines) = mpsc::channel(1);
        let (_request, mut cancel) = watch::channel(true);
        let mut child = Child {
            lines: Some(lines),
            stop: Arc::default(),
            wait_error: None,
        };
        let error = collect(&mut child, &mut cancel, &mut |_| unreachable!())
            .await
            .unwrap_err();
        assert!(matches!(error, VerifyError::Cancelled));
        assert_eq!(AppError::from(error).code, ErrorCode::CancelledByUser);
        assert!(child.stop.0.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn a_failed_tree_wait_is_never_a_cancellation_acknowledgement() {
        let (_request, mut cancel) = watch::channel(true);
        let mut child = Child {
            lines: None,
            stop: Arc::default(),
            wait_error: Some(AppError::new(
                ErrorCode::ProcessSpawnFailed,
                "fixture tree wait failed",
            )),
        };
        let result = collect(&mut child, &mut cancel, &mut |_| unreachable!()).await;
        assert!(
            matches!(result, Err(VerifyError::Cleanup(e)) if e.code == ErrorCode::ProcessSpawnFailed && e.message == "fixture tree wait failed")
        );
        assert!(child.stop.0.load(Ordering::SeqCst));
    }

    const PROFILE: &str = r#"
version = 1
[defaults]
mode = "advisory"
env_passthrough = ["CARGO_HOME"]
[[check]]
id = "check"
level = "lint"
run = ["cargo", "clippy"]
when_changed = ["src/**"]
[worktree]
hydrate = "reflink"
allow_repo_hooks = false
"#;

    #[test]
    fn v1_rejects_shell_strings_unknown_fields_duplicates_and_bad_policy() {
        let profile = Verifier.parse_profile(PROFILE).unwrap();
        assert_eq!(profile.defaults.self_heal_max, 3);
        for (from, to) in [
            ("version = 1", "version = 2"),
            ("mode = \"advisory\"", "mode = \"optional\""),
            (
                "mode = \"advisory\"",
                "mode = \"advisory\"\ntimeout_secs = 0",
            ),
            ("[\"cargo\", \"clippy\"]", "\"cargo clippy\""),
            (
                "[\"cargo\", \"clippy\"]",
                "[\"pwsh.exe\", \"-File\", \"cmd.ps1\"]",
            ),
            ("[\"cargo\", \"clippy\"]", "[\"./../other\"]"),
            ("[\"src/**\"]", "[\"../src/**\"]"),
            ("[\"CARGO_HOME\"]", "[\"CARGO_HOME\", \"cargo_home\"]"),
            ("hydrate = \"reflink\"", "hydrate = \"copy\""),
            ("allow_repo_hooks = false", "allow_hooks = false"),
        ] {
            assert!(
                Verifier.parse_profile(&PROFILE.replace(from, to)).is_err(),
                "{to}"
            );
        }
        let unlimited = PROFILE.replace(
            "mode = \"advisory\"",
            "mode = \"advisory\"\nself_heal_max = 0",
        );
        assert_eq!(
            Verifier
                .parse_profile(&unlimited)
                .unwrap()
                .defaults
                .self_heal_max,
            0
        );
    }
}
