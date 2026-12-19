use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

use crate::{
    aliases::model::{effort_id, AliasConfig},
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{
        ExecutionMode, PreflightCheck, PreflightIssue, PreflightReport, PreflightReq,
        PreflightTarget, WriteIsolationMode,
    },
    orchestrator::{
        custom_template, dag_runtime, effects::SlotResolver, workflow::BUILTIN_LAYOUT_DESIGN,
    },
    policy::{
        is_placement_error, PlacementBatch, PlacementCheck, PlacementContext, PlacementTarget,
        PolicyEngine,
    },
    projects::{path_guard::canonical_root, write_lock::ProjectWriteLock},
    storage::Storage,
};

pub async fn check(
    db: &Storage,
    base: &AliasConfig,
    locks: &ProjectWriteLock,
    mut req: PreflightReq,
) -> Result<PreflightReport, AppError> {
    let policy = PolicyEngine::load(db).await?;
    let mut config = base.clone();
    policy.apply(&mut config);
    crate::drivers::add_routes(db, &mut config).await?;
    crate::devices::add_routes(db, &mut config).await?;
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
    let confirm = req.confirm.take();
    req.targets.sort();
    req.targets.dedup();
    let scope = serde_json::json!({
        "operation": "preflight_check", "request": req, "aliasesRevision": config.revision,
        "writeIsolation": isolation, "workflow": custom,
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
    let mut workflow_routes = Vec::new();
    let mut derived_workflow_targets = false;
    if let Some(template) = custom {
        let resolver = SlotResolver {
            db,
            config: &config,
            placement: PlacementCheck::Plan,
        };
        let routes = resolver
            .routes(template, dag_runtime::execution_mode(template, requested))
            .await;
        match PlacementContext::audit_result(db, &report.project_id, routes).await {
            Ok(routes) => {
                if report.targets.is_empty() {
                    derived_workflow_targets = true;
                    for target in routes.iter().filter_map(|route| config.route_target(route)) {
                        report.targets.push(PreflightTarget {
                            driver_id: target.executable.into(),
                            model_id: target.model.map(str::to_owned),
                            device_id: (!target.local).then(|| target.device_id.into()),
                        });
                    }
                }
                workflow_routes = routes;
            }
            Err(error) => {
                let check = if is_placement_error(&error) {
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
        for slot in crate::storage::lane::LANES {
            let role = crate::storage::lane::lane_code(slot);
            let pin = crate::storage::lane::pin(pins, slot);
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
                let effort = pin
                    .and_then(|pin| pin.effort)
                    .map(effort_id)
                    .unwrap_or(&role.default.effort);
                let device_id = config
                    .nodes
                    .get(node)
                    .filter(|_| node != "local")
                    .map(|_| node.to_owned())
                    .filter(|_| {
                        !config.custom_driver_specs.contains_key(&alias.executable)
                            || pin.is_some_and(|pin| pin.node.is_some())
                    });
                report.targets.push(PreflightTarget {
                    driver_id: alias.executable.clone(),
                    model_id: alias
                        .efforts
                        .get(effort)
                        .and_then(|proof| proof.cli_model.clone())
                        .or_else(|| alias.cli_model.clone()),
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
    let route_targets = workflow_routes
        .iter()
        .filter_map(|route| config.route_target(route));
    let explicit_targets = report
        .targets
        .iter()
        .filter(|_| !derived_workflow_targets)
        .filter_map(|target| target_placement(&config, target).ok());
    let placement = PlacementBatch::new(scope, &policy, route_targets.chain(explicit_targets))
        .approve(
            db,
            Some(&report.project_id),
            &report.project_id,
            confirm,
            now_utc_ms(),
        )
        .await?;
    for target in report
        .targets
        .clone()
        .into_iter()
        .filter(|_| !derived_workflow_targets)
    {
        let result = check_target(db, &config, &policy, &target, &placement).await;
        if let Err(error) = PlacementContext::audit_result(db, &target.driver_id, result).await {
            let check = if is_placement_error(&error) {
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

fn target_placement<'a>(
    config: &'a AliasConfig,
    target: &'a PreflightTarget,
) -> Result<PlacementTarget<'a>, AppError> {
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
    let model = target.model_id.as_deref().or_else(|| {
        config
            .custom_driver_specs
            .contains_key(&target.driver_id)
            .then(|| config.aliases.get(&target.driver_id)?.cli_model.as_deref())
            .flatten()
    });
    let mut providers = config
        .aliases
        .values()
        .filter(|alias| {
            alias.enabled
                && alias.executable == target.driver_id
                && model.is_some_and(|model| {
                    alias.efforts.values().any(|proof| {
                        proof.cli_model.as_deref().or(alias.cli_model.as_deref()) == Some(model)
                    })
                })
        })
        .map(|alias| alias.provider.as_str());
    let provider = providers
        .next()
        .filter(|first| providers.all(|other| other == *first))
        .or_else(|| exe.sole_provider());
    let device = target.device_id.as_deref().unwrap_or("local");
    let local = device == "local"
        || config
            .nodes
            .get(device)
            .is_some_and(|node| node.runner == "local");
    Ok(PlacementTarget::new(
        provider,
        &target.driver_id,
        model,
        device,
        local,
    ))
}

async fn check_target(
    db: &Storage,
    config: &AliasConfig,
    policy: &PolicyEngine,
    target: &PreflightTarget,
    placement: &PlacementContext,
) -> Result<(), AppError> {
    let exact = target_placement(config, target)?;
    placement.check(policy, exact)?;
    let (local, device, model) = (exact.local, exact.device_id, exact.model);
    let exe = &config.executables[&target.driver_id];
    if !local {
        return check_remote_device(db, config, &target.driver_id, device).await;
    }
    if !exe.local_enabled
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
    let (program, kind) = arr_kernel_api::exec::which_program(Path::new(command))
        .ok_or_else(|| AppError::new(ErrorCode::ExecutableNotFound, "Target CLI was not found"))?;
    arr_kernel_api::exec::validate_launch_path(&program, kind)?;
    if let Some(spec) = config.custom_driver_specs.get(&target.driver_id) {
        if target.model_id.is_some()
            && !config.aliases.values().any(|alias| {
                alias.enabled
                    && alias.executable == target.driver_id
                    && alias.cli_model.as_deref() == model
            })
        {
            return Err(AppError::new(
                ErrorCode::ModelUnverified,
                "Target model is absent from the driver catalogue",
            ));
        }
        crate::runner::local_cli::check_delivery(kind, &spec.invocation(model, "medium")?.prompt)?;
    } else if let Some(model) = model {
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

pub(crate) async fn check_remote_device(
    db: &Storage,
    config: &AliasConfig,
    driver_id: &str,
    device: &str,
) -> Result<(), AppError> {
    let node = config.nodes.get(device).filter(|node| {
        node.enabled && node.runner != "local" && node.agents.iter().any(|agent| agent == driver_id)
    });
    let node = node
        .filter(|node| {
            config
                .runners
                .get(&node.runner)
                .is_some_and(|runner| runner.enabled)
        })
        .ok_or_else(|| AppError::new(ErrorCode::NodeUnavailable, "Target device is unavailable"))?;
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
    Ok(())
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
                confirm: None,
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
