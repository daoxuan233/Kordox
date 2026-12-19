use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

use arr_kernel_api::isolation::{
    CardCheckout, IsolationMode, IsolationProvider, OrphanScan, ProvisionCard, RunMerge,
};
use arr_types::harvest::scope_key as git_scope_key;
use serde_json::json;

use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{
        CardExecState, OrchestrationRunView, RunIsolationReq, SandboxChangeKind, SandboxOutputView,
        StepKind, StepState, StepView, TaskCardView,
    },
    kernel::HookRegistry,
    runner::contract::EnvPlan,
    storage::{
        repo::card_worktrees::{CardWorktree, State},
        Storage,
    },
};

use super::{
    file_error,
    harvest::Stage,
    harvest_gate::{self, digest, GitSnapshot},
    merge::{GitFileMode, GitManifest, GitModes},
    path, violation,
    worktree::{head, project_git, WorktreeManager},
    Attempt, DiffArchiveRef, FilesystemSandboxStore, HarvestOutput, HarvestReport, SandboxSeed,
    SeedEntry, VerificationSource,
};

const FAILED_RETENTION_MS: i64 = 24 * 60 * 60 * 1000;

pub(crate) fn is_git(root: &Path) -> Result<bool, AppError> {
    Ok(path::existing(&path::root(root)?, ".git")?.is_some())
}

fn integration_error(mut error: AppError, row: &CardWorktree) -> AppError {
    error.detail = Some(json!({"taskCardId": row.task_card_id, "attempt": row.attempt}));
    error
}

fn passed_attempt(run: &OrchestrationRunView, card: &TaskCardView) -> Option<u32> {
    if !matches!(
        card.exec_state,
        CardExecState::Passed | CardExecState::Accepted
    ) {
        return None;
    }
    run.steps
        .iter()
        .filter(|step| {
            step.task_card_id.as_ref() == Some(&card.id) && step.kind == StepKind::Execution
        })
        .map(|step| step.attempt)
        .max()
}

#[derive(Clone)]
pub struct CardIsolation {
    pub provider: Arc<dyn IsolationProvider>,
    pub hooks: Arc<HookRegistry>,
}

pub struct CardAttempt {
    pub context: Option<(
        Arc<dyn arr_kernel_api::context::ContextBundleProvider>,
        arr_kernel_api::context::MaterializeReceipt,
    )>,
    pub checkout: CardCheckout,
    row: CardWorktree,
    seed: SandboxSeed,
    step_id: String,
    pub notice: Option<String>,
    pub env: BTreeMap<String, String>,
    snapshot: GitSnapshot,
    project_id: String,
}

impl CardAttempt {
    async fn release_context(&mut self, tree: Result<(), AppError>) -> Result<(), AppError> {
        tree?;
        if let Some((provider, receipt)) = self.context.take() {
            let work = self.checkout.path.clone();
            tokio::task::spawn_blocking(move || provider.release(&work, &receipt))
                .await
                .map_err(|_| violation("Context release interrupted"))??;
        }
        Ok(())
    }
    pub fn apply_env(&self, env: &mut EnvPlan) {
        let overridden = |key: &str| {
            let key = key.to_ascii_uppercase();
            key.starts_with("GIT_")
        };
        env.remove.extend(
            std::env::vars_os()
                .filter_map(|(key, _)| key.into_string().ok())
                .filter(|key| overridden(key)),
        );
        env.set.retain(|key, _| !overridden(key));
        env.set.extend(self.env.clone());
    }
}

impl FilesystemSandboxStore {
    pub(crate) async fn verification_worktree(
        &self,
        db: &Storage,
        isolation: &CardIsolation,
        run: &OrchestrationRunView,
        card: &TaskCardView,
    ) -> Result<VerificationSource, AppError> {
        let row = db
            .card_worktrees(&run.id)
            .await?
            .into_iter()
            .find(|row| {
                row.task_card_id == card.id
                    && row.attempt == card.attempts
                    && row.state == State::Harvested
                    && !row.is_seed()
                    && row.integrity["mode"] != "direct"
            })
            .ok_or_else(|| {
                violation("Verification requires a harvested, managed Git card worktree")
            })?;
        let data = path::root(&self.data_dir)?;
        let disk = path::root(Path::new(&row.path))?;
        let id = Attempt::new(&run.id, &card.card_key, card.attempts)?;
        let name = format!("{}-a{}", id.card_key, id.number);
        let mut belongs = false;
        for short in [&id.run_id[..8], &id.run_id[id.run_id.len() - 8..]] {
            let relative = format!("wt/{short}/{name}");
            if disk == data.join(&relative) && path::existing(&data, &relative)?.is_some() {
                let owner = format!("wt/{short}/.owner");
                belongs = path::existing(&data, &owner)?.is_some_and(|(p, meta)| {
                    meta.is_file() && fs::read_to_string(p).is_ok_and(|owner| owner == run.id)
                });
                break;
            }
        }
        if !belongs {
            return Err(violation(
                "Verification worktree does not belong to the card",
            ));
        }
        let git = project_git(&self.exec, &disk).await?;
        if head(&git).await? != row.base_sha {
            return Err(violation(
                "Verification worktree baseline changed after harvest",
            ));
        }
        harvest_gate::enforce(db, &row, harvest_gate::check_disk(&disk)?).await?;
        let sha = row
            .harvest_sha
            .filter(|sha| super::git::git_sha_ok(sha))
            .ok_or_else(|| violation("Verification requires a valid harvested commit"))?;
        let project = db
            .get_project(&run.project_id)
            .await?
            .ok_or_else(|| violation("Verification project is missing"))?;
        let project = path::root(Path::new(&project.project.root_path))?;
        VerificationSource::new(
            &data,
            &run.project_id,
            project,
            sha,
            isolation.provider.clone(),
            self.exec.clone(),
        )
        .await
    }

    pub(crate) fn verification_git_env(
        &self,
        allow_hooks: bool,
    ) -> Result<BTreeMap<String, String>, AppError> {
        execution_env(&path::root(&self.data_dir)?, allow_hooks)
    }

    pub(crate) async fn has_unintegrated_cards(
        db: &Storage,
        run: &OrchestrationRunView,
    ) -> Result<bool, AppError> {
        Ok(db.card_worktrees(&run.id).await?.iter().any(|row| {
            !row.is_seed()
                && (row.state == State::Harvested
                    || (row.integration_blocked()
                        && run.task_cards.iter().any(|card| {
                            card.id == row.task_card_id
                                && passed_attempt(run, card) == Some(row.attempt)
                        })))
        }))
    }

    pub async fn open_card(
        &self,
        db: &Storage,
        isolation: &CardIsolation,
        run: &OrchestrationRunView,
        seed: SandboxSeed,
        identity: (String, String),
    ) -> Result<CardAttempt, AppError> {
        let step = identity.1.clone();
        let root = seed.project_root.clone();
        let result = self.prepare_card(db, isolation, run, seed, identity).await;
        if result.is_err() {
            let _guard = db.lock_project(&run.project_id).await?;
            let markers = crate::orchestrator::budget::markers(db, &run.id).await?;
            let marker = &markers[&step];
            if let Some(row) = db.card_worktrees(&run.id).await?.into_iter().find(|w| {
                w.state == State::Executing
                    && w.integrity["budgetWithdrawn"] == true
                    && w.integrity["treeUnconfirmed"] == false
                    && marker["card"]["id"] == w.id
                    && marker["card"]["path"] == w.path
            }) {
                let row = db.transition_card_worktree(row, State::Failed).await?;
                let row = db.transition_card_worktree(row, State::Discarded).await?;
                let run_id = run.id.clone();
                let tree = row.id.clone();
                db.write(move |c| {
                    c.execute(
                        "UPDATE orchestration_runs SET pins_json=json_patch(pins_json,
                        json_object('awaiting_budget',json_object(?2,NULL))) WHERE id=?1
                        AND EXISTS(SELECT 1 FROM json_each(pins_json,'$.awaiting_budget') m
                            WHERE m.key=?2 AND json_extract(m.value,'$.card.id')=?3)",
                        rusqlite::params![run_id, step, tree],
                    )
                    .map_err(crate::storage::repo::approval_audit::db_error)?;
                    Ok(())
                })
                .await?;
                if let Err(error) = self.remove_card(db, isolation, &root, row).await {
                    tracing::warn!(code=?error.code, "Withdrawn checkout cleanup deferred");
                }
            }
        }
        result
    }

    async fn prepare_card(
        &self,
        db: &Storage,
        isolation: &CardIsolation,
        run: &OrchestrationRunView,
        seed: SandboxSeed,
        identity: (String, String),
    ) -> Result<CardAttempt, AppError> {
        let mut policy = run.isolation.clone().unwrap_or_default();
        if let Some(fields) = policy.as_object_mut() {
            fields.remove("repoKind");
        }
        let config: RunIsolationReq = serde_json::from_value(policy)
            .map_err(|_| violation("Invalid persisted isolation policy"))?;
        let direct = config.mode == IsolationMode::Direct;
        let project = path::root(&seed.project_root)?;
        let data = path::root(&self.data_dir)?;
        if path::within(&project, &data) || path::within(&data, &project) {
            return Err(violation("Card workspace overlaps the project"));
        }
        let id = Attempt::new(&seed.run_id, &seed.card_key, seed.attempt)?;
        let (task_card_id, step_id) = identity;
        let markers = crate::orchestrator::budget::markers(db, &run.id).await?;
        let marker = &markers[&step_id];
        let saved = &marker["card"];
        let tree_id = if let Some(id) = saved["id"].as_str() {
            id.to_owned()
        } else if id.number == 1 && run.workflow_id.is_some() {
            let step = step_id.clone();
            db.read(move |c| c.query_row(
                "SELECT (SELECT t.value FROM json_each(r.pins_json,'$.raceWorktrees') t
                 WHERE t.key=json_extract(s.output_json,'$.workflowNodeId'))
                 FROM orchestration_steps s JOIN orchestration_runs r ON r.id=s.run_id WHERE s.id=?1",
                [step], |r| r.get::<_,Option<String>>(0))
                .map_err(crate::storage::repo::approval_audit::db_error)).await?
                .unwrap_or_else(crate::ids::new_id)
        } else {
            crate::ids::new_id()
        };
        let _guard = db.lock_project(&run.project_id).await?;
        let base_sha = if direct {
            head(&project_git(&self.exec, &project).await?).await?
        } else if let Some(ref requested) = seed.base_head {
            if !super::git::git_sha_ok(requested) {
                return Err(violation("Invalid card baseline SHA"));
            }
            let git = project_git(&self.exec, &project).await?;
            let resolved = git
                .command(&["rev-parse", "--verify", &format!("{requested}^{{commit}}")])
                .await?;
            let sha = String::from_utf8_lossy(&resolved);
            if !sha.trim().eq_ignore_ascii_case(requested) {
                return Err(violation("Card baseline is not a commit"));
            }
            sha.trim().to_owned()
        } else {
            WorktreeManager::new(&data)
                .with_exec(self.exec.clone())
                .with_baselines(self.shared_baselines.clone())
                .run_checkout(db, &project, &id.run_id, false)
                .await?
                .1
        };
        if !direct && cfg!(any(windows, target_os = "macos")) {
            let git = project_git(&self.exec, &project).await?;
            let paths = git
                .command_full(&["ls-tree", "-r", "--name-only", "-z", &base_sha])
                .await?;
            check_checkout_case(&paths)?;
        }
        let parent = card_run_dir(db, &data, &id.run_id).await?;
        let name = format!("{}-a{}", id.card_key, id.number);
        let checkout_path = if direct {
            project.clone()
        } else {
            if path::existing(&parent, &name)?.is_some() != saved.is_object() {
                return Err(violation("Card worktree path is already occupied"));
            }
            parent.join(name)
        };
        let mut checkout = CardCheckout {
            project,
            path: checkout_path,
            base_sha: base_sha.clone(),
            harvest_ref: format!(
                "refs/kordox/cards/{}/{}/a{}",
                id.run_id, id.card_key, id.number
            ),
            shadow_index: direct.then(|| parent.join(format!("index-{tree_id}"))),
        };
        let env = execution_env(&data, config.allow_repo_hooks == Some(true))?;
        let mut row = CardWorktree {
            id: tree_id,
            run_id: id.run_id,
            task_card_id,
            attempt: id.number,
            path: path_text(&checkout.path)?.to_owned(),
            base_sha,
            harvest_sha: None,
            harvest_ref: None,
            state: State::Provisioning,
            integrity: json!({"mode": config.mode}),
            updated_at: now_utc_ms(),
            discarded_at: None,
        };
        let process = self.exec.process()?.as_ref();
        if saved.is_object() {
            let mut existing = db
                .card_worktrees(&run.id)
                .await?
                .into_iter()
                .find(|old| {
                    old.id == row.id
                        && old.task_card_id == row.task_card_id
                        && old.attempt == row.attempt
                        && old.state == State::Executing
                        && old.path == row.path
                        && old.base_sha == row.base_sha
                })
                .ok_or_else(|| violation("Withdrawn checkout changed"))?;
            let integrity: serde_json::Value =
                serde_json::from_str(saved["integrity"].as_str().unwrap_or(""))
                    .map_err(|_| violation("Invalid checkout baseline"))?;
            if marker["awaiting_budget"] != true
                || marker["step_id"] != step_id
                || saved["attempt"] != existing.attempt
                || saved["base"] != existing.base_sha
                || saved["path"] != existing.path
                || integrity != existing.integrity
                || integrity["treeUnconfirmed"] != false
                || integrity["budgetWithdrawn"] != true
                || existing.integrity["mode"] != row.integrity["mode"]
            {
                return Err(violation("Withdrawn card identity changed"));
            }
            let git = project_git(&self.exec, &checkout.path).await?;
            let snapshot =
                GitSnapshot::capture(&self.shared_baselines, &git, &checkout.path).await?;
            if snapshot.summary() != integrity["git"]
                || (!direct && head(&git).await? != checkout.base_sha)
            {
                return Err(violation("Withdrawn card baseline drift"));
            }
            let notice = integrity["notice"].as_str().map(str::to_owned);
            // admit_span arms the durable copy atomically with dispatched_at.
            existing.integrity["treeUnconfirmed"] = json!(true);
            if let Some(fields) = existing.integrity.as_object_mut() {
                fields.remove("budgetWithdrawn");
            }
            return Ok(CardAttempt {
                context: None,
                checkout,
                row: existing,
                seed,
                step_id,
                notice,
                env,
                snapshot,
                project_id: run.project_id.clone(),
            });
        }
        db.insert_card_worktree(row.clone()).await?;
        let provisioned = async {
            let provisioned = isolation
                .provider
                .provision_card_worktree(
                    process,
                    &ProvisionCard {
                        checkout: checkout.clone(),
                        hydrate: config.hydrate.unwrap_or_default(),
                    },
                )
                .await?;
            checkout.base_sha = provisioned.base_sha;
            row.base_sha.clone_from(&checkout.base_sha);
            if direct {
                row.integrity["shadowSnapshot"] = json!(checkout.shadow_ref());
            }
            row.integrity["notice"] = json!(provisioned.notice);
            let git = project_git(&self.exec, &checkout.path).await?;
            let step = run.steps.iter().find(|step| step.id == step_id);
            if let Some(step) = step.filter(|step| step.round == 0 && step.attempt > 1) {
                let step_id = step_id.clone();
                let intent = db
                    .read(move |c| {
                        c.query_row(
                            "SELECT json_extract(output_json,'$.seatSwitch') FROM orchestration_steps WHERE id=?1",
                            [step_id],
                            |r| r.get::<_, Option<String>>(0),
                        )
                        .map_err(crate::storage::repo::approval_audit::db_error)
                    })
                    .await?;
                if let Some(intent) = intent {
                    let intent: serde_json::Value = serde_json::from_str(&intent)
                        .map_err(|_| violation("Invalid card switch intent"))?;
                    let source = run.steps.iter().find(|source| {
                        source.task_card_id == step.task_card_id
                            && source.attempt.checked_add(1) == Some(step.attempt)
                            && source.span_id.as_deref() == intent["fromSpan"].as_str()
                    });
                    let source = source.ok_or_else(|| violation("Missing card switch source"))?;
                    let previous = Self::quota_checkpoint(db, run, source)
                        .await?
                        .ok_or_else(|| violation("Card switch checkpoint is unavailable"))?;
                    Self::restore_quota_checkpoint(&git, &mut row, &previous, &intent).await?;
                }
            }
            if !direct
                && run.verify_profile_id.is_some()
                && step.is_some_and(|step| step.round > 0)
            {
                let previous = db
                    .card_worktrees(&run.id)
                    .await?
                    .into_iter()
                    .filter(|old| {
                        old.task_card_id == row.task_card_id
                            && old.attempt < row.attempt
                            && old.state == State::Harvested
                            && !old.is_seed()
                            && run.steps.iter().any(|parent| {
                                parent.task_card_id.as_ref() == Some(&old.task_card_id)
                                    && parent.attempt == old.attempt
                                    && parent.kind == StepKind::Execution
                                    && parent.state == StepState::Done
                            })
                    })
                    .max_by_key(|old| old.attempt);
                if let Some(previous) = previous {
                    if db
                        .harvest_findings(&previous.id)
                        .await?
                        .iter()
                        .any(|f| f.class == "integrity" || f.resolution != "accepted")
                    {
                        return Err(violation("Self-heal cannot reuse an unapproved harvest"));
                    }
                    let sha = previous
                        .harvest_sha
                        .as_deref()
                        .filter(|sha| super::git::git_sha_ok(sha))
                        .ok_or_else(|| violation("Self-heal harvest identity is invalid"))?;
                    let card = run
                        .task_cards
                        .iter()
                        .find(|c| c.id == row.task_card_id)
                        .ok_or_else(|| violation("Self-heal card is missing"))?;
                    let source = format!("--source={sha}");
                    let mut args = vec![
                        "--literal-pathspecs",
                        "restore",
                        &source,
                        "--worktree",
                        "--",
                    ];
                    for output in card
                        .outputs
                        .iter()
                        .filter(|o| o.attempt == previous.attempt)
                    {
                        args.push(path::project_file(&output.rel_path)?);
                    }
                    if args.len() > 5 {
                        git.command(&args).await?;
                    }
                }
            }
            let snapshot =
                GitSnapshot::capture(&self.shared_baselines, &git, &checkout.path).await?;
            row.integrity["git"] = snapshot.summary();
            row = db
                .transition_card_worktree(row.clone(), State::Ready)
                .await?;
            // Publish the retention fence before returning a dispatchable
            // checkout. A controller crash cannot turn an unknown tree into
            // an ordinary expired failure eligible for deletion.
            row.integrity["treeUnconfirmed"] = json!(true);
            row = db
                .transition_card_worktree(row.clone(), State::Executing)
                .await?;
            Ok((provisioned.notice, snapshot))
        }
        .await;
        match provisioned {
            Ok((notice, snapshot)) => Ok(CardAttempt {
                context: None,
                checkout,
                row,
                seed,
                step_id,
                notice,
                env,
                snapshot,
                project_id: run.project_id.clone(),
            }),
            Err(error) => {
                mark_failed(db, row).await;
                Err(error)
            }
        }
    }

    pub(crate) async fn quota_checkpoint(
        db: &Storage,
        run: &OrchestrationRunView,
        source: &StepView,
    ) -> Result<Option<CardWorktree>, AppError> {
        let (Some(card), Some(span)) = (
            run.task_cards
                .iter()
                .find(|c| Some(&c.id) == source.task_card_id.as_ref()),
            source.span_id.as_deref(),
        ) else {
            return Ok(None);
        };
        if source.kind != StepKind::Execution
            || source.state != StepState::Failed
            || !crate::orchestrator::events::capacity::is_quota_failure(db, span).await?
        {
            return Ok(None);
        }
        let reference = format!(
            "refs/kordox/cards/{}/{}/a{}",
            run.id, card.card_key, source.attempt
        );
        let previous = db.card_worktrees(&run.id).await?.into_iter().find(|row| {
            row.task_card_id == card.id
                && row.attempt == source.attempt
                && row.state == State::Harvested
                && !row.is_seed()
                && row.discarded_at.is_none()
                && row.integrity["treeUnconfirmed"] == false
                && row.harvest_ref.as_ref() == Some(&reference)
                && row
                    .harvest_sha
                    .as_deref()
                    .is_some_and(super::git::git_sha_ok)
        });
        if let Some(row) = &previous {
            // Direct mode's next diff starts at a new shadow snapshot. Unlike
            // a worktree retry, it won't re-review the inherited changes.
            let requires_acceptance = row.integrity["mode"] == "direct"
                || (run.verify_profile_id.is_some() && source.round > 0);
            if db.harvest_findings(&row.id).await?.iter().any(|f| {
                f.class == "integrity" || (requires_acceptance && f.resolution != "accepted")
            }) {
                return Ok(None);
            }
        }
        Ok(previous)
    }

    async fn restore_quota_checkpoint(
        git: &super::git::WorktreeGit,
        row: &mut CardWorktree,
        previous: &CardWorktree,
        intent: &serde_json::Value,
    ) -> Result<(), AppError> {
        let sha = previous
            .harvest_sha
            .as_deref()
            .ok_or_else(|| violation("Missing harvest SHA"))?;
        let reference = previous
            .harvest_ref
            .as_deref()
            .ok_or_else(|| violation("Missing harvest ref"))?;
        if intent["harvestSha"] != sha
            || intent["harvestRef"] != reference
            || row.integrity["mode"] != previous.integrity["mode"]
            || git
                .command(&["rev-parse", "--verify", reference])
                .await?
                .trim_ascii()
                != sha.as_bytes()
        {
            return Err(violation("Card switch checkpoint changed"));
        }
        if row.integrity["mode"] == "direct" {
            // The new shadow snapshot already includes the retained writes.
            // Never reset the user's checkout or index to repair drift.
            let tree = |rev: &str| format!("{rev}^{{tree}}");
            if previous.path != row.path
                || git.command(&["rev-parse", "--verify", &tree(sha)]).await?
                    != git
                        .command(&["rev-parse", "--verify", &tree(&row.base_sha)])
                        .await?
            {
                return Err(violation("Direct checkout changed after the quota harvest"));
            }
        } else {
            if row.base_sha != previous.base_sha {
                return Err(violation("Run base changed after the quota harvest"));
            }
            // Seed the files, not HEAD: the next harvest must include the full
            // card delta for scope checks, review and cherry-pick integration.
            git.command(&[
                "restore",
                &format!("--source={sha}"),
                "--worktree",
                "--",
                ".",
            ])
            .await?;
        }
        row.integrity["continuedFrom"] = serde_json::json!({"sha": sha, "ref": reference});
        Ok(())
    }

    pub(crate) async fn fail_card(
        &self,
        db: &Storage,
        mut card: CardAttempt,
        tree: Result<(), AppError>,
    ) -> Result<(), AppError> {
        if let Err(error) = tree {
            mark_failed(db, card.row).await;
            return Err(error);
        }
        card.row.integrity["treeUnconfirmed"] = json!(false);
        let result = async {
            let _guard = db.lock_project(&card.project_id).await?;
            self.verify_card_metadata(db, &card).await?;
            card.release_context(tree).await
        }
        .await;
        mark_failed(db, card.row).await;
        result
    }

    async fn verify_card_metadata(&self, db: &Storage, card: &CardAttempt) -> Result<(), AppError> {
        let findings = card
            .snapshot
            .verify(&self.exec, &card.checkout.project)
            .await;
        harvest_gate::enforce(db, &card.row, findings).await
    }

    pub async fn harvest_card(
        &self,
        db: &Storage,
        isolation: &CardIsolation,
        mut card: CardAttempt,
        tree: Result<(), AppError>,
    ) -> Result<HarvestReport, AppError> {
        if let Err(error) = &tree {
            let error = error.clone();
            self.fail_card(db, card, tree).await?;
            return Err(error);
        }
        card.row.integrity["treeUnconfirmed"] = json!(false);
        let result = async {
            let _guard = db.lock_project(&card.project_id).await?;
            card.row = db
                .transition_card_worktree(card.row.clone(), State::Harvesting)
                .await?;
            self.verify_card_metadata(db, &card).await?;
            card.release_context(tree).await?;
            let checkout = &card.checkout;
            let root = checkout.path.clone();
            let findings = tokio::task::spawn_blocking(move || harvest_gate::check_disk(&root))
                .await
                .map_err(|_| violation("Harvest path inspection did not finish"))??;
            harvest_gate::enforce(db, &card.row, findings).await?;
            let harvested = isolation
                .provider
                .harvest_card_worktree(self.exec.process()?.as_ref(), checkout)
                .await;
            self.verify_card_metadata(db, &card).await?;
            let mut harvested = harvested?;
            card.row.harvest_ref = Some(checkout.harvest_ref.clone());
            card.row.harvest_sha = Some(harvested.sha.clone());
            let git = project_git(&self.exec, &checkout.path).await?;
            let (name_status, findings) = harvest_gate::scan_commit(
                db,
                &isolation.hooks,
                &card.row,
                &git,
                &harvested.sha,
                &card.seed.write_scope,
            )
            .await?;
            harvested.name_status = name_status;
            self.verify_card_metadata(db, &card).await?;
            db.record_harvest_findings(card.row.id.clone(), findings)
                .await?;
            let report = self.archive_git_card(&card, harvested).await;
            self.verify_card_metadata(db, &card).await?;
            let report = report?;
            db.record_outputs(&report).await?;
            let mut published = card.row.clone();
            published.integrity["diffArchive"] = json!(report.diff_archive);
            card.row = db
                .transition_card_worktree(published, State::Harvested)
                .await?;
            Ok(report)
        }
        .await;
        if result.is_err() {
            mark_failed(db, card.row).await;
        }
        result
    }

    async fn archive_git_card(
        &self,
        card: &CardAttempt,
        harvest: arr_kernel_api::isolation::CardHarvest,
    ) -> Result<HarvestReport, AppError> {
        let git = project_git(&self.exec, &card.checkout.path).await?;
        let archives = self
            .archives(true)?
            .ok_or_else(|| violation("Sandbox archive is unavailable"))?;
        let id = Attempt::new(&card.seed.run_id, &card.seed.card_key, card.seed.attempt)?;
        let card_dir = path::ensure_dirs(&archives, &format!("{}/{}", id.run_id, id.card_key))?;
        let destination = card_dir.join(format!("a{}", id.number));
        let stage = Stage::new(&card_dir, &destination)?;
        let scope = card
            .seed
            .write_scope
            .iter()
            .map(|rel| git_scope_key(rel))
            .collect::<BTreeSet<_>>();
        let mut seen = BTreeSet::new();
        let mut manifest = Vec::new();
        let mut git_modes = BTreeMap::new();
        let mut outputs = Vec::new();
        for (status, rel) in harvest_gate::changed_paths(&harvest.name_status)? {
            path::project_file(rel)?;
            let key = git_scope_key(rel);
            if !seen.insert(key.clone()) {
                return Err(violation("Git diff contains ambiguous file names"));
            }
            let kind = match status {
                b"A" => SandboxChangeKind::Added,
                b"M" | b"T" => SandboxChangeKind::Modified,
                b"D" => SandboxChangeKind::Deleted,
                _ => {
                    return Err(violation(
                        "Git diff includes an unsupported file type change",
                    ))
                }
            };
            let mut modes = GitModes::default();
            if kind != SandboxChangeKind::Added {
                modes.before = Some(tree_mode(&git, &card.row.base_sha, rel).await?);
                let before = archive_blob(&git, &card.row.base_sha, rel, modes.before).await?;
                manifest.push(SeedEntry {
                    rel_path: rel.into(),
                    sha256: digest(&before),
                    bytes: before.len() as u64,
                });
            }
            let (sha256, bytes, stored_rel) = if kind != SandboxChangeKind::Deleted {
                let mode = tree_mode(&git, &harvest.sha, rel).await?;
                let file = archive_blob(&git, &harvest.sha, rel, Some(mode)).await?;
                let stored = format!("files/{rel}");
                path::write_new(&stage.0, &stored, &file)?;
                let disk = stage.0.join(&stored);
                fs::set_permissions(
                    &disk,
                    mode.permissions(fs::metadata(&disk).map_err(file_error)?.permissions()),
                )
                .map_err(file_error)?;
                modes.after = Some(mode);
                (
                    Some(digest(&file)),
                    Some(file.len() as u64),
                    Some(format!("{}/{stored}", id.relative(id.number))),
                )
            } else {
                (None, None, None)
            };
            git_modes.insert(rel.into(), modes);
            outputs.push(HarvestOutput {
                view: SandboxOutputView {
                    rel_path: rel.into(),
                    change_kind: kind,
                    in_scope: scope.contains(&key),
                    sha256,
                    bytes,
                    attempt: id.number,
                },
                stored_rel,
            });
        }
        let manifest = serde_json::to_vec(&GitManifest {
            seed: manifest,
            git_modes,
        })
        .map_err(|_| violation("Could not encode Git harvest manifest"))?;
        path::write_new(&stage.0, "seed_manifest.json", &manifest)?;
        path::write_new(&stage.0, "diff.patch", &harvest.diff)?;
        fs::rename(&stage.0, &destination).map_err(file_error)?;
        Ok(HarvestReport {
            outputs,
            diff: String::from_utf8_lossy(&harvest.diff).into_owned(),
            diff_archive: Some(DiffArchiveRef {
                rel_path: format!("{}/diff.patch", id.relative(id.number)),
                sha256: digest(&harvest.diff),
                bytes: harvest.diff.len() as u64,
            }),
            run_id: id.run_id,
            card_key: id.card_key,
            task_card_id: card.row.task_card_id.clone(),
            step_id: card.step_id.clone(),
            attempt: id.number,
            seed_manifest_sha256: digest(&manifest),
        })
    }

    /// Seed harvests (including recalled remote outputs) have snapshots, not a
    /// Git patch. Only review files recorded for this attempt, never the preview.
    pub async fn seed_context_diff(
        &self,
        db: &Storage,
        run: &str,
        card: &str,
        attempt: u32,
    ) -> Result<String, AppError> {
        let id = Attempt::new(run, card, attempt)?;
        let outputs = db.seed_review_outputs(run, card, attempt).await?;
        let store = self.clone();
        tokio::task::spawn_blocking(move || {
            let archives = store
                .archives(false)?
                .ok_or_else(|| violation("Missing archive"))?;
            let (archive, _) = path::existing(&archives, &id.relative(attempt))?
                .filter(|(_, meta)| meta.is_dir())
                .ok_or_else(|| violation("Sandbox harvest is missing"))?;
            for name in ["before", "files"] {
                path::existing(&archive, name)?
                    .filter(|(_, meta)| meta.is_dir())
                    .ok_or_else(|| violation("Sandbox patch snapshot is missing"))?;
            }
            let mut manifest_budget = 1024 * 1024;
            let manifest = read_seed_file(&archive, "seed_manifest.json", &mut manifest_budget)?;
            let hash = digest(&manifest);
            let entries: Vec<SeedEntry> = serde_json::from_slice(&manifest)
                .map_err(|_| violation("Invalid sandbox seed manifest"))?;
            let mut baseline: BTreeMap<_, _> = entries
                .into_iter()
                .map(|entry| (path::scope_key(&entry.rel_path), entry))
                .collect();
            let mut remaining = arr_cnp::node::MAX_BUNDLE_BYTES;
            let mut patch = String::new();
            for (output, seed_hash) in outputs {
                let rel = path::relative(&output.rel_path)?;
                if seed_hash.as_deref() != Some(&hash) {
                    return Err(violation("Sandbox seed manifest differs from harvest"));
                }
                let before = if output.change_kind == SandboxChangeKind::Added {
                    None
                } else {
                    let entry = baseline
                        .remove(&path::scope_key(rel))
                        .ok_or_else(|| violation("Missing sandbox seed entry"))?;
                    let bytes = read_seed_file(&archive, &format!("before/{rel}"), &mut remaining)?;
                    if entry.bytes != bytes.len() as u64 || entry.sha256 != digest(&bytes) {
                        return Err(violation("Sandbox baseline differs from harvest"));
                    }
                    Some(bytes)
                };
                let after = if output.change_kind == SandboxChangeKind::Deleted {
                    None
                } else {
                    let bytes = read_seed_file(&archive, &format!("files/{rel}"), &mut remaining)?;
                    if output.bytes != Some(bytes.len() as u64)
                        || output.sha256.as_deref() != Some(&digest(&bytes))
                    {
                        return Err(violation("Sandbox output differs from harvest"));
                    }
                    Some(bytes)
                };
                append_seed_diff(&mut patch, rel, before.as_deref(), after.as_deref());
                if patch.len() as u64 > arr_cnp::node::MAX_BUNDLE_BYTES {
                    return Err(violation("Sandbox patch exceeds the review transfer limit"));
                }
            }
            Ok(patch)
        })
        .await
        .map_err(|_| violation("Sandbox snapshot review interrupted"))?
    }

    /// Bind the step reference to both the expected archive location and the
    /// independently published harvest receipt. Never join an unchecked DB path.
    pub(crate) async fn review_archive(
        &self,
        db: &Storage,
        run: &str,
        card: &str,
        attempt: u32,
    ) -> Result<DiffArchiveRef, AppError> {
        let id = Attempt::new(run, card, attempt)?;
        let archive = db.execution_archive(run, card, attempt).await?;
        let (bytes, sha256) = db
            .card_diff_archive(run.into(), card.into(), attempt)
            .await?;
        if archive.rel_path != format!("{}/diff.patch", id.relative(attempt))
            || archive.bytes != bytes
            || archive.sha256 != sha256
        {
            return Err(violation("Diff reference differs from the harvest receipt"));
        }
        Ok(archive)
    }

    /// Without the context provider there is no managed checkout copy. Recheck
    /// the immutable commit range before exposing a read-only FileRef instead.
    pub async fn verified_patch(
        &self,
        db: &Storage,
        run: &str,
        card: &str,
        attempt: u32,
    ) -> Result<(PathBuf, Vec<u8>), AppError> {
        let archive = self.review_archive(db, run, card, attempt).await?;
        let reference = format!("refs/kordox/cards/{run}/{card}/a{attempt}");
        let row = db
            .card_worktrees(run)
            .await?
            .into_iter()
            .find(|row| row.harvest_ref.as_ref() == Some(&reference) && row.attempt == attempt)
            .ok_or_else(|| violation("Missing card harvest commit"))?;
        let head = row
            .harvest_sha
            .as_deref()
            .filter(|sha| super::git::git_sha_ok(sha) && super::git::git_sha_ok(&row.base_sha))
            .ok_or_else(|| violation("Invalid card harvest range"))?;
        let root = path::root(Path::new(&row.path))?;
        let git = project_git(&self.exec, &root).await?;
        let expected = git
            .command_full(&[
                "diff",
                "--binary",
                "--no-color",
                "--no-renames",
                "--no-ext-diff",
                "--no-textconv",
                &format!("{}..{head}", row.base_sha),
                "--",
            ])
            .await?;
        let archives = self
            .archives(false)?
            .ok_or_else(|| violation("Missing archive"))?;
        let (patch, _) = path::existing(&archives, &archive.rel_path)?
            .filter(|(p, m)| m.is_file() && m.len() == archive.bytes && !path::within(p, &root))
            .ok_or_else(|| violation("Missing or invalid archived patch"))?;
        use tokio::io::AsyncReadExt;
        let file = tokio::fs::File::open(&patch).await.map_err(file_error)?;
        let mut bytes = Vec::with_capacity(expected.len());
        file.take(expected.len() as u64 + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(file_error)?;
        if bytes != expected
            || bytes.len() as u64 != archive.bytes
            || digest(&bytes) != archive.sha256
        {
            return Err(violation("Archived patch differs from the harvest commit"));
        }
        Ok((patch, bytes))
    }

    /// Called only for a committed pass/accept, before downstream dispatch.
    pub(crate) async fn integrate_cards(
        &self,
        db: &Storage,
        isolation: &CardIsolation,
        run: &OrchestrationRunView,
    ) -> Result<(), AppError> {
        let needs_integration = |row: &CardWorktree| {
            !row.is_seed() && (row.state == State::Harvested || row.integration_blocked())
        };
        if !db
            .card_worktrees(&run.id)
            .await?
            .iter()
            .any(needs_integration)
        {
            return Ok(());
        }
        let _guard = db.lock_project(&run.project_id).await?;
        let rows = db.card_worktrees(&run.id).await?;
        let mut awaiting = BTreeMap::new();
        for card in &run.task_cards {
            let Some(attempt) = passed_attempt(run, card) else {
                continue;
            };
            if let Some(row) = rows.iter().find(|row| {
                row.task_card_id == card.id && row.attempt == attempt && needs_integration(row)
            }) {
                if db
                    .harvest_findings(&row.id)
                    .await?
                    .iter()
                    .any(|f| f.class == "integrity" || f.resolution != "accepted")
                {
                    return Err(integration_error(
                        AppError::new(
                            ErrorCode::GuardForbidden,
                            "Card harvest has unresolved findings",
                        ),
                        row,
                    ));
                }
                // This marker is committed with the retained worktree, before the
                // scheduler records the step failure. Recover that gap on Resume.
                if row.integration_blocked() {
                    let message = row.integrity["integrationConflict"]
                        .as_str()
                        .unwrap_or("Card harvest conflicts with the run integration branch");
                    return Err(integration_error(
                        AppError::new(ErrorCode::MergeConflict, message),
                        row,
                    ));
                }
                awaiting.insert(card.card_key.as_str(), (card, row.clone()));
            }
        }
        if awaiting.is_empty() {
            return Ok(());
        }
        let project = db
            .get_project(&run.project_id)
            .await?
            .ok_or_else(|| violation("Card worktree project is unavailable"))?;
        let root = path::root(Path::new(&project.project.root_path))?;
        while !awaiting.is_empty() {
            let key = awaiting
                .iter()
                .find(|(_, (card, _))| {
                    card.depends_on
                        .iter()
                        .all(|key| !awaiting.contains_key(key.as_str()))
                })
                .map(|(key, _)| *key)
                .ok_or_else(|| violation("Card integration dependencies contain a cycle"))?;
            let (_, mut row) = awaiting
                .remove(key)
                .ok_or_else(|| violation("Card integration row disappeared"))?;
            if row.integrity["mode"] == "direct" {
                let row = db.transition_card_worktree(row, State::MergedToRun).await?;
                db.mark_card_tree_removed(row.id).await?;
                continue;
            }
            let merged = async {
                let (checkout, base) = WorktreeManager::new(&self.data_dir)
                    .with_exec(self.exec.clone())
                    .with_baselines(self.shared_baselines.clone())
                    .run_checkout(db, &root, &run.id, false)
                    .await?;
                let sha = row
                    .harvest_sha
                    .clone()
                    .ok_or_else(|| violation("Card harvest commit is missing"))?;
                let git = project_git(&self.exec, &checkout).await?;
                // Cherry-pick into a disposable detached checkout. The actual
                // run ref never points at a tree that has not passed the gate.
                let staging =
                    tempfile::tempdir_in(path::root(&self.data_dir)?).map_err(file_error)?;
                let staged = staging.path().join("integration");
                git.command(&["worktree", "add", "--detach", path_text(&staged)?, &base])
                    .await?;
                let checked = async {
                    isolation
                        .provider
                        .merge_to_run(
                            self.exec.process()?.as_ref(),
                            &RunMerge {
                                checkout: staged.clone(),
                                harvest_sha: sha,
                            },
                        )
                        .await?;
                    let staged_git = project_git(&self.exec, &staged).await?;
                    let candidate = head(&staged_git).await?;
                    let findings = harvest_gate::inspect_tree_pair(&staged_git, &base, &candidate)
                        .await
                        .unwrap_or_else(|_| {
                            vec![crate::storage::repo::harvest_findings::Finding::blocked(
                                "git_integrity",
                                ".",
                                "unverifiable_integration_tree",
                            )]
                        });
                    if !findings.is_empty() {
                        db.record_harvest_findings(row.id.clone(), findings).await?;
                        return Err(AppError::new(
                            ErrorCode::GuardForbidden,
                            "Integrated tree failed harvest integrity",
                        ));
                    }
                    Ok(candidate)
                }
                .await;
                let cleanup = git
                    .command(&["worktree", "remove", "--force", path_text(&staged)?])
                    .await;
                let candidate = checked?;
                cleanup?;
                let common_lock = harvest_gate::lock_common(&self.shared_baselines, &git).await?;
                if head(&git).await? != base {
                    return Err(violation("Run integration head changed before publication"));
                }
                git.command(&["merge", "--ff-only", "--no-autostash", &candidate])
                    .await?;
                if head(&git).await? != candidate {
                    return Err(violation(
                        "Run integration head does not match the reviewed result",
                    ));
                }
                common_lock
                    .sync_created_branch(&super::worktree::owned_branch(&run.id)?, &candidate)?;
                Ok(candidate)
            }
            .await;
            match merged {
                Ok(run_head) => row.integrity["runHead"] = json!(run_head),
                Err(error) => {
                    if matches!(
                        error.code,
                        ErrorCode::MergeConflict
                            | ErrorCode::GuardForbidden
                            | ErrorCode::SandboxViolation
                    ) {
                        row.integrity["integrationConflict"] = json!(error.message);
                        db.transition_card_worktree(row.clone(), State::Failed)
                            .await?;
                    }
                    return Err(integration_error(error, &row));
                }
            }
            let row = db.transition_card_worktree(row, State::MergedToRun).await?;
            if let Err(error) = self.remove_card(db, isolation, &root, row).await {
                tracing::warn!(code = ?error.code, "Card checkout cleanup deferred to startup");
            }
        }
        Ok(())
    }

    async fn remove_card(
        &self,
        db: &Storage,
        isolation: &CardIsolation,
        root: &Path,
        row: CardWorktree,
    ) -> Result<(), AppError> {
        if row.integrity["treeUnconfirmed"] == true {
            return Err(violation(
                "Cannot discard a checkout with unconfirmed writers",
            ));
        }
        if row.integrity["mode"] != "direct" && !row.is_seed() {
            let data = path::root(&self.data_dir)?;
            let disk = PathBuf::from(&row.path);
            let relative = disk
                .strip_prefix(&data)
                .ok()
                .and_then(Path::to_str)
                .ok_or_else(|| violation("Card worktree is outside the managed root"))?
                .replace('\\', "/");
            path::relative(&relative)?;
            if !relative.starts_with("wt/") || relative.split('/').count() != 3 {
                return Err(violation("Card worktree is outside the managed root"));
            }
            path::existing(&data, &relative)?;
            let checkout = CardCheckout {
                project: root.to_owned(),
                path: disk,
                base_sha: row.base_sha,
                harvest_ref: row.harvest_ref.unwrap_or_default(),
                shadow_index: None,
            };
            isolation
                .provider
                .discard_or_retain(self.exec.process()?.as_ref(), &checkout, false)
                .await?;
        }
        db.mark_card_tree_removed(row.id).await
    }

    pub(crate) async fn retire_run_cards(
        &self,
        db: &Storage,
        isolation: &CardIsolation,
        run: &OrchestrationRunView,
    ) -> Result<(), AppError> {
        if db.card_worktrees(&run.id).await?.is_empty() {
            return Ok(());
        }
        let _guard = db.lock_project(&run.project_id).await?;
        let Some(project) = db.get_project(&run.project_id).await? else {
            return Ok(());
        };
        let root = Path::new(&project.project.root_path);
        for (mut row, terminal, applying) in db.card_tree_inventory(run.project_id.clone()).await? {
            if row.run_id != run.id || applying || !terminal {
                continue;
            }
            if row.state == State::Executing
                && row.integrity["budgetWithdrawn"] == true
                && row.integrity["treeUnconfirmed"] == false
            {
                row = db.transition_card_worktree(row, State::Failed).await?;
            }
            if row.state == State::Failed
                && row.integrity["budgetWithdrawn"] == true
                && row.integrity["treeUnconfirmed"] == false
            {
                row = db.transition_card_worktree(row, State::Discarded).await?;
            }
            if row.state == State::Harvested {
                row = db.transition_card_worktree(row, State::Discarded).await?;
            }
            if matches!(row.state, State::MergedToRun | State::Discarded)
                && row.discarded_at.is_none()
            {
                self.remove_card(db, isolation, root, row).await?;
            }
        }
        Ok(())
    }

    pub(crate) async fn reset_run_cards(
        &self,
        db: &Storage,
        isolation: &CardIsolation,
        run: &OrchestrationRunView,
        root: &Path,
    ) -> Result<(), AppError> {
        let _guard = db.lock_project(&run.project_id).await?;
        if db
            .card_worktrees(&run.id)
            .await?
            .iter()
            .any(|row| row.integrity["treeUnconfirmed"] == true)
        {
            return Err(violation("Cannot reset a run with unconfirmed writers"));
        }
        db.invalidate_run_card_outputs(run.id.clone()).await?;
        WorktreeManager::new(&self.data_dir)
            .with_exec(self.exec.clone())
            .with_baselines(self.shared_baselines.clone())
            .reset_run_checkout(db, root, &run.id)
            .await?;
        for row in db.card_worktrees(&run.id).await? {
            if row.discarded_at.is_none() {
                self.remove_card(db, isolation, root, row).await?;
            }
        }
        Ok(())
    }

    pub(crate) async fn reconcile_cards(
        &self,
        db: &Storage,
        isolation: &CardIsolation,
    ) -> Result<(), AppError> {
        let data = path::root(&self.data_dir)?;
        self.reconcile_cards_at(db, isolation, &data, now_utc_ms())
            .await
    }

    async fn reconcile_cards_at(
        &self,
        db: &Storage,
        isolation: &CardIsolation,
        data: &Path,
        now: i64,
    ) -> Result<(), AppError> {
        let managed_root = path::existing(data, "wt")?.map(|(root, _)| root);
        let mut projects = Vec::new();
        let mut keep = Vec::new();
        for project in db.list_projects(true).await? {
            let id = project.project.id;
            let root = PathBuf::from(project.project.root_path);
            keep.push(root.clone());
            if !is_git(&root).unwrap_or(false)
                || path::within(&root, data)
                || path::within(data, &root)
            {
                continue;
            }
            let _guard = db.lock_project(&id).await?;
            super::verification_checkout::reconcile(
                data,
                &id,
                &root,
                &isolation.provider,
                &self.exec,
            )
            .await?;
            if managed_root.is_none() {
                continue;
            }
            for (mut row, terminal, applying) in db.card_tree_inventory(id.clone()).await? {
                if applying {
                    continue;
                }
                if !terminal
                    && row.state == State::Executing
                    && crate::orchestrator::budget::markers(db, &row.run_id)
                        .await?
                        .as_object()
                        .is_some_and(|markers| {
                            markers.values().any(|m| {
                                m["awaiting_budget"] == true
                                    && m["card"]["id"] == row.id
                                    && m["card"]["attempt"] == row.attempt
                                    && m["card"]["base"] == row.base_sha
                                    && m["card"]["path"] == row.path
                            })
                        })
                {
                    continue;
                }
                if matches!(
                    row.state,
                    State::Provisioning | State::Ready | State::Executing | State::Harvesting
                ) {
                    row = db.transition_card_worktree(row, State::Failed).await?;
                }
                if row.integrity["treeUnconfirmed"] == true {
                    continue;
                }
                let blocked = row.integration_blocked()
                    && (row.integrity["integrationConflict"].is_string() || {
                        let run = db.get_run_view(&row.run_id).await?;
                        run.task_cards.iter().any(|card| {
                            card.id == row.task_card_id
                                && passed_attempt(&run, card) == Some(row.attempt)
                        })
                    });
                if (terminal && row.state == State::Harvested)
                    || (row.state == State::Failed
                        && (row.integrity["budgetWithdrawn"] == true
                            || row.updated_at <= now - FAILED_RETENTION_MS)
                        && (terminal || !blocked))
                {
                    row = db.transition_card_worktree(row, State::Discarded).await?;
                }
                if matches!(row.state, State::MergedToRun | State::Discarded)
                    && row.discarded_at.is_none()
                {
                    self.remove_card(db, isolation, &root, row).await?;
                }
            }
            projects.push((id, root));
        }
        let Some(managed_root) = managed_root else {
            return Ok(());
        };
        // Linked projects can enumerate the same repository's registrations.
        keep.extend(db.retained_card_paths().await?);
        for (id, root) in projects {
            let _guard = db.lock_project(&id).await?;
            isolation
                .provider
                .reconcile_orphans(
                    self.exec.process()?.as_ref(),
                    &OrphanScan {
                        project: root,
                        managed_root: managed_root.clone(),
                        keep: keep.clone(),
                    },
                )
                .await?;
        }
        Ok(())
    }
}

fn read_seed_file(archive: &Path, rel: &str, remaining: &mut u64) -> Result<Vec<u8>, AppError> {
    use std::io::Read;
    let (path, meta) = path::existing(archive, rel)?
        .filter(|(_, meta)| meta.is_file())
        .ok_or_else(|| violation("Sandbox snapshot file is missing"))?;
    *remaining = remaining
        .checked_sub(meta.len())
        .ok_or_else(|| violation("Sandbox snapshots exceed the review transfer limit"))?;
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(file_error)?
        .take(meta.len() + 1)
        .read_to_end(&mut bytes)
        .map_err(file_error)?;
    if bytes.len() as u64 != meta.len() {
        return Err(violation("Sandbox snapshot changed during review"));
    }
    Ok(bytes)
}

fn append_seed_diff(patch: &mut String, rel: &str, before: Option<&[u8]>, after: Option<&[u8]>) {
    use std::fmt::Write;
    let old = before.map_or_else(|| "/dev/null".into(), |_| format!("a/{rel}"));
    let new = after.map_or_else(|| "/dev/null".into(), |_| format!("b/{rel}"));
    let _ = writeln!(patch, "diff --git a/{rel} b/{rel}\n--- {old}\n+++ {new}");
    let before = before.unwrap_or_default();
    let after = after.unwrap_or_default();
    match (std::str::from_utf8(before), std::str::from_utf8(after)) {
        (Ok(a), Ok(b)) if !a.contains('\0') && !b.contains('\0') => {
            let diff = similar::TextDiff::configure()
                .timeout(std::time::Duration::from_millis(250))
                .diff_lines(a, b);
            let _ = write!(patch, "{}", diff.unified_diff());
        }
        _ => {
            // Inline review needs UTF-8; preserve both byte streams reversibly.
            use base64::{engine::general_purpose::STANDARD, Engine as _};
            let _ = writeln!(
                patch,
                "Binary snapshots (base64)\n-{}\n+{}",
                STANDARD.encode(before),
                STANDARD.encode(after)
            );
        }
    }
}

async fn tree_mode(
    git: &super::git::WorktreeGit,
    commit: &str,
    rel: &str,
) -> Result<GitFileMode, AppError> {
    let raw = git
        .command_full(&[
            "ls-tree",
            "-z",
            "--full-tree",
            commit,
            "--",
            &format!(":(literal){rel}"),
        ])
        .await?;
    GitFileMode::from_tree(&raw)
}

async fn archive_blob(
    git: &super::git::WorktreeGit,
    sha: &str,
    rel: &str,
    mode: Option<GitFileMode>,
) -> Result<Vec<u8>, AppError> {
    let object = format!("{sha}:{rel}");
    if mode == Some(GitFileMode::Symlink) {
        git.command_full(&["cat-file", "blob", &object]).await
    } else {
        git.command_full(&["cat-file", "--filters", &object]).await
    }
}

fn execution_env(
    data: &Path,
    allow_repo_hooks: bool,
) -> Result<BTreeMap<String, String>, AppError> {
    let mut env = BTreeMap::from([("GIT_OPTIONAL_LOCKS".into(), "0".into())]);
    let mut settings: Vec<(&str, String)> = Vec::new();
    if !allow_repo_hooks {
        let empty = path::ensure_dirs(data, "wt/no-hooks")?;
        if fs::read_dir(&empty).map_err(file_error)?.next().is_some() {
            return Err(violation("Disabled Git hooks directory is not empty"));
        }
        settings.push(("core.hooksPath", path_text(&empty)?.into()));
    }
    if cfg!(windows) {
        settings.push(("core.longpaths", "true".into()));
    }
    env.insert("GIT_CONFIG_COUNT".into(), settings.len().to_string());
    for (i, (key, value)) in settings.into_iter().enumerate() {
        env.insert(format!("GIT_CONFIG_KEY_{i}"), key.into());
        env.insert(format!("GIT_CONFIG_VALUE_{i}"), value);
    }
    Ok(env)
}

async fn mark_failed(db: &Storage, row: CardWorktree) {
    if let Err(error) = db.transition_card_worktree(row, State::Failed).await {
        tracing::warn!(code = ?error.code, "Could not mark card worktree failed");
    }
}

fn path_text(path: &Path) -> Result<&str, AppError> {
    path.to_str()
        .ok_or_else(|| violation("Card worktree path is not Unicode"))
}

async fn card_run_dir(db: &Storage, data: &Path, run: &str) -> Result<PathBuf, AppError> {
    // UUIDv7 time prefixes can coincide for concurrent runs. Claim the normal
    // eight-character slot first, then try the equally short random suffix.
    for short in [&run[..8], &run[run.len() - 8..]] {
        let _lock = db
            .lock_project(&format!("card-worktree-prefix:{short}"))
            .await?;
        let dir = path::ensure_dirs(data, &format!("wt/{short}"))?;
        match path::existing(&dir, ".owner")? {
            Some((owner, meta)) if meta.is_file() => {
                if fs::read_to_string(owner).map_err(file_error)? == run {
                    return Ok(dir);
                }
            }
            Some(_) => return Err(violation("Card workspace owner record is invalid")),
            None => {
                path::write_new(&dir, ".owner", run.as_bytes())?;
                return Ok(dir);
            }
        }
    }
    Err(violation("Card workspace prefixes are occupied"))
}

fn check_checkout_case(names: &[u8]) -> Result<(), AppError> {
    let mut known = BTreeMap::new();
    for name in names
        .split(|byte| *byte == 0)
        .filter(|name| !name.is_empty())
    {
        let mut name =
            std::str::from_utf8(name).map_err(|_| violation("Checkout path is not Unicode"))?;
        loop {
            match known.insert(name.to_lowercase(), name) {
                Some(old) if old != name => {
                    return Err(violation("Checkout has case-colliding paths"))
                }
                Some(_) => break,
                None => {}
            }
            let Some((parent, _)) = name.rsplit_once('/') else {
                break;
            };
            name = parent;
        }
    }
    Ok(())
}
