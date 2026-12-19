use std::{
    env, fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use arc_swap::ArcSwap;
use notify_debouncer_full::{
    new_debouncer,
    notify::{RecommendedWatcher, RecursiveMode},
    DebounceEventResult, Debouncer, RecommendedCache,
};
use sha2::{Digest, Sha256};

use crate::{
    clock,
    error::{AppError, ErrorCode},
    ipc::{
        dto::{
            AliasEffortView, AliasIssue, AliasLimits, AliasPolicyView, AliasSnapshot, AliasView,
            ExecutableView, IssueLevel, NodeConfigView, RoleDefault, RoleView, RunnerView,
        },
        events::{AliasesReloadedEvent, AliasesReloadedPayload},
    },
    paths::AppPaths,
    policy::PolicyEngine,
};

use super::{
    model::{enum_id, AliasConfig, EnvStrip, Limits},
    validate::{issue, load_config},
};

const DEFAULT_CONFIG: &[u8] = include_bytes!("../../../../config/model-aliases.json");

pub(crate) fn embedded_config() -> Result<Arc<AliasConfig>, AppError> {
    load_config(DEFAULT_CONFIG)
        .map(|(config, _)| Arc::new(config))
        .map_err(|issues| load_error(&issues))
}

pub struct ModelAliasRegistry {
    _watcher: Option<Debouncer<RecommendedWatcher, RecommendedCache>>,
    core: Arc<RegistryCore>,
}

struct RegistryCore {
    source: PathBuf,
    notify: Box<dyn Fn(AliasesReloadedEvent) + Send + Sync>,
    current: ArcSwap<StoredSnapshot>,
    reload: Mutex<ReloadState>,
}

struct StoredSnapshot {
    config: Option<Arc<AliasConfig>>,
    view: AliasSnapshot,
}

#[derive(Default)]
struct ReloadState {
    last_attempt: Option<Fingerprint>,
    last_error: Option<AppError>,
    startup_issues: Vec<AliasIssue>,
}

#[derive(PartialEq, Eq)]
enum Fingerprint {
    Content(String),
    ReadFailure(io::ErrorKind),
}

impl ModelAliasRegistry {
    pub fn init(
        paths: &AppPaths,
        notify: impl Fn(AliasesReloadedEvent) + Send + Sync + 'static,
    ) -> Self {
        let path = &paths.aliases_path;
        let use_app_default = env::var_os("ARRANGEMENT_ALIASES_PATH")
            .is_none_or(|path| path.is_empty())
            && *path == paths.config_dir.join("model-aliases.json");
        let mut use_embedded = false;
        let mut startup_issues = Vec::new();
        if use_app_default && !path.exists() {
            if bootstrap_default(path).is_err() {
                startup_issues.push(issue(
                    "CONFIG_NOT_FOUND", IssueLevel::Warning, "",
                    "Could not install the first-run configuration; using the embedded default if needed",
                ));
            }
            use_embedded = true;
        }
        Self::open(path, startup_issues, use_embedded, notify)
    }

    /// Watch an explicitly selected file. Missing or invalid files never get overwritten.
    /// The callback observes committed events and must not call reload synchronously.
    pub fn watch(
        path: &Path,
        notify: impl Fn(AliasesReloadedEvent) + Send + Sync + 'static,
    ) -> Self {
        Self::open(path, Vec::new(), false, notify)
    }

    fn open(
        path: &Path,
        startup_issues: Vec<AliasIssue>,
        use_embedded: bool,
        notify: impl Fn(AliasesReloadedEvent) + Send + Sync + 'static,
    ) -> Self {
        let source = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
        let core = Arc::new(RegistryCore {
            current: ArcSwap::from_pointee(StoredSnapshot {
                config: None,
                view: empty_view(&source, Vec::new()),
            }),
            source,
            notify: Box::new(notify),
            reload: Mutex::new(ReloadState {
                startup_issues,
                ..ReloadState::default()
            }),
        });
        let mut reload = core.lock();
        let watcher = match Self::start_watcher(&core) {
            Ok(watcher) => Some(watcher),
            Err(error) => {
                tracing::warn!(%error, "Could not watch aliases directory");
                reload.startup_issues.push(issue(
                    "ALIASES_WATCH_UNAVAILABLE",
                    IssueLevel::Warning,
                    "",
                    "Automatic reload is unavailable; use manual reload",
                ));
                None
            }
        };
        let _ = core.load(&mut reload, false, use_embedded);
        drop(reload);
        Self {
            core,
            _watcher: watcher,
        }
    }

    fn start_watcher(
        core: &Arc<RegistryCore>,
    ) -> notify_debouncer_full::notify::Result<Debouncer<RecommendedWatcher, RecommendedCache>>
    {
        let parent = core.source.parent().ok_or_else(|| {
            notify_debouncer_full::notify::Error::generic("No configuration parent directory")
        })?;
        let weak = Arc::downgrade(core);
        let mut watcher = new_debouncer(
            Duration::from_millis(300),
            None,
            move |events: DebounceEventResult| {
                let Some(core) = weak.upgrade() else { return };
                match events {
                    Ok(events)
                        if events.iter().any(|event| {
                            event.need_rescan()
                                || event
                                    .paths
                                    .iter()
                                    .any(|path| same_file_name(path, &core.source))
                        }) =>
                    {
                        let _ = core.load(&mut core.lock(), true, false);
                    }
                    Ok(_) => {}
                    Err(_) => {
                        tracing::warn!(
                            "Aliases watcher reported an error; checking the configuration"
                        );
                        let _ = core.load(&mut core.lock(), true, false);
                    }
                }
            },
        )?;
        watcher.watch(parent, RecursiveMode::NonRecursive)?;
        Ok(watcher)
    }

    pub fn snapshot(&self) -> AliasSnapshot {
        self.core.current.load().view.clone()
    }

    pub fn runtime_view(&self, config: &AliasConfig) -> AliasSnapshot {
        let source = self.snapshot();
        let mut view = make_view(
            config,
            Path::new(&source.source_path),
            source.source_sha256,
            source.issues,
        );
        view.loaded_at = source.loaded_at;
        view
    }

    /// Pin the same configuration for resolution and probes.
    pub fn config(&self) -> Result<Arc<AliasConfig>, AppError> {
        let snapshot = self.core.current.load();
        snapshot
            .config
            .clone()
            .ok_or_else(|| load_error(&snapshot.view.issues))
    }

    pub fn reload(&self) -> Result<AliasSnapshot, AppError> {
        self.core.load(&mut self.core.lock(), true, false)
    }
}

impl RegistryCore {
    fn lock(&self) -> std::sync::MutexGuard<'_, ReloadState> {
        self.reload
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn load(
        &self,
        state: &mut ReloadState,
        emit: bool,
        use_embedded: bool,
    ) -> Result<AliasSnapshot, AppError> {
        let source = fs::read(&self.source);
        let fingerprint = match &source {
            Ok(bytes) => Fingerprint::Content(hex::encode(Sha256::digest(bytes))),
            Err(error) => Fingerprint::ReadFailure(error.kind()),
        };
        if state.last_attempt.as_ref() == Some(&fingerprint) {
            return match &state.last_error {
                Some(error) => Err(error.clone()),
                None => Ok(self.current.load().view.clone()),
            };
        }
        let loaded = match (&fingerprint, &source) {
            (Fingerprint::Content(hash), Ok(bytes)) => load_config(bytes)
                .map(|(config, issues)| (config, issues, self.source.clone(), hash.clone())),
            (Fingerprint::ReadFailure(_), Err(_)) if use_embedded => {
                let hash = hex::encode(Sha256::digest(DEFAULT_CONFIG));
                load_config(DEFAULT_CONFIG)
                    .map(|(config, issues)| (config, issues, PathBuf::from("<embedded>"), hash))
            }
            _ => Err(vec![issue(
                "CONFIG_NOT_FOUND",
                IssueLevel::Error,
                "",
                "Could not read the alias configuration",
            )]),
        };
        state.last_attempt = Some(fingerprint);
        match loaded {
            Ok((config, mut issues, path, sha)) => {
                state.last_error = None;
                issues.extend(state.startup_issues.iter().cloned());
                let view = make_view(&config, &path, sha, issues);
                tracing::info!(revision = %view.revision, sha256 = %view.source_sha256, issues = view.issues.len(), "Loaded aliases");
                self.current.store(Arc::new(StoredSnapshot {
                    config: Some(Arc::new(config)),
                    view: view.clone(),
                }));
                if emit {
                    self.emit(true, &view.revision, view.issues.clone());
                }
                Ok(view)
            }
            Err(mut issues) => {
                issues.extend(state.startup_issues.iter().cloned());
                let error = load_error(&issues);
                state.last_error = Some(error.clone());
                let old = self.current.load_full();
                if old.config.is_none() {
                    self.current.store(Arc::new(StoredSnapshot {
                        config: None,
                        view: empty_view(&self.source, issues.clone()),
                    }));
                }
                tracing::warn!(revision = %old.view.revision, issues = issues.len(), "Rejected aliases reload; retaining active configuration");
                if emit {
                    self.emit(false, &old.view.revision, issues);
                }
                Err(error)
            }
        }
    }

    fn emit(&self, ok: bool, revision: &str, issues: Vec<AliasIssue>) {
        (self.notify)(AliasesReloadedEvent::new(AliasesReloadedPayload {
            ok,
            revision: revision.into(),
            issues,
        }));
    }
}

fn same_file_name(path: &Path, source: &Path) -> bool {
    let (Some(path), Some(source)) = (path.file_name(), source.file_name()) else {
        return false;
    };
    if cfg!(windows) {
        path.eq_ignore_ascii_case(source)
    } else {
        path == source
    }
}

fn bootstrap_default(path: &Path) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("Missing configuration parent directory"))?;
    fs::create_dir_all(parent)?;
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
    {
        Ok(mut file) => file.write_all(DEFAULT_CONFIG),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error),
    }
}

fn load_error(issues: &[AliasIssue]) -> AppError {
    let mut error = if issues
        .iter()
        .any(|issue| issue.rule == "CONFIG_NOT_FOUND" && issue.level == IssueLevel::Error)
    {
        AppError::new(
            ErrorCode::ConfigNotFound,
            "Alias configuration could not be read",
        )
    } else {
        AppError::new(ErrorCode::ConfigInvalid, "Alias configuration was rejected")
    };
    error.detail = serde_json::to_value(issues).ok();
    error
}

fn limits_view(limits: &Limits) -> AliasLimits {
    AliasLimits {
        max_prompt_bytes: limits.max_prompt_bytes,
        default_timeout_sec: limits.default_timeout_sec,
        history_max_turns: limits.history_max_turns,
        history_max_bytes: limits.history_max_bytes,
    }
}

fn policies_view(policy: Option<&PolicyEngine>, strip: &EnvStrip) -> AliasPolicyView {
    let strip = strip.effective();
    AliasPolicyView {
        placement_rules: policy.map(|engine| engine.profile().rules.placement_rules.clone()),
        env_strip_patterns: strip.patterns,
        env_strip_names: strip.names,
    }
}

fn empty_view(source: &Path, issues: Vec<AliasIssue>) -> AliasSnapshot {
    AliasSnapshot {
        schema_version: "2.0".into(),
        revision: String::new(),
        source_path: source.to_string_lossy().into_owned(),
        source_sha256: String::new(),
        loaded_at: clock::now_utc_ms(),
        issues,
        policies: policies_view(None, &EnvStrip::default()),
        limits: limits_view(&Limits::default()),
        roles: Vec::new(),
        aliases: Vec::new(),
        executables: Vec::new(),
        runners: Vec::new(),
        nodes: Vec::new(),
        remote_fallback_auto: None,
    }
}

fn make_view(
    config: &AliasConfig,
    source: &Path,
    sha: String,
    issues: Vec<AliasIssue>,
) -> AliasSnapshot {
    AliasSnapshot {
        schema_version: config.schema_version.clone(),
        revision: config.revision.clone(),
        source_path: source.to_string_lossy().into_owned(),
        source_sha256: sha,
        loaded_at: clock::now_utc_ms(),
        issues,
        policies: policies_view(config.runtime_policy.as_ref(), &config.policies.env_strip),
        limits: limits_view(&config.limits),
        roles: config
            .roles
            .iter()
            .filter_map(|(id, role)| {
                let unavailable_reason = if role.default.node.is_empty() {
                    Some("No default node is assigned".into())
                } else {
                    config.nodes.get(&role.default.node).and_then(|node| {
                        if !node.enabled {
                            Some("Default node is disabled".into())
                        } else if config
                            .runners
                            .get(&node.runner)
                            .is_some_and(|runner| !runner.enabled)
                        {
                            Some("Default runner is disabled".into())
                        } else {
                            None
                        }
                    })
                };
                Some(RoleView {
                    id: enum_id(id)?,
                    display: role.display.clone(),
                    providers: role.providers.clone(),
                    aliases: role.aliases.clone(),
                    efforts: role
                        .efforts
                        .iter()
                        .filter_map(|effort| enum_id(effort))
                        .collect(),
                    nodes: role.nodes.clone(),
                    default: RoleDefault {
                        alias: role.default.alias.clone(),
                        effort: enum_id(&role.default.effort)?,
                        node: role.default.node.clone(),
                    },
                    available: unavailable_reason.is_none(),
                    unavailable_reason,
                })
            })
            .collect(),
        aliases: config
            .aliases
            .iter()
            .map(|(id, alias)| AliasView {
                id: id.clone(),
                display: alias.display.clone(),
                provider: alias.provider.clone(),
                executable: alias.executable.clone(),
                enabled: alias.enabled,
                cli_model: alias.cli_model.clone(),
                efforts: config
                    .efforts
                    .iter()
                    .filter_map(|name| {
                        let entry = alias.efforts.get(name)?;
                        Some(AliasEffortView {
                            effort: enum_id(name)?,
                            cli_model: entry.cli_model.clone(),
                            verified: entry.verified,
                            verified_at: entry.verified_at.clone(),
                            verified_via: entry.verified_via.clone(),
                        })
                    })
                    .collect(),
                notes: alias.notes.clone(),
            })
            .collect(),
        executables: config
            .executables
            .iter()
            .map(|(id, exe)| ExecutableView {
                id: id.clone(),
                display: exe.display.clone(),
                enabled: exe.enabled,
                local_enabled: exe.local_enabled,
                local_disabled_reason: exe.local_disabled_reason.clone(),
                supports_providers: exe.supports_providers.clone(),
                profiles: Some(
                    exe.profiles
                        .iter()
                        .map(|(name, profile)| {
                            (
                                name.clone(),
                                crate::ipc::dto::ProfileVerificationView {
                                    verified: profile.verified,
                                },
                            )
                        })
                        .collect(),
                ),
            })
            .collect(),
        runners: config
            .runners
            .iter()
            .filter_map(|(id, runner)| {
                Some(RunnerView {
                    id: enum_id(id)?,
                    display: runner.display.clone(),
                    enabled: runner.enabled,
                })
            })
            .collect(),
        nodes: config
            .nodes
            .iter()
            .filter_map(|(id, node)| {
                Some(NodeConfigView {
                    id: id.clone(),
                    display: node.display.clone(),
                    runner: enum_id(&node.runner)?,
                    enabled: node.enabled,
                    providers: node.providers.clone(),
                    agents: node.agents.clone(),
                })
            })
            .collect(),
        remote_fallback_auto: Some(config.remote_fallback_enabled()),
    }
}
