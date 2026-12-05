use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

use crate::{
    aliases::{
        model::{AliasConfig, ANTHROPIC},
        resolve::which_path,
    },
    error::{AppError, ErrorCode},
    ipc::dto::{
        ExecutionMode, PreflightCheck, PreflightIssue, PreflightReport, PreflightReq,
        PreflightTarget, WriteIsolationMode,
    },
    orchestrator::{
        custom_template, dag_runtime, effects::SlotResolver, workflow::BUILTIN_LAYOUT_DESIGN,
    },
    policy::PolicyEngine,
    projects::{path_guard::canonical_root, write_lock::ProjectWriteLock},
    storage::Storage,
};

pub async fn check(
    db: &Storage,
    base: &AliasConfig,
    locks: &ProjectWriteLock,
    req: PreflightReq,
) -> Result<PreflightReport, AppError> {
    let policy = PolicyEngine::load(db).await?;
    let mut config = base.clone();
    policy.apply(&mut config);
    crate::drivers::add_routes(db, &mut config).await?;
    let settings = db.settings_get().await?;
    let template = custom_template(db, req.workflow_id.as_deref()).await;
    let custom = template.as_ref().ok().and_then(Option::as_ref);
    let requested = req.execution_mode.unwrap_or(ExecutionMode::Sandbox);
    let writes = custom.map_or(requested == ExecutionMode::Sandbox, |template| {
        dag_runtime::has_writes(template, dag_runtime::execution_mode(template, requested))
    });
    let isolation = req.write_isolation.unwrap_or_else(|| {
        custom.map_or(settings.write_isolation, |template| {
            template.isolation.write_isolation
        })
    });
    let mut report = PreflightReport {
        ready: false,
        project_path_valid: false,
        active_write_run_id: locks.status(req.project_id.clone()).active_run_id,
        git_index_locked: None,
        project_id: req.project_id,
        workflow_id: req.workflow_id,
        policy: policy.profile().id,
        targets: req.targets,
        issues: Vec::new(),
    };
    if let Some(project) = db
        .get_project(&report.project_id)
        .await?
        .filter(|p| p.archived_at.is_none())
    {
        let result = tokio::task::spawn_blocking(move || {
            let root = canonical_root(Path::new(&project.project.root_path))?;
            Ok::<_, AppError>(git_index_lock(&root))
        })
        .await
        .map_err(|_| {
            AppError::new(
                ErrorCode::ProjectPathInvalid,
                "Project directory check failed",
            )
        })?;
        match result {
            Ok(git) => {
                report.project_path_valid = true;
                match git {
                    Ok(locked) => report.git_index_locked = locked,
                    Err(error) => report.issue(PreflightCheck::Git, None, error),
                }
            }
            Err(error) => report.issue(PreflightCheck::Project, None, error),
        }
    } else {
        report.issue(
            PreflightCheck::Project,
            None,
            AppError::new(ErrorCode::NotFound, "Active project was not found"),
        );
    }
    if writes && report.git_index_locked == Some(true) {
        report.issue(
            PreflightCheck::Git,
            None,
            AppError::new(ErrorCode::ProjectWriteLocked, "Git index is locked"),
        );
    }
    if writes
        && report.project_path_valid
        && isolation == WriteIsolationMode::GitWorktree
        && report.git_index_locked.is_none()
        && !report
            .issues
            .iter()
            .any(|issue| matches!(issue.check, PreflightCheck::Git))
    {
        report.issue(
            PreflightCheck::Git,
            None,
            AppError::new(
                ErrorCode::ProjectPathInvalid,
                "Git worktree isolation requires a Git checkout",
            ),
        );
    }
    if writes && isolation == WriteIsolationMode::WriteLock && report.active_write_run_id.is_some()
    {
        report.issue(
            PreflightCheck::WriteLock,
            None,
            AppError::new(
                ErrorCode::ProjectWriteLocked,
                "Another run holds the project write lock",
            ),
        );
    }
    if let Err(error) = &template {
        report.issue(PreflightCheck::Workflow, None, error.clone());
    }
    if let Some(template) = custom {
        let resolver = SlotResolver {
            db,
            config: &config,
        };
        match resolver
            .routes(template, dag_runtime::execution_mode(template, requested))
            .await
        {
            Ok(routes) if report.targets.is_empty() => {
                for route in routes {
                    if let Some(alias) = config.aliases.get(&route.alias) {
                        report.targets.push(PreflightTarget {
                            driver_id: alias.executable.clone(),
                            model_id: alias
                                .efforts
                                .get(crate::aliases::model::effort_id(route.effort))
                                .and_then(|proof| proof.cli_model.clone())
                                .or_else(|| alias.cli_model.clone()),
                            device_id: config
                                .nodes
                                .get(&route.node)
                                .and_then(|node| node.bridge_node.clone()),
                        });
                    }
                }
                // Slot resolution has already checked each exact invocation.
                report.targets.sort();
                report.targets.dedup();
                report.ready = report.issues.is_empty();
                return Ok(report);
            }
            Ok(_) => (),
            Err(error) => {
                let check = if error.code == ErrorCode::LocalAnthropicForbidden {
                    PreflightCheck::Policy
                } else {
                    PreflightCheck::Driver
                };
                report.issue(check, None, error);
            }
        }
    }
    if report.targets.is_empty()
        && matches!(
            report.workflow_id.as_deref(),
            None | Some(BUILTIN_LAYOUT_DESIGN)
        )
    {
        let pins = &settings.route_pins;
        for (role, pin) in [
            ("controller", &pins.controller),
            ("claude", &pins.claude),
            ("gemini", &pins.gemini),
            ("codex", &pins.codex),
        ] {
            let Some(role) = config.roles.get(role) else {
                continue;
            };
            let pin = pin.as_ref();
            let alias = pin
                .and_then(|pin| pin.alias.as_deref())
                .unwrap_or(&role.default.alias);
            if let Some(alias) = config.aliases.get(alias) {
                let node = pin
                    .and_then(|pin| pin.node.as_deref())
                    .unwrap_or(&role.default.node);
                let device_id = config
                    .nodes
                    .get(node)
                    .and_then(|node| node.bridge_node.clone())
                    .filter(|_| {
                        !config.custom_driver_specs.contains_key(&alias.executable)
                            || pin.is_some_and(|pin| pin.node.is_some())
                    });
                report.targets.push(PreflightTarget {
                    driver_id: alias.executable.clone(),
                    model_id: None,
                    device_id,
                });
            } else {
                report.targets.push(PreflightTarget {
                    driver_id: alias.into(),
                    model_id: None,
                    device_id: None,
                });
            }
        }
    }
    report.targets.sort();
    report.targets.dedup();
    for target in report.targets.clone() {
        if let Err(error) = check_target(db, &config, &policy, &target).await {
            let check = if error.code == ErrorCode::LocalAnthropicForbidden {
                PreflightCheck::Policy
            } else {
                PreflightCheck::Driver
            };
            report.issue(check, Some(target.driver_id), error);
        }
    }
    report.ready = report.issues.is_empty();
    Ok(report)
}

impl PreflightReport {
    fn issue(&mut self, check: PreflightCheck, driver_id: Option<String>, error: AppError) {
        self.issues.push(PreflightIssue {
            check,
            driver_id,
            error,
        });
    }
}

pub(crate) async fn check_target(
    db: &Storage,
    config: &AliasConfig,
    policy: &PolicyEngine,
    target: &PreflightTarget,
) -> Result<(), AppError> {
    let exe = config
        .executables
        .get(&target.driver_id)
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Target driver was not found"))?;
    if !exe.enabled {
        return Err(AppError::new(
            ErrorCode::ExecutableDisabled,
            "Target driver is disabled",
        ));
    }
    if let Some(device) = target.device_id.as_deref().filter(|id| *id != "local") {
        let node = config.nodes.iter().find(|(id, node)| {
            node.enabled
                && (id.as_str() == device || node.bridge_node.as_deref() == Some(device))
                && node.agents.contains(&target.driver_id)
        });
        let node = node
            .map(|(_, node)| node)
            .filter(|node| {
                config
                    .runners
                    .get(&node.runner)
                    .is_some_and(|runner| runner.enabled)
            })
            .ok_or_else(|| {
                AppError::new(ErrorCode::NodeUnavailable, "Target device is unavailable")
            })?;
        if matches!(node.runner.as_str(), "lan" | "ssh") {
            let device = db.get_device(device).await?.filter(|device| device.enabled);
            return if device.is_some_and(|device| device.last_seen_at.is_some()) {
                Ok(())
            } else {
                Err(AppError::new(
                    ErrorCode::NodeUnavailable,
                    "Verify the target compute device",
                ))
            };
        }
        let record = db.latest_cli_probe(&node.runner, Some(false)).await?;
        let online = record.is_some_and(|record| {
            record.probe.ok
                && record
                    .probe
                    .detail
                    .and_then(|detail| detail.get("nodes").cloned())
                    .and_then(|nodes| nodes.as_array().cloned())
                    .is_some_and(|nodes| {
                        nodes
                            .iter()
                            .any(|node| node["id"] == device && node["online"] == true)
                    })
        });
        if !online {
            return Err(AppError::new(
                ErrorCode::NodeUnavailable,
                "Probe the target device to verify availability",
            ));
        }
        return Ok(());
    }
    if exe.anthropic_only() && !policy.allows_local_provider(ANTHROPIC) {
        return Err(crate::policy::local_anthropic_forbidden());
    }
    if policy.local_disabled_reason(exe).is_some()
        || !config
            .runners
            .get("local")
            .is_some_and(|runner| runner.enabled)
    {
        return Err(AppError::new(
            ErrorCode::ExecutableDisabled,
            "Target driver cannot run locally",
        ));
    }
    let command = exe.command.as_deref().ok_or_else(|| {
        AppError::new(
            ErrorCode::ExecutableNotFound,
            "Target driver has no command",
        )
    })?;
    if config.custom_driver_specs.contains_key(&target.driver_id)
        && !policy.allows_local_provider(ANTHROPIC)
        && crate::drivers::command_is_anthropic(Path::new(command))
    {
        return Err(crate::policy::local_anthropic_forbidden());
    }
    let (program, kind) = which_path(command)
        .ok_or_else(|| AppError::new(ErrorCode::ExecutableNotFound, "Target CLI was not found"))?;
    policy.check_program(config, Path::new(command), &program)?;
    if let Some(spec) = config.custom_driver_specs.get(&target.driver_id) {
        let matches = |alias: &&crate::aliases::model::Alias| alias.executable == target.driver_id;
        let model = if let Some(model) = &target.model_id {
            if !config
                .aliases
                .values()
                .filter(matches)
                .any(|alias| alias.cli_model.as_deref() == Some(model))
            {
                return Err(AppError::new(
                    ErrorCode::ModelUnverified,
                    "Target model is absent from the driver catalogue",
                ));
            }
            Some(model.as_str())
        } else {
            config
                .aliases
                .get(&target.driver_id)
                .and_then(|alias| alias.cli_model.as_deref())
        };
        crate::runner::local_cli::check_delivery(kind, &spec.invocation(model, "medium")?.prompt)?;
    } else if let Some(model) = &target.model_id {
        let available = config.aliases.values().any(|alias| {
            alias.enabled
                && alias.executable == target.driver_id
                && alias.efforts.values().any(|effort| {
                    effort.verified != crate::ipc::dto::VerifiedLevel::Pending
                        && effort.cli_model.as_deref().or(alias.cli_model.as_deref()) == Some(model)
                })
        });
        if !available {
            return Err(AppError::new(
                ErrorCode::ModelUnverified,
                "Target model is not available for this driver",
            ));
        }
    }
    check_cli_login(db, &target.driver_id).await
}

pub(crate) async fn check_cli_login(db: &Storage, driver_id: &str) -> Result<(), AppError> {
    if let Some(record) = db.latest_cli_probe(driver_id, None).await? {
        if record
            .probe
            .detail
            .is_some_and(|detail| detail["authenticated"] == false)
        {
            return Err(AppError::new(
                ErrorCode::NodeUnavailable,
                "Target CLI reported that login is required",
            ));
        }
    }
    Ok(())
}

fn git_index_lock(root: &Path) -> Result<Option<bool>, AppError> {
    let dot_git = root.join(".git");
    let invalid = || {
        AppError::new(
            ErrorCode::ProjectPathInvalid,
            "Could not inspect project Git metadata",
        )
    };
    if !dot_git.try_exists().map_err(|_| invalid())? {
        return Ok(None);
    }
    let git_dir = if dot_git.is_dir() {
        dot_git
    } else {
        let mut text = String::new();
        fs::File::open(dot_git)
            .map_err(|_| invalid())?
            .take(4096)
            .read_to_string(&mut text)
            .map_err(|_| invalid())?;
        let path = text
            .trim_end()
            .strip_prefix("gitdir: ")
            .filter(|value| !value.is_empty() && !value.chars().any(char::is_control))
            .ok_or_else(invalid)?;
        let path = PathBuf::from(path);
        if path.is_absolute() {
            path
        } else {
            root.join(path)
        }
    };
    if !git_dir.is_dir() {
        return Err(invalid());
    }
    git_dir
        .join("index.lock")
        .try_exists()
        .map(Some)
        .map_err(|_| invalid())
}

pub(crate) fn check_write_git(root: &Path, isolation: WriteIsolationMode) -> Result<(), AppError> {
    match git_index_lock(root)? {
        Some(true) => Err(AppError::new(
            ErrorCode::ProjectWriteLocked,
            "Git index is locked",
        )),
        None if isolation == WriteIsolationMode::GitWorktree => Err(AppError::new(
            ErrorCode::ProjectPathInvalid,
            "Git worktree isolation requires a Git checkout",
        )),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn git_index_lock_reads_linked_worktree_metadata() -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let worktree = temp.path().join("worktree");
        let git_dir = temp.path().join("metadata");
        fs::create_dir(&worktree)?;
        fs::create_dir(&git_dir)?;
        fs::write(worktree.join(".git"), "gitdir: ../metadata\n")?;
        assert_eq!(git_index_lock(&worktree)?, Some(false));
        fs::write(git_dir.join("index.lock"), "")?;
        assert_eq!(git_index_lock(&worktree)?, Some(true));
        Ok(())
    }

    #[tokio::test]
    async fn project_lease_is_a_write_lock_issue() -> Result<(), Box<dyn std::error::Error>> {
        let temp = tempfile::tempdir()?;
        let root = dunce::canonicalize(temp.path())?;
        let paths = crate::paths::AppPaths {
            data_dir: root.clone(),
            db_path: root.join("db"),
            log_dir: root.clone(),
            config_dir: root.clone(),
            aliases_path: root.join("aliases.json"),
            temp_dir: root.join("temp"),
            sandbox_work_dir: root.join("sandbox-work"),
        };
        let db = Storage::init(&paths)?;
        let project = db
            .create_project("Fixture".into(), root.to_string_lossy().into_owned())
            .await?;
        let config: AliasConfig =
            serde_json::from_str(include_str!("../../../config/model-aliases.json"))?;
        let locks = ProjectWriteLock::default();
        let lease = locks.acquire(&project.id, "active")?;
        let report = check(
            &db,
            &config,
            &locks,
            PreflightReq {
                project_id: project.id,
                workflow_id: None,
                targets: vec![PreflightTarget {
                    driver_id: "missing".into(),
                    model_id: None,
                    device_id: None,
                }],
                execution_mode: Some(ExecutionMode::Sandbox),
                write_isolation: Some(WriteIsolationMode::WriteLock),
            },
        )
        .await?;
        assert_eq!(report.active_write_run_id.as_deref(), Some("active"));
        assert!(report
            .issues
            .iter()
            .any(|issue| matches!(issue.check, PreflightCheck::WriteLock)));
        drop(lease);
        Ok(())
    }
}
