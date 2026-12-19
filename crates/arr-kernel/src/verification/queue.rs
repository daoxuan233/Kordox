//! Merged-state checks. The profile and the check input are deliberately different revisions.
use std::time::Duration;

use arr_kernel_api::{
    verify::{
        VerifyCheckOutcome, VerifyCheckStatus as Status, VerifyError, VerifyInvocation, VerifyMode,
    },
    AppError, ErrorCode,
};
use arr_types::environment::EnvStrip;
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use super::{execute::verification_env, freeze, WhenChanged, VERIFIER_NEEDS};
use crate::{
    clock::now_utc_ms, orchestrator::merge_queue::checkout::Git, runs::RunService, storage::Storage,
};

pub(crate) struct Check {
    pub profile: String,
    pub id: String,
    pub outcome: VerifyCheckOutcome,
    pub start: i64,
    pub end: i64,
    pub hash: String,
    pub bytes: u64,
}

pub(crate) fn passed(checks: &[Check]) -> bool {
    checks
        .iter()
        .all(|c| matches!(c.outcome.status, Status::Passed | Status::Skipped))
}

pub(crate) async fn verify(
    db: &Storage,
    runs: &RunService,
    git: &Git,
    project: &str,
    base: &str,
    tip: &str,
    mut cancel: watch::Receiver<bool>,
) -> Result<Vec<Check>, AppError> {
    git.checkout(base).await?;
    let Some((snapshot, profile)) = freeze(db, runs, project, git.path().to_owned()).await? else {
        return Ok(Vec::new());
    };
    if profile.checks.is_empty()
        && snapshot.source == crate::storage::repo::verify_profiles::VerifyProfileSource::Detected
    {
        return Ok(Vec::new());
    }
    if snapshot.trusted_at.is_none() {
        return Err(AppError::new(
            ErrorCode::GuardForbidden,
            "Merge verification requires approval of the anchor profile",
        ));
    }
    let provider = runs
        .verifier
        .as_ref()
        .ok_or_else(|| AppError::new(ErrorCode::ExecutionModeForbidden, "Verifier unavailable"))?;
    let (_, needs) = provider.parse(&snapshot.config_toml)?;
    let mut env = verification_env(
        &EnvStrip::default().effective(),
        &profile.defaults.env_passthrough,
    );
    env.set.extend(runs.verification_git_env(false)?);
    let paths = git
        .run(&["diff", "--no-renames", "--name-only", "-z", base, tip, "--"])
        .await?;
    let paths: Vec<_> = std::str::from_utf8(&paths)
        .map_err(|_| AppError::new(ErrorCode::InvalidArgument, "Invalid merge path"))?
        .split_terminator('\0')
        .map(str::to_owned)
        .collect();
    let mut checks = Vec::new();
    for check in &profile.checks {
        let start = now_utc_ms();
        let mut hash = Sha256::new();
        let mut bytes = 0;
        // The target itself must pass the entire suite, not an empty changed-path filter.
        let outcome = if profile.defaults.mode == VerifyMode::Skip
            || (tip != base && !WhenChanged::compile(&check.when_changed)?.matches(&paths)?)
        {
            VerifyCheckOutcome {
                status: Status::Skipped,
                exit_code: None,
            }
        } else {
            let process = runs.verifier_process()?;
            // Never reuse build products or a .git directory touched by a previous check.
            git.checkout(tip).await?;
            let request = VerifyInvocation {
                check,
                worktree: git.path(),
                env: env.clone(),
                timeout: Duration::from_secs(
                    check
                        .timeout_secs
                        .unwrap_or(profile.defaults.timeout_secs)
                        .into(),
                ),
                cancel: &mut cancel,
            };
            let result = VERIFIER_NEEDS
                .scope(
                    needs.clone(),
                    provider.run_check_with_cleanup(process, request, &mut |line| {
                        hash.update(&line.bytes);
                        bytes += line.bytes.len() as u64;
                        Ok(())
                    }),
                )
                .await;
            match result {
                Ok(outcome) => outcome,
                Err(VerifyError::Check(_)) => VerifyCheckOutcome {
                    status: Status::Errored,
                    exit_code: None,
                },
                Err(VerifyError::Cancelled) => {
                    return Err(AppError::new(
                        ErrorCode::InvalidArgument,
                        "Queue verification cancelled",
                    ))
                }
                Err(VerifyError::Cleanup(err)) => return Err(err),
            }
        };
        checks.push(Check {
            profile: snapshot.id.clone(),
            id: check.id.clone(),
            outcome,
            start,
            end: now_utc_ms().max(start),
            hash: hex::encode(hash.finalize()),
            bytes,
        });
    }
    git.fresh().await?;
    Ok(checks)
}
