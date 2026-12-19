#![forbid(unsafe_code)]

#[path = "common/context_composition.rs"]
mod context_composition;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

#[test]
fn kordox_ctx_direct_mode_keeps_unowned_files() -> TestResult {
    context_composition::check("direct_ownership")
}

#[test]
fn kordox_ctx_swap_after_materialize_aborts() -> TestResult {
    context_composition::check("mismatched_identity")
}

#[test]
fn kordox_ctx_materialization_is_not_harvested() -> TestResult {
    context_composition::check("staged_boundary")
}

#[tokio::test]
async fn kordox_verify_toml_still_flagged() -> TestResult {
    let lab = Lab::start(Scenario::Risks).await?;
    lab.until(settled).await?;
    let rows = lab.db.card_worktrees(&lab.run).await?;
    let findings = lab
        .db
        .harvest_findings(&rows.first().ok_or("missing card")?.id)
        .await?;
    assert!(findings.iter().any(
        |finding| finding.path.as_deref() == Some(".kordox/verify.toml")
            && finding.check_id == "ci_lockfile"
    ));
    lab.engine.shutdown().await;
    Ok(())
}

#[test]
fn kordox_ctx_link_aborts_harvest() -> TestResult {
    context_composition::check("linked_context")
}

use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
    time::Duration,
};

use arr_kernel::{
    aliases::model::AliasConfig,
    approval::guard::desktop_owner,
    ipc::dto::*,
    kernel::KernelBuilder,
    orchestrator::{workflow::*, OrchestratorEngine},
    paths::AppPaths,
    runner,
    runs::RunService,
    sandbox::harvest_gate,
    storage::{
        repo::{approval_audit::AuditFilter, card_worktrees::State, decisions::DecisionActor},
        Storage,
    },
};
use arr_kernel_api::{
    exec::*, isolation::*, AppError, ErrorCode, Hook, HookCtx, HookOutcome, HookPoint,
    KernelModule, ModuleManifest, Registrar,
};
use arr_types::{harvest::GATES_HOOK, runner::contract::ProgramKind};
use async_trait::async_trait;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

fn fixture_storage(paths: &AppPaths) -> TestResult<Storage> {
    let db = Storage::init(paths)?;
    let mut caps = ExeCaps::default();
    caps.headless_edit.declared = Some(true);
    caps.headless_edit.verified = Some(arr_types::VerifiedBy {
        via: "probe:local".into(),
        at: 1,
        probe_version: ExeCaps::PROBE_VERSION,
    });
    caps.sandbox.declared = Some(arr_types::SandboxCap::Native {
        name: "workspace-write".into(),
        flags: vec!["--sandbox".into(), "workspace-write".into()],
    });
    caps.sandbox.verified = caps.headless_edit.verified.clone();
    rusqlite::Connection::open(&paths.db_path)?.execute(
        "INSERT INTO exe_caps(executable_id,device_id,caps_json,probe_version,verified_via,verified_at)
         VALUES ('codex','local',?1,?2,'probe:local',1)",
        rusqlite::params![serde_json::to_string(&caps)?, ExeCaps::PROBE_VERSION],
    )?;
    Ok(db)
}

const SECRET_FILE: &str = "credentials/zz.txt";
const WORKFLOW_LIMIT: Duration = Duration::from_secs(45);

#[derive(Clone, Copy, PartialEq, Eq)]
enum Scenario {
    Clean,
    Metadata,
    CommonHead { during_harvest: bool },
    Modules,
    Gitlink,
    EscapingLink,
    DiskLink,
    CrossCardLinks,
    CrossCardCase,
    CredentialCollisions,
    Risks,
    RemoteRisk,
}

fn failed() -> AppError {
    AppError::new(ErrorCode::SandboxViolation, "Harvest test fixture failed")
}

fn git(root: &Path, index: Option<&Path>, args: &[&str]) -> Result<Vec<u8>, AppError> {
    let mut cmd = Command::new("git");
    cmd.current_dir(root);
    for (key, _) in std::env::vars_os()
        .filter(|(key, _)| key.to_string_lossy().to_uppercase().starts_with("GIT_"))
    {
        cmd.env_remove(key);
    }
    if let Some(index) = index {
        cmd.env("GIT_INDEX_FILE", index);
    }
    let hooks = if cfg!(windows) {
        "core.hooksPath=NUL"
    } else {
        "core.hooksPath=/dev/null"
    };
    let output = cmd
        .args([
            "-c",
            hooks,
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@localhost",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "core.autocrlf=false",
        ])
        .args(args)
        .output()
        .map_err(|_| failed())?;
    if !output.status.success() {
        eprintln!(
            "Fixture Git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        return Err(failed());
    }
    Ok(output.stdout)
}

fn oid(bytes: Vec<u8>) -> Result<String, AppError> {
    String::from_utf8(bytes)
        .map(|value| value.trim_end().to_owned())
        .map_err(|_| failed())
}

fn provider_token() -> String {
    ["AK", "IA", "ABCDEFGHIJKLMNOP"].concat()
}
fn entropy_token() -> String {
    ["Q8fXzM1h", "YtJs5LUv", "b2cWdZp6", "T0nGk7ER"].concat()
}

#[derive(Clone)]
struct Fixture {
    project: PathBuf,
    scenario: Scenario,
    writers: Option<Arc<tokio::sync::Barrier>>,
    first_hold: Option<(
        Arc<tokio::sync::Notify>,
        Arc<tokio::sync::Notify>,
        Arc<std::sync::atomic::AtomicBool>,
    )>,
}

#[async_trait]
impl ProcessLauncher for Fixture {
    fn resolve_program(&self, program: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
        if program == Path::new("git") {
            fake_exec::fixtures(None)
                .process()?
                .resolve_program(program)
        } else {
            Ok((program.to_owned(), ProgramKind::Other))
        }
    }

    async fn spawn(&self, spec: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
        if spec.program.file_stem().is_some_and(|stem| stem == "git") {
            return fake_exec::fixtures(None).process()?.spawn(spec).await;
        }
        if spec.cwd.join(".git").is_file() {
            self.edit(&spec.cwd)?;
            if let Some((started, release, armed)) = &self.first_hold {
                if armed.swap(false, std::sync::atomic::Ordering::SeqCst) {
                    started.notify_one();
                    // The test controller owns the deadline. An independent
                    // timer here could let A finish before B has harvested.
                    release.notified().await;
                }
            }
            if let Some(writers) = &self.writers {
                tokio::time::timeout(Duration::from_secs(20), writers.wait())
                    .await
                    .map_err(|_| {
                        AppError::new(
                            ErrorCode::SandboxViolation,
                            "Harvest fixture timed out waiting for the second writer checkout",
                        )
                    })?;
            }
        }
        fake_exec::FakeProcessLauncher::default().spawn(spec).await
    }

    fn open_pipes(&self, _spec: PipeSpec) -> Result<ProcessPipes, AppError> {
        Err(failed())
    }
}

impl Fixture {
    fn edit(&self, checkout: &Path) -> Result<(), AppError> {
        let write = |path: &Path, contents: &[u8]| fs::write(path, contents).map_err(|_| failed());
        match self.scenario {
            Scenario::Metadata => {
                write(
                    &self.project.join(".git/hooks/pre-commit"),
                    b"modified fixture hook\n",
                )?;
                let config = self.project.join(".git/config");
                git(
                    &self.project,
                    None,
                    &[
                        "config",
                        "--file",
                        config.to_str().ok_or_else(failed)?,
                        "core.hooksPath",
                        "fixture-only",
                    ],
                )?;
                let gitdir = fs::read_to_string(checkout.join(".git")).map_err(|_| failed())?;
                let gitdir = gitdir
                    .trim_end()
                    .strip_prefix("gitdir: ")
                    .ok_or_else(failed)?;
                write(&Path::new(gitdir).join("fixture-added"), b"metadata")?;
                git(checkout, None, &["branch", "-f", "user-branch", "HEAD"])?;
                git(
                    checkout,
                    None,
                    &["update-index", "--chmod=+x", "--", "source.txt"],
                )?;
                write(&self.project.join(".git/refs/heads/main"), b"broken ref\n")?;
                write(
                    &self.project.join(".git/refs/heads/invalid"),
                    b"not an oid\n",
                )?;
                write(
                    &self.project.join(".git/packed-refs"),
                    b"corrupt packed refs\n",
                )?;
            }
            Scenario::CommonHead {
                during_harvest: false,
            } => write(
                &self.project.join(".git/HEAD"),
                b"ref: refs/heads/user-branch\n",
            )?,
            Scenario::Modules => write(&checkout.join(".gitmodules"), b"# test fixture\n")?,
            Scenario::Risks => {
                write(
                    &checkout.join("source.txt"),
                    "plain contents\n".repeat(6_000).as_bytes(),
                )?;
                fs::create_dir(checkout.join("credentials")).map_err(|_| failed())?;
                write(
                    &checkout.join(SECRET_FILE),
                    format!("{}\n{}\n", provider_token(), entropy_token()).as_bytes(),
                )?;
                write(&checkout.join("ignored.txt"), b"ignored")?;
                for name in [
                    ".github/workflows/ci.yml",
                    ".kordox/verify.toml",
                    "Cargo.lock",
                ] {
                    let path = checkout.join(name);
                    fs::create_dir_all(path.parent().ok_or_else(failed)?).map_err(|_| failed())?;
                    write(&path, b"# fixture\n")?;
                }
            }
            Scenario::Clean => write(&checkout.join("source.txt"), b"changed\n")?,
            Scenario::CrossCardCase => {
                let (dir, file) = if checkout
                    .file_name()
                    .is_some_and(|name| name.to_string_lossy().starts_with("TC-01-"))
                {
                    ("Dir", "file.txt")
                } else {
                    ("dir", "other.txt")
                };
                let dir = checkout.join(dir);
                fs::create_dir(&dir).map_err(|_| failed())?;
                write(&dir.join(file), b"independently safe fixture\n")?;
            }
            Scenario::DiskLink => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::symlink;
                    fs::create_dir(checkout.join("d")).map_err(|_| failed())?;
                    symlink("..", checkout.join("d/pivot")).map_err(|_| failed())?;
                    symlink("d/pivot/../outside", checkout.join("escape")).map_err(|_| failed())?;
                }
                #[cfg(windows)]
                {
                    let status = Command::new("cmd")
                        .args(["/C", "mklink", "/J", "escape"])
                        .arg(&self.project)
                        .current_dir(checkout)
                        .output()
                        .map_err(|_| failed())?;
                    if !status.status.success() {
                        return Err(failed());
                    }
                }
            }
            _ => (),
        }
        Ok(())
    }
}

#[async_trait]
impl IsolationProvider for Fixture {
    async fn provision_card_worktree(
        &self,
        _: &dyn ProcessLauncher,
        req: &ProvisionCard,
    ) -> Result<ProvisionedCard, AppError> {
        let card = &req.checkout;
        git(
            &card.project,
            None,
            &[
                "worktree",
                "add",
                "--detach",
                card.path.to_str().ok_or_else(failed)?,
                &card.base_sha,
            ],
        )?;
        Ok(ProvisionedCard {
            base_sha: card.base_sha.clone(),
            notice: None,
        })
    }

    async fn harvest_card_worktree(
        &self,
        _: &dyn ProcessLauncher,
        card: &CardCheckout,
    ) -> Result<CardHarvest, AppError> {
        let temp = tempfile::tempdir().map_err(|_| failed())?;
        let index_path = temp.path().join("index");
        let index = Some(index_path.as_path());
        git(&card.path, index, &["read-tree", &card.base_sha])?;
        git(&card.path, index, &["add", "-A", "--", "."])?;
        if self.scenario == Scenario::Gitlink {
            git(
                &card.path,
                index,
                &[
                    "update-index",
                    "--add",
                    "--cacheinfo",
                    &format!("160000,{},subproject", card.base_sha),
                ],
            )?;
        }
        if self.scenario == Scenario::CredentialCollisions {
            // Build colliding Git entries without relying on a case-sensitive checkout.
            let blob = oid(git(&card.path, index, &["rev-parse", "HEAD:source.txt"])?)?;
            for path in [
                "a".repeat(64),
                "A".repeat(64),
                "notes/Api%5fkey%3dfixture-value.txt".into(),
                "notes/api%5fkey%3dfixture-value.txt".into(),
                "credentials/Left.txt".into(),
                "credentials/left.txt".into(),
                format!(
                    "cache/{}%2F{}%2F{}.txt",
                    &entropy_token()[..10],
                    &entropy_token()[10..20],
                    &entropy_token()[20..]
                ),
                format!(
                    "cache/{}%2F{}%2F{}.txt",
                    &entropy_token()[..10].to_ascii_lowercase(),
                    &entropy_token()[10..20],
                    &entropy_token()[20..]
                ),
                format!(
                    "double/{}%252F{}%252F{}.txt",
                    &entropy_token()[..10],
                    &entropy_token()[10..20],
                    &entropy_token()[20..]
                ),
                format!(
                    "double/{}%252F{}%252F{}.txt",
                    &entropy_token()[..10].to_ascii_lowercase(),
                    &entropy_token()[10..20],
                    &entropy_token()[20..]
                ),
            ] {
                git(
                    &card.path,
                    index,
                    &[
                        "-c",
                        "core.ignoreCase=false",
                        "update-index",
                        "--add",
                        "--cacheinfo",
                        &format!("100644,{blob},{path}"),
                    ],
                )?;
            }
        }
        if matches!(
            self.scenario,
            Scenario::EscapingLink | Scenario::Risks | Scenario::CrossCardLinks
        ) {
            let target = temp.path().join("target");
            let (link, value) = match self.scenario {
                Scenario::EscapingLink => ("link", "../outside"),
                Scenario::CrossCardLinks
                    if card
                        .path
                        .file_name()
                        .is_some_and(|name| name.to_string_lossy().starts_with("TC-01-")) =>
                {
                    ("escape", "d/pivot/../outside")
                }
                Scenario::CrossCardLinks => ("d/pivot", ".."),
                _ => ("link", "source.txt"),
            };
            fs::write(&target, value).map_err(|_| failed())?;
            let blob = oid(git(
                &card.path,
                index,
                &[
                    "hash-object",
                    "-w",
                    "--",
                    target.to_str().ok_or_else(failed)?,
                ],
            )?)?;
            git(
                &card.path,
                index,
                &[
                    "update-index",
                    "--add",
                    "--cacheinfo",
                    &format!("120000,{blob},{link}"),
                ],
            )?;
        }
        let tree = oid(git(&card.path, index, &["write-tree"])?)?;
        let sha = oid(git(
            &card.path,
            index,
            &[
                "commit-tree",
                &tree,
                "-p",
                &card.base_sha,
                "-m",
                "Harvest fixture",
            ],
        )?)?;
        git(
            &card.path,
            None,
            &["update-ref", &card.harvest_ref, &sha, ""],
        )?;
        let diff = git(
            &card.path,
            None,
            &[
                "diff",
                "--binary",
                &format!("{}..{sha}", card.base_sha),
                "--",
            ],
        )?;
        if self.scenario
            == (Scenario::CommonHead {
                during_harvest: true,
            })
        {
            let detached = git(&self.project, None, &["rev-parse", "user-branch"])?;
            fs::write(self.project.join(".git/HEAD"), detached).map_err(|_| failed())?;
        }
        Ok(CardHarvest {
            sha,
            diff,
            name_status: Vec::new(),
        })
    }

    async fn merge_to_run(&self, _: &dyn ProcessLauncher, req: &RunMerge) -> Result<(), AppError> {
        git(
            &req.checkout,
            None,
            &["cherry-pick", "-x", &req.harvest_sha],
        )?;
        Ok(())
    }

    async fn discard_or_retain(
        &self,
        _: &dyn ProcessLauncher,
        card: &CardCheckout,
        retain: bool,
    ) -> Result<(), AppError> {
        if !retain {
            git(
                &card.project,
                None,
                &[
                    "worktree",
                    "remove",
                    "--force",
                    card.path.to_str().ok_or_else(failed)?,
                ],
            )?;
        }
        Ok(())
    }

    async fn reconcile_orphans(
        &self,
        _: &dyn ProcessLauncher,
        _: &OrphanScan,
    ) -> Result<Vec<PathBuf>, AppError> {
        Ok(Vec::new())
    }
}

#[async_trait]
impl Hook for Fixture {
    fn id(&self) -> &'static str {
        GATES_HOOK
    }

    async fn call(&self, _: &mut HookCtx<'_>) -> Result<HookOutcome, AppError> {
        // Exercise the kernel/module boundary without making arr-kernel depend on L3.
        // The production scanner's pattern/entropy tests live in arr-mod-gates.
        harvest_gate::with_scan_input(|input| {
            if self.scenario == Scenario::RemoteRisk {
                let token = provider_token();
                assert_eq!(input.write_scope, ["source.txt"]);
                assert!(String::from_utf8_lossy(&input.patch).contains(&format!("+{token}")));
                return HookOutcome::Amend(json!({"harvestFindings":[
                    {"checkId":"secret", "path":"source.txt", "line":1,
                     "fingerprint":hex::encode(Sha256::digest(token.as_bytes()))}
                ]}));
            }
            assert!(input.patch.len() > 64 * 1024);
            assert_eq!(input.write_scope, ["source.txt"]);
            assert!(input
                .changes
                .iter()
                .any(|change| change.path == "link" && change.symlink));
            assert!(!input
                .changes
                .iter()
                .any(|change| change.path == "ignored.txt"));
            let mut risks = vec![json!({"checkId":"symlink","path":"link"})];
            risks.extend(
                input
                    .changes
                    .iter()
                    .filter(|change| !input.write_scope.contains(&change.path))
                    .map(|change| json!({"checkId":"write_scope","path":change.path})),
            );
            for path in [
                ".github/workflows/ci.yml",
                "Cargo.lock",
                ".kordox/verify.toml",
            ] {
                assert!(input.changes.iter().any(|change| change.path == path));
                risks.push(json!({"checkId":"ci_lockfile","path":path}));
            }
            for (line, token) in [(1, provider_token()), (2, entropy_token())] {
                assert!(String::from_utf8_lossy(&input.patch).contains(&format!("+{token}")));
                risks.push(json!({"checkId":"secret","path":SECRET_FILE,"line":line,
                    "fingerprint":hex::encode(Sha256::digest(token.as_bytes()))}));
            }
            HookOutcome::Amend(json!({"harvestFindings": risks}))
        })
        .ok_or_else(failed)
    }
}

impl KernelModule for Fixture {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "harvest-fixture",
            version: "1",
            api: arr_kernel_api::API_REQ,
            requires: &[],
            provides: &[CAP_PROCESS, CAP_DRIVERS, CAP_ISOLATION],
        }
    }

    fn register(&self, r: &mut dyn Registrar) -> Result<(), AppError> {
        let launcher: Arc<dyn ProcessLauncher> = Arc::new(self.clone());
        let drivers: Arc<dyn DriverRegistry> = Arc::new(fake_exec::FakeDriverRegistry);
        let isolation: Arc<dyn IsolationProvider> = Arc::new(self.clone());
        r.provide_typed(CAP_PROCESS, Arc::new(launcher))?;
        r.provide_typed(CAP_DRIVERS, Arc::new(drivers))?;
        r.provide_typed(CAP_ISOLATION, Arc::new(isolation))?;
        if matches!(self.scenario, Scenario::Risks | Scenario::RemoteRisk) {
            r.hook(
                HookPoint::AfterHarvest,
                0,
                Duration::from_secs(5),
                Arc::new(self.clone()),
            );
        }
        Ok(())
    }
}

struct Lab {
    paths: AppPaths,
    project: PathBuf,
    db: Storage,
    engine: OrchestratorEngine,
    aliases: Arc<AliasConfig>,
    changes: tokio::sync::watch::Receiver<()>,
    run: String,
    old_branch: Vec<u8>,
    main_oid: Vec<u8>,
    common_head: Vec<u8>,
    packed_refs: Option<Vec<u8>>,
    config: Vec<u8>,
    remote: Option<Arc<arr_kernel::transport::LanNodeTransport>>,
    _node: Option<tokio::process::Child>,
    _temp: tempfile::TempDir,
}

impl Lab {
    async fn start(scenario: Scenario) -> TestResult<Self> {
        let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
        fs::create_dir_all(&scratch)?;
        let temp = tempfile::tempdir_in(scratch)?;
        let root = dunce::canonicalize(temp.path())?;
        let project = root.join("project");
        fs::create_dir(&project)?;
        git(&project, None, &["init", "-b", "main"])?;
        git(
            &project,
            None,
            &["config", "--local", "core.autocrlf", "false"],
        )?;
        fs::write(project.join("source.txt"), "base\n")?;
        fs::write(project.join(".gitignore"), "ignored.txt\n")?;
        fs::write(
            project.join(".gitattributes"),
            format!("{SECRET_FILE} -diff\n"),
        )?;
        git(&project, None, &["add", "."])?;
        git(&project, None, &["commit", "-m", "Base fixture"])?;
        git(&project, None, &["branch", "user-branch"])?;
        let old_branch = git(&project, None, &["rev-parse", "user-branch"])?;
        git(
            &project,
            None,
            &["commit", "--allow-empty", "-m", "Advance main"],
        )?;
        let main_oid = git(&project, None, &["rev-parse", "refs/heads/main"])?;
        let common_head = fs::read(project.join(".git/HEAD"))?;
        if scenario == Scenario::Gitlink {
            git(&project, None, &["config", "diff.ignoreSubmodules", "all"])?;
        }
        if scenario == Scenario::Metadata {
            git(&project, None, &["pack-refs", "--all"])?;
            fs::write(project.join(".git/refs/heads/main"), &main_oid)?;
        }
        let packed_refs = (scenario == Scenario::Metadata)
            .then(|| fs::read(project.join(".git/packed-refs")))
            .transpose()?;
        fs::write(
            project.join(".git/hooks/pre-commit"),
            "original fixture hook\n",
        )?;
        let config = fs::read(project.join(".git/config"))?;
        let paths = AppPaths {
            data_dir: root.join("data"),
            db_path: root.join("data/test.db"),
            log_dir: root.join("logs"),
            config_dir: root.join("config"),
            aliases_path: root.join("aliases.json"),
            temp_dir: root.join("temp"),
            sandbox_work_dir: root.join("data/sandbox-work"),
        };
        let db = fixture_storage(&paths)?;
        let project_id = db
            .create_project(
                "Harvest fixtures".into(),
                project.to_string_lossy().into_owned(),
            )
            .await?
            .id;
        let session = db.create_session(&project_id, "Harvest".into()).await?.id;
        let kernel = KernelBuilder::new(db.clone())
            .with_module(Arc::new(Fixture {
                project: project.clone(),
                scenario,
                writers: (scenario == Scenario::CrossCardCase)
                    .then(|| Arc::new(tokio::sync::Barrier::new(2))),
                first_hold: None,
            }))
            .build()?;
        let mut runners =
            runner::local_with_exec(ExecServices::from_capabilities(kernel.capabilities()));
        let mut remote = None;
        let mut remote_device = None;
        let mut daemon = None;
        if scenario == Scenario::RemoteRisk {
            let (node, addr, fingerprint) = start_node(&root).await?;
            daemon = Some(node);
            let (registry, _, lan) = runners.with_devices(db.clone(), &paths.data_dir)?;
            runners = registry;
            let device = lan
                .pair_device(arr_kernel::devices::DevicePairLanReq {
                    address: addr,
                    fingerprint: Some(fingerprint),
                    pair_code: "654321".into(),
                })
                .await?;
            // Pairing declares the remote driver's capabilities but does not verify them.
            let conn = rusqlite::Connection::open(&paths.db_path)?;
            let proof = arr_types::VerifiedBy {
                via: format!("probe:remote:{}", device.id),
                at: 1,
                probe_version: ExeCaps::PROBE_VERSION,
            };
            let updated = conn.execute(
                "UPDATE exe_caps SET caps_json=json_set(caps_json,
                     '$.headlessEdit.verified',json(?1),'$.sandbox.verified',json(?1)),
                 probe_version=?2,verified_via=?3,verified_at=?4
                 WHERE executable_id='codex' AND device_id=?5",
                rusqlite::params![
                    serde_json::to_string(&proof)?,
                    proof.probe_version,
                    proof.via,
                    proof.at,
                    device.id,
                ],
            )?;
            assert_eq!(updated, 1, "missing paired codex capability row");
            remote = Some(lan);
            remote_device = Some(device.id);
            // Simulate a persisted legacy seed policy without exposing it as
            // an option for the caller of orch_start.
            conn.execute_batch(
                "CREATE TRIGGER legacy_seed_policy AFTER INSERT ON orchestration_runs BEGIN
                 UPDATE orchestration_runs SET isolation_json=json_set(isolation_json,'$.legacySeed',json('true'))
                 WHERE id=NEW.id; END;",
            )?;
        }
        let (changed, changes) = tokio::sync::watch::channel(());
        let engine = OrchestratorEngine::new(
            db.clone(),
            RunService::new(&paths, |_| {}).with_kernel(&kernel),
            runners,
        )
        .with_emitter(move |_| {
            changed.send_replace(());
        });
        let mut aliases: Value =
            serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
        aliases["executables"]["codex"]["enabled"] = json!(true);
        aliases["executables"]["codex"]["localEnabled"] = json!(true);
        aliases["executables"]["codex"]["command"] = json!(std::env::current_exe()?);
        let aliases = Arc::new(serde_json::from_value::<AliasConfig>(aliases)?);
        let mut spec = builtin_layout_design_template();
        spec.id = "harvest-fixture".into();
        spec.name = "Harvest fixture".into();
        spec.builtin = false;
        let downstream = spec
            .nodes
            .iter()
            .find(|node| node.id == "summarize")
            .cloned();
        spec.edges.clear();
        spec.gates.clear();
        spec.nodes.retain(|node| node.id == "executor");
        spec.nodes[0].binding = Some(NodeBinding {
            driver_id: Some("codex".into()),
            device_id: remote_device,
            ..Default::default()
        });
        if matches!(scenario, Scenario::CrossCardLinks | Scenario::CrossCardCase) {
            let mut other = spec.nodes[0].clone();
            other.id = "second-writer".into();
            spec.nodes.push(other);
            let mut downstream = downstream.ok_or("missing downstream node")?;
            downstream.binding = spec.nodes[0].binding.clone();
            spec.edges
                .extend(spec.nodes.iter().map(|node| WorkflowEdge {
                    id: format!("{}-to-summary", node.id),
                    from: node.id.clone(),
                    to: downstream.id.clone(),
                    condition: Some(WorkflowEdgeCondition::Always),
                    label: None,
                }));
            spec.nodes.push(downstream);
        }
        let spec = db.save_workflow_template(spec).await?;
        let mut request = OrchStartReq {
            budget: None,
            session_id: session,
            workflow_id: Some(spec.id),
            prompt: "Fixture write.".into(),
            refs: vec!["source.txt".into()],
            review: None,
            mode: RouteMode::Auto,
            pins: Default::default(),
            execution: ExecutionMode::Sandbox,
            write_isolation: None,
            isolation: None,
            confirm: None,
        };
        let run = match engine.start(aliases.clone(), request.clone()).await {
            Err(error)
                if scenario == Scenario::RemoteRisk
                    && error.code == ErrorCode::ConfirmationRequired =>
            {
                request.confirm = Some(serde_json::from_value(
                    error.detail.ok_or("missing placement challenge")?,
                )?);
                engine.start(aliases.clone(), request).await?
            }
            result => result?,
        }
        .run_id;
        Ok(Self {
            _temp: temp,
            paths,
            project,
            db,
            engine,
            aliases,
            changes,
            run,
            old_branch,
            main_oid,
            common_head,
            packed_refs,
            config,
            remote,
            _node: daemon,
        })
    }

    async fn until(
        &self,
        predicate: impl Fn(&OrchestrationRunView) -> bool,
    ) -> TestResult<OrchestrationRunView> {
        self.until_checkpoint("workflow settlement", predicate)
            .await
    }

    async fn until_checkpoint(
        &self,
        checkpoint: &str,
        predicate: impl Fn(&OrchestrationRunView) -> bool,
    ) -> TestResult<OrchestrationRunView> {
        wait_for_workflow(
            &self.db,
            self.changes.clone(),
            &self.run,
            checkpoint,
            predicate,
        )
        .await
    }
}

async fn wait_for_workflow(
    db: &Storage,
    mut changes: tokio::sync::watch::Receiver<()>,
    run: &str,
    checkpoint: &str,
    predicate: impl Fn(&OrchestrationRunView) -> bool,
) -> TestResult<OrchestrationRunView> {
    let result = tokio::time::timeout(WORKFLOW_LIMIT, async {
        loop {
            // Arm the watcher before reading the durable view; don't race
            // a notification between inspecting it and going to sleep.
            changes.borrow_and_update();
            let view = db.get_run_view(run).await?;
            if predicate(&view) {
                return Ok::<_, AppError>(view);
            }
            changes.changed().await.map_err(|_| failed())?;
        }
    })
    .await;
    match result {
        Ok(view) => Ok(view?),
        Err(error) => Err(format!(
            "{checkpoint}: {error}: {}",
            serde_json::to_string(&db.get_run_view(run).await?)?
        )
        .into()),
    }
}

async fn start_node(root: &Path) -> TestResult<(tokio::process::Child, String, String)> {
    use std::process::Stdio;
    use tokio::{
        io::{AsyncBufReadExt, BufReader},
        process::Command,
    };

    let target = context_composition::nested_target::directory()?;
    let exe = std::env::consts::EXE_SUFFIX;
    let node = target.join("debug").join(format!("asnode{exe}"));
    {
        let status = Command::new(env!("CARGO"))
            .args(["build", "--locked", "--offline", "-p", "asnode"])
            .env("CARGO_TARGET_DIR", &target)
            .arg("--target-dir")
            .arg(&target)
            .status()
            .await?;
        assert!(status.success(), "Could not build the CNP fixture node");
    }
    let driver = root.join(format!("fixture-cli{exe}"));
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tools/fake-cli/src/main.rs");
    let status = Command::new("rustc")
        .args(["--edition=2021", "--crate-name", "fake_cli"])
        .arg(src)
        .arg("-o")
        .arg(&driver)
        .status()
        .await?;
    assert!(status.success());
    let work = root.join("node");
    let scenario = root.join("remote-scenario");
    fs::create_dir(&work)?;
    fs::create_dir(&scenario)?;
    fs::write(
        work.join("drivers.json"),
        serde_json::to_vec(&json!({
            "codex": {"command":driver,"listModelsArgs":["--list-models"]}
        }))?,
    )?;
    fs::write(
        scenario.join("codex.1.jsonl"),
        include_str!("../../../src-tauri/tests/fixtures/orch_scripts/codex.jsonl"),
    )?;
    fs::write(
        scenario.join("codex.1.ops"),
        "write\tsource.txt\tpayload.txt\n",
    )?;
    fs::write(
        scenario.join("payload.txt"),
        format!("{}\n", provider_token()),
    )?;
    let mut node_cmd = Command::new(node);
    #[cfg(target_os = "macos")]
    if let Some(path) = std::env::var_os("PATH") {
        // GitHub macos-latest puts Homebrew's symlinked git ahead of /usr/bin/git.
        let mut dirs = vec![PathBuf::from("/usr/bin")];
        dirs.extend(std::env::split_paths(&path));
        node_cmd.env("PATH", std::env::join_paths(dirs)?);
    }
    let mut child = node_cmd
        .args([
            "--listen",
            "127.0.0.1:0",
            "--pair-code",
            "654321",
            "--work-root",
        ])
        .arg(work)
        .env("ARR_FAKE_SCENARIO", scenario)
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let mut ready = String::new();
    let stdout = child.stdout.take().ok_or("missing node stdout")?;
    tokio::time::timeout(
        Duration::from_secs(30),
        BufReader::new(stdout).read_line(&mut ready),
    )
    .await
    .map_err(|error| format!("CNP fixture node did not announce its listener: {error}"))??;
    let fields: Vec<_> = ready.split_whitespace().collect();
    let ["CNP_LISTEN", addr, fingerprint] = fields.as_slice() else {
        return Err("fixture node did not start".into());
    };
    Ok((child, (*addr).into(), (*fingerprint).into()))
}

fn settled(view: &OrchestrationRunView) -> bool {
    matches!(
        view.state,
        OrchestrationState::AwaitingDecision
            | OrchestrationState::Completed
            | OrchestrationState::Failed
    )
}

fn accept(view: &OrchestrationRunView) -> TestResult<OrchDecideReq> {
    let decision = view
        .decisions
        .iter()
        .find(|d| d.state == DecisionState::Pending)
        .ok_or("pending decision")?;
    Ok(OrchDecideReq {
        run_id: view.id.clone(),
        decision_id: decision.id.clone(),
        rev: decision.rev,
        choice: DecisionChoiceKind::AcceptFindings,
        request_id: arr_kernel::ids::new_id(),
        options: None,
        note: None,
        confirm: None,
    })
}

#[test]
fn path_integrity_is_platform_independent() {
    let findings = harvest_gate::check_paths([
        "../outside",
        "/absolute",
        "C:/absolute",
        "dir/CON.txt",
        "PRN",
        "nested/AUX.dat",
        "NUL",
        "com9.bin",
        "lpt1.log",
        "Case/left",
        "case/right",
        "nested/.GiT/config",
    ]);
    assert_eq!(
        findings
            .iter()
            .filter(|f| f.check_id == "path_integrity")
            .count(),
        10
    );
    assert!(findings.iter().any(|f| f.check_id == "git_integrity"));
    assert!(findings.iter().all(|f| f.class == "integrity"));
}

#[tokio::test]
async fn git_integrity_cannot_be_accepted_without_the_risk_module() -> TestResult {
    for (scenario, check) in [
        (Scenario::Metadata, "git_integrity"),
        (Scenario::Modules, "git_integrity"),
        (Scenario::Gitlink, "git_integrity"),
        (Scenario::EscapingLink, "symlink"),
        #[cfg(any(unix, windows))]
        (Scenario::DiskLink, "symlink"),
    ] {
        let lab = Lab::start(scenario).await?;
        let view = lab.until(settled).await?;
        let req = accept(&view)?;
        let pending = view
            .decisions
            .iter()
            .find(|d| d.state == DecisionState::Pending)
            .ok_or("no pending decision")?;
        assert_eq!(pending.kind, DecisionKind::StepFailure);
        assert!(!pending
            .options
            .iter()
            .any(|o| o.choice == DecisionChoiceKind::AcceptFindings));
        let rows = lab.db.card_worktrees(&lab.run).await?;
        assert!(!rows.is_empty(), "{}", serde_json::to_string(&view)?);
        assert_eq!(rows[0].state, State::Failed);
        let findings = lab.db.harvest_findings(&rows[0].id).await?;
        assert!(findings
            .iter()
            .any(|f| f.check_id == check && f.class == "integrity"));
        let audit = lab
            .db
            .list_approval_audit(AuditFilter::default(), None, 50)
            .await?;
        assert!(
            audit
                .iter()
                .any(|row| row.entry.action == "harvest.integrity"
                    && row.entry.outcome == "forbidden")
        );
        let error = lab
            .engine
            .decide_as(desktop_owner(), Some(lab.aliases.clone()), req.clone())
            .await
            .err()
            .ok_or("integrity accepted")?;
        assert_eq!(error.code, ErrorCode::GuardForbidden);
        let error = lab
            .db
            .resolve_decision(
                &req.decision_id,
                req.rev,
                req.choice,
                None,
                None,
                DecisionActor::User,
            )
            .await
            .err()
            .ok_or("unguarded acceptance succeeded")?;
        assert_eq!(error.code, ErrorCode::GuardForbidden);
        let db = rusqlite::Connection::open(&lab.paths.db_path)?;
        assert!(db
            .execute(
                "UPDATE harvest_findings SET resolution='accepted' WHERE card_worktree_id=?1",
                [&rows[0].id]
            )
            .is_err());
        if scenario == Scenario::Metadata {
            assert_eq!(fs::read(lab.project.join(".git/config"))?, lab.config);
            assert_eq!(
                fs::read(lab.project.join(".git/hooks/pre-commit"))?,
                b"original fixture hook\n"
            );
            assert_eq!(
                git(&lab.project, None, &["rev-parse", "user-branch"])?,
                lab.old_branch
            );
            assert!(findings
                .iter()
                .any(|f| f.path.as_deref() == Some("linked/fixture-added")
                    && f.resolution == "auto_restored"));
            assert!(findings.iter().any(|f| f.check_id == "git_integrity"
                && f.path.as_deref() == Some("linked/index")
                && f.detail == json!({"reason": "metadata_changed"})
                && f.resolution == "auto_restored"));
            assert!(git(
                Path::new(&rows[0].path),
                None,
                &["ls-files", "--stage", "--", "source.txt"],
            )?
            .starts_with(b"100644 "));
            assert!(findings.iter().all(|f| f.resolution == "auto_restored"));
            for path in [
                "common/refs/heads/main",
                "common/refs/heads/invalid",
                "common/packed-refs",
            ] {
                assert!(findings.iter().any(|f| f.path.as_deref() == Some(path)));
            }
            assert!(!lab.project.join(".git/refs/heads/invalid").exists());
            assert_eq!(
                git(&lab.project, None, &["rev-parse", "refs/heads/main"])?,
                lab.main_oid
            );
            assert_eq!(
                fs::read(lab.project.join(".git/refs/heads/main"))?,
                lab.main_oid
            );
            assert_eq!(
                fs::read(lab.project.join(".git/packed-refs"))?,
                lab.packed_refs
                    .as_deref()
                    .ok_or("missing original packed refs")?
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn main_git_head_is_protected_from_linked_cards() -> TestResult {
    for during_harvest in [false, true] {
        let lab = Lab::start(Scenario::CommonHead { during_harvest }).await?;
        let view = lab.until(settled).await?;
        assert_eq!(view.state, OrchestrationState::AwaitingDecision);
        assert_eq!(
            view.decisions.last().map(|d| d.kind),
            Some(DecisionKind::StepFailure)
        );
        let rows = lab.db.card_worktrees(&lab.run).await?;
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert!(Path::new(&row.path).join(".git").is_file());
        assert_eq!(row.state, State::Failed);
        assert!(row.harvest_sha.is_none());
        let findings = lab.db.harvest_findings(&row.id).await?;
        assert_eq!(findings.len(), 1);
        let finding = &findings[0];
        assert_eq!(finding.check_id, "git_integrity");
        assert_eq!(finding.path.as_deref(), Some("common/HEAD"));
        assert_eq!(finding.resolution, "auto_restored");
        assert_eq!(fs::read(lab.project.join(".git/HEAD"))?, lab.common_head);
        assert_eq!(
            git(&lab.project, None, &["rev-parse", "HEAD"])?,
            lab.main_oid
        );
        let audit = lab
            .db
            .list_approval_audit(AuditFilter::default(), None, 50)
            .await?;
        assert!(audit
            .iter()
            .any(|row| row.entry.action == "harvest.integrity"
                && row.entry.outcome == "forbidden"
                && row.entry.detail["path"] == "common/HEAD"
                && row.entry.detail["fingerprint"] == finding.fingerprint
                && row.entry.detail["resolution"] == "auto_restored"));
        lab.engine.shutdown().await;
    }
    Ok(())
}

#[tokio::test]
async fn collision_findings_do_not_persist_credential_paths() -> TestResult {
    let lab = Lab::start(Scenario::CredentialCollisions).await?;
    let view = lab.until(settled).await?;
    assert_eq!(view.state, OrchestrationState::AwaitingDecision);
    let rows = lab.db.card_worktrees(&lab.run).await?;
    assert_eq!(rows[0].state, State::Failed);
    let findings = lab.db.harvest_findings(&rows[0].id).await?;
    assert_eq!(findings.len(), 5);
    let audit = lab
        .db
        .list_approval_audit(AuditFilter::default(), None, 50)
        .await?;
    for finding in findings {
        assert_eq!(finding.check_id, "path_integrity");
        assert_eq!(finding.path.as_deref(), Some("<redacted path>"));
        assert_eq!(
            finding.detail,
            json!({"reason":"case_collision","otherPath":"<redacted path>"})
        );
        assert!(audit
            .iter()
            .any(|row| row.entry.action == "harvest.integrity"
                && row.entry.outcome == "forbidden"
                && row.entry.detail["path"] == "<redacted path>"
                && row.entry.detail["fingerprint"] == finding.fingerprint));
    }
    assert_eq!(
        lab.db.verify_approval_audit_chain().await?.first_broken_seq,
        None
    );
    lab.engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn independently_safe_links_cannot_escape_after_integration() -> TestResult {
    let lab = Lab::start(Scenario::CrossCardLinks).await?;
    let view = lab.until(settled).await?;
    assert_eq!(
        view.state,
        OrchestrationState::AwaitingDecision,
        "{}",
        serde_json::to_string(&view)?
    );
    assert_eq!(
        view.decisions.last().map(|d| d.kind),
        Some(DecisionKind::StepFailure)
    );
    let rows = lab.db.card_worktrees(&lab.run).await?;
    assert_eq!(
        rows.iter()
            .filter(|r| r.state == State::MergedToRun)
            .count(),
        1
    );
    let blocked = rows
        .iter()
        .find(|r| r.state == State::Failed)
        .ok_or("missing blocked integration")?;
    assert!(lab
        .db
        .harvest_findings(&blocked.id)
        .await?
        .iter()
        .any(|f| f.class == "integrity"
            && f.check_id == "symlink"
            && f.path.as_deref() == Some("escape")));
    let checkout = lab.paths.data_dir.join("worktrees").join(&lab.run);
    let entries = git(&checkout, None, &["ls-tree", "-r", "HEAD"])?;
    let entries = String::from_utf8(entries)?;
    assert_ne!(entries.contains("\tescape"), entries.contains("\td/pivot"));
    assert!(!view.steps.iter().any(|step| step.kind == StepKind::Summary));
    lab.engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn independently_safe_case_prefixes_cannot_collide_after_integration() -> TestResult {
    let lab = Lab::start(Scenario::CrossCardCase).await?;
    let view = lab
        .until_checkpoint("two-writer case-prefix integration", settled)
        .await?;
    assert_eq!(view.state, OrchestrationState::AwaitingDecision);
    assert_eq!(
        view.decisions.last().map(|d| d.kind),
        Some(DecisionKind::StepFailure)
    );
    assert_eq!(view.error_code.as_deref(), Some("GUARD_FORBIDDEN"));
    let rows = lab.db.card_worktrees(&lab.run).await?;
    assert_eq!(rows.len(), 2);
    let merged = rows
        .iter()
        .find(|row| row.state == State::MergedToRun)
        .ok_or("missing first integration")?;
    let blocked = rows
        .iter()
        .find(|row| row.state == State::Failed)
        .ok_or("missing blocked integration")?;
    assert_eq!(merged.base_sha, blocked.base_sha);
    let mut paths = Vec::new();
    for row in [merged, blocked] {
        let sha = row
            .harvest_sha
            .as_deref()
            .ok_or("single-card harvest was blocked")?;
        let changed = oid(git(
            &lab.project,
            None,
            &["diff-tree", "--no-commit-id", "--name-only", "-r", sha],
        )?)?;
        assert!(harvest_gate::check_paths([changed.as_str()]).is_empty());
        paths.push(changed);
    }
    let findings = lab.db.harvest_findings(&blocked.id).await?;
    assert_eq!(findings.len(), 1);
    assert_eq!(findings[0].class, "integrity");
    assert_eq!(findings[0].check_id, "path_integrity");
    assert_eq!(findings[0].path.as_deref(), Some("dir"));
    assert_eq!(
        findings[0].detail,
        json!({"reason":"case_collision","otherPath":"Dir"})
    );
    let checkout = lab.paths.data_dir.join("worktrees").join(&lab.run);
    let run_ref = oid(git(&checkout, None, &["symbolic-ref", "HEAD"])?)?;
    let pre_collision = merged.integrity["runHead"]
        .as_str()
        .ok_or("missing integrated head")?;
    assert_eq!(
        oid(git(&lab.project, None, &["rev-parse", &run_ref])?)?,
        pre_collision
    );
    let entries = String::from_utf8(git(
        &checkout,
        None,
        &["ls-tree", "-r", "--name-only", "HEAD"],
    )?)?;
    assert!(entries.lines().any(|entry| entry == paths[0]));
    assert!(!entries.lines().any(|entry| entry == paths[1]));
    paths.sort();
    assert_eq!(paths, ["Dir/file.txt", "dir/other.txt"]);
    assert!(!view.steps.iter().any(|step| step.kind == StepKind::Summary));
    lab.engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn risks_pause_integration_until_exact_server_confirmation() -> TestResult {
    let lab = Lab::start(Scenario::Risks).await?;
    let view = lab.until(settled).await?;
    let mut req = accept(&view)?;
    let rows = lab.db.card_worktrees(&lab.run).await?;
    assert!(!rows.is_empty(), "{}", serde_json::to_string(&view)?);
    assert_eq!(rows[0].state, State::Harvested);
    let findings = lab.db.harvest_findings(&rows[0].id).await?;
    assert_eq!(findings.len(), 11);
    assert!(findings
        .iter()
        .all(|f| f.class == "risk" && f.resolution == "open"));
    let detail = serde_json::to_string(&findings)?;
    assert!(!detail.contains(&provider_token()) && !detail.contains(&entropy_token()));
    let error = lab
        .engine
        .decide_as(desktop_owner(), Some(lab.aliases.clone()), req.clone())
        .await
        .err()
        .ok_or("risk accepted without confirmation")?;
    assert_eq!(error.code, ErrorCode::ConfirmationRequired);
    let gate = error.detail.ok_or("missing confirmation preview")?;
    assert_eq!(gate["reason"], "harvest_findings");
    assert_eq!(gate["tier"], "t3");
    assert_eq!(
        gate["harvest"]["approvedOutOfScopePaths"],
        json!([
            ".github/workflows/ci.yml",
            ".kordox/verify.toml",
            "<redacted path>",
            "Cargo.lock",
            "link"
        ])
    );
    req.confirm = Some(serde_json::from_value(gate)?);
    let mut wrong = req.clone();
    wrong.confirm.as_mut().ok_or("missing gate")?.digest = "0".repeat(64);
    assert_eq!(
        lab.engine
            .decide_as(desktop_owner(), Some(lab.aliases.clone()), wrong)
            .await
            .err()
            .ok_or("stale gate accepted")?
            .code,
        ErrorCode::ConfirmDigestMismatch
    );
    lab.engine
        .decide_as(desktop_owner(), Some(lab.aliases.clone()), req.clone())
        .await?;
    lab.engine
        .decide_as(desktop_owner(), Some(lab.aliases.clone()), req)
        .await?;
    let done = lab.until(settled).await?;
    assert_eq!(
        done.state,
        OrchestrationState::Completed,
        "{}",
        serde_json::to_string(&done)?
    );
    assert_eq!(
        lab.db.card_worktrees(&lab.run).await?[0].state,
        State::MergedToRun
    );
    assert!(lab
        .db
        .harvest_findings(&rows[0].id)
        .await?
        .iter()
        .all(|f| f.resolution == "accepted"));
    let audit = lab
        .db
        .list_approval_audit(AuditFilter::default(), None, 50)
        .await?;
    let accepted = audit
        .iter()
        .find(|row| {
            row.entry.action == "harvest.findings_accepted" && row.entry.outcome == "succeeded"
        })
        .ok_or("missing acceptance audit")?;
    let detail = accepted.entry.detail.to_string();
    assert!(!detail.contains(&provider_token()) && !detail.contains(&entropy_token()));
    assert!(!detail.contains(SECRET_FILE));
    for token in [provider_token(), entropy_token()] {
        let fingerprint = hex::encode(Sha256::digest(token.as_bytes()));
        let projected = json!({"location":"<redacted path>", "fingerprint":fingerprint});
        assert!(findings
            .iter()
            .any(|row| row.check_id == "secret" && row.detail == projected));
        assert!(accepted.entry.detail["findings"]
            .as_array()
            .ok_or("missing audit findings")?
            .contains(&projected));
    }
    Ok(())
}

#[tokio::test]
async fn remote_bundle_is_scanned_on_the_controller_and_cannot_bypass_acceptance() -> TestResult {
    use arr_kernel::transport::Transport;

    let lab = Lab::start(Scenario::RemoteRisk).await?;
    let paused = lab
        .until_checkpoint("remote bundle harvest", settled)
        .await?;
    assert_eq!(
        paused.decisions.last().map(|d| d.kind),
        Some(DecisionKind::HarvestFindings),
        "{}",
        serde_json::to_string(&paused)?
    );
    let rows = lab.db.card_worktrees(&lab.run).await?;
    assert_eq!(rows[0].state, State::Harvested);
    let findings = lab.db.harvest_findings(&rows[0].id).await?;
    assert_eq!(findings.len(), 1);
    assert_eq!(findings[0].check_id, "secret");
    assert_eq!(findings[0].resolution, "open");
    let step = paused
        .steps
        .iter()
        .find(|step| step.kind == StepKind::Execution)
        .ok_or("missing execution step")?;
    let span = lab
        .db
        .get_span(step.span_id.as_deref().ok_or("missing execution span")?)
        .await?
        .ok_or("missing span")?;
    let remote_job_id = span.view.remote_job_id.ok_or("missing remote job")?;
    let remote = lab
        .remote
        .as_deref()
        .and_then(Transport::remote_ext)
        .ok_or("missing CNP transport")?;
    assert_eq!(
        remote
            .merge(arr_cnp::types::RemoteJobMergeReq {
                task_id: remote_job_id,
                confirmed: true
            })
            .await
            .err()
            .ok_or("CNP merge bypassed the gate")?
            .code,
        ErrorCode::GuardForbidden,
    );
    let mut req = accept(&paused)?;
    let err = lab
        .engine
        .decide_as(desktop_owner(), Some(lab.aliases.clone()), req.clone())
        .await
        .err()
        .ok_or("missing approval challenge")?;
    assert_eq!(err.code, ErrorCode::ConfirmationRequired);
    let gate = err.detail.ok_or("missing approval payload")?;
    assert_eq!(gate["tier"], "t2");
    req.confirm = Some(serde_json::from_value(gate)?);
    lab.engine
        .decide_as(desktop_owner(), Some(lab.aliases.clone()), req)
        .await?;
    let done = lab
        .until_checkpoint("approved remote bundle integration", settled)
        .await?;
    assert_eq!(
        done.state,
        OrchestrationState::Completed,
        "{}",
        serde_json::to_string(&done)?
    );
    assert_eq!(
        lab.db.harvest_findings(&rows[0].id).await?[0].resolution,
        "accepted"
    );
    assert_eq!(fs::read(lab.project.join("source.txt"))?, b"base\n");
    lab.engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn no_findings_integrates_without_a_decision() -> TestResult {
    let lab = Lab::start(Scenario::Clean).await?;
    let done = lab.until(settled).await?;
    assert_eq!(
        done.state,
        OrchestrationState::Completed,
        "{}",
        serde_json::to_string(&done)?
    );
    assert!(done.decisions.is_empty());
    assert_eq!(
        lab.db.card_worktrees(&lab.run).await?[0].state,
        State::MergedToRun
    );
    Ok(())
}

#[tokio::test]
async fn terminal_merge_rechecks_findings_even_for_a_reviewed_in_scope_attempt() -> TestResult {
    use arr_kernel::{projects::write_lock::ProjectWriteLock, sandbox::FilesystemSandboxStore};

    let lab = Lab::start(Scenario::Clean).await?;
    let done = lab.until(settled).await?;
    assert_eq!(done.state, OrchestrationState::Completed);
    let row = &lab.db.card_worktrees(&lab.run).await?[0];
    let selection = SandboxMergePreviewReq {
        run_id: lab.run.clone(),
        task_card_id: row.task_card_id.clone(),
        attempt: Some(row.attempt),
        target_worktree_id: None,
    };
    let store = FilesystemSandboxStore::new(&lab.paths).with_exec(fake_exec::fixtures(None));
    let preview = store
        .clone()
        .merge_preview(&lab.db, selection.clone())
        .await?;
    let req = SandboxMergeReq {
        run_id: selection.run_id.clone(),
        task_card_id: selection.task_card_id.clone(),
        attempt: selection.attempt,
        target_worktree_id: None,
        expected_outputs_digest: preview.outputs_digest,
        expected_target_head: preview.target_head,
        expected_target_state: preview.target_state,
        idempotency_key: arr_kernel::ids::new_id(),
        confirm: preview.confirm,
        approved_out_of_scope_paths: vec![],
        allow_remerge: false,
    };
    let conn = rusqlite::Connection::open(&lab.paths.db_path)?;
    let locks = ProjectWriteLock::default();
    let original_head = git(&lab.project, None, &["rev-parse", "HEAD"])?;
    for (check, class, resolution) in [
        ("secret", "risk", "open"),
        ("git_integrity", "integrity", "auto_restored"),
    ] {
        conn.execute(
            "INSERT INTO harvest_findings (id,card_worktree_id,check_id,class,path,fingerprint,resolution,created_at)
             VALUES (?1,?2,?3,?4,'source.txt',?5,?6,0)",
            rusqlite::params![check, row.id, check, class, "a".repeat(64), resolution],
        )?;
        assert_eq!(
            store
                .clone()
                .merge_preview(&lab.db, selection.clone())
                .await
                .err()
                .ok_or("unsafe preview")?
                .code,
            ErrorCode::GuardForbidden
        );
        assert_eq!(
            store
                .clone()
                .merge_outputs(&lab.db, &locks, req.clone())
                .await
                .err()
                .ok_or("unsafe apply")?
                .code,
            ErrorCode::GuardForbidden
        );
        assert_eq!(fs::read(lab.project.join("source.txt"))?, b"base\n");
        assert_eq!(
            git(&lab.project, None, &["rev-parse", "HEAD"])?,
            original_head
        );
        conn.execute("DELETE FROM harvest_findings WHERE id=?1", [check])?;
    }
    lab.engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn concurrent_git_worktree_sessions_preserve_run_branches_when_second_harvests_first(
) -> TestResult {
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
    fs::create_dir_all(&scratch)?;
    let temp = tempfile::tempdir_in(scratch)?;
    let root = dunce::canonicalize(temp.path())?;
    let project = root.join("project");
    fs::create_dir(&project)?;
    git(&project, None, &["init", "-b", "main"])?;
    git(
        &project,
        None,
        &["config", "--local", "core.autocrlf", "false"],
    )?;
    fs::write(project.join("source.txt"), "base\n")?;
    git(&project, None, &["add", "."])?;
    git(&project, None, &["commit", "-m", "Base fixture"])?;
    fs::write(project.join(".git/hooks/pre-commit"), "original hook\n")?;

    let paths = AppPaths {
        data_dir: root.join("data"),
        db_path: root.join("data/test.db"),
        log_dir: root.join("logs"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("data/sandbox-work"),
    };
    let db = fixture_storage(&paths)?;
    let project_id = db
        .create_project(
            "Concurrent worktrees".into(),
            project.to_string_lossy().into_owned(),
        )
        .await?
        .id;
    let session_a = db.create_session(&project_id, "Run A".into()).await?.id;
    let session_b = db.create_session(&project_id, "Run B".into()).await?.id;

    let first_started = Arc::new(tokio::sync::Notify::new());
    let first_release = Arc::new(tokio::sync::Notify::new());
    let armed = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let kernel = KernelBuilder::new(db.clone())
        .with_module(Arc::new(Fixture {
            project: project.clone(),
            scenario: Scenario::Clean,
            writers: None,
            first_hold: Some((first_started.clone(), first_release.clone(), armed)),
        }))
        .build()?;
    let runners = runner::local_with_exec(ExecServices::from_capabilities(kernel.capabilities()));
    let (changed, changes) = tokio::sync::watch::channel(());
    let engine = OrchestratorEngine::new(
        db.clone(),
        RunService::new(&paths, |_| {}).with_kernel(&kernel),
        runners,
    )
    .with_emitter(move |_| {
        changed.send_replace(());
    });
    let mut aliases: Value =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    aliases["executables"]["codex"]["enabled"] = json!(true);
    aliases["executables"]["codex"]["localEnabled"] = json!(true);
    aliases["executables"]["codex"]["command"] = json!(std::env::current_exe()?);
    let aliases = Arc::new(serde_json::from_value::<AliasConfig>(aliases)?);

    let mut spec = builtin_layout_design_template();
    spec.id = "concurrent-git-wt".into();
    spec.name = "Concurrent git worktree".into();
    spec.builtin = false;
    spec.edges.clear();
    spec.gates.clear();
    spec.nodes.retain(|node| node.id == "executor");
    spec.nodes[0].binding = Some(NodeBinding {
        driver_id: Some("codex".into()),
        ..Default::default()
    });
    let spec = db.save_workflow_template(spec).await?;

    let req_for = |session_id: String| OrchStartReq {
        budget: None,
        session_id,
        workflow_id: Some(spec.id.clone()),
        prompt: "Fixture write.".into(),
        refs: vec!["source.txt".into()],
        review: None,
        mode: RouteMode::Auto,
        pins: Default::default(),
        execution: ExecutionMode::Sandbox,
        write_isolation: Some(arr_kernel::ipc::dto::WriteIsolationMode::GitWorktree),
        isolation: None,
        confirm: None,
    };

    let run_a = engine
        .start(aliases.clone(), req_for(session_a))
        .await?
        .run_id;
    if tokio::time::timeout(WORKFLOW_LIMIT, first_started.notified())
        .await
        .is_err()
    {
        return Err(format!(
            "run_a never entered Fixture::spawn: {}",
            serde_json::to_string(&db.get_run_view(&run_a).await?)?
        )
        .into());
    }

    // While Run A's card is still executing (holding S_A), Session B starts, creates its own
    // arrangement/wt-* branch, reuses S_A, and harvests BEFORE Run A finishes.
    let run_b = engine.start(aliases, req_for(session_b)).await?.run_id;
    let done_b = wait_for_workflow(
        &db,
        changes.clone(),
        &run_b,
        "run B harvest while A is held",
        settled,
    )
    .await?;
    assert_eq!(
        done_b.state,
        OrchestrationState::Completed,
        "{}",
        serde_json::to_string(&done_b)?
    );
    assert!(done_b.decisions.is_empty());
    let rows_b = db.card_worktrees(&run_b).await?;
    assert_eq!(rows_b[0].state, State::MergedToRun);
    assert!(db.harvest_findings(&rows_b[0].id).await?.is_empty());
    let branch_b = format!("refs/heads/arrangement/wt-{}", run_b[19..].replace('-', ""));
    git(&project, None, &["show-ref", "--verify", &branch_b])?;

    assert!(!settled(&db.get_run_view(&run_a).await?));
    first_release.notify_one();
    let done_a =
        wait_for_workflow(&db, changes, &run_a, "run A harvest after release", settled).await?;
    assert_eq!(
        done_a.state,
        OrchestrationState::Completed,
        "{}",
        serde_json::to_string(&done_a)?
    );
    assert!(done_a.decisions.is_empty());
    let rows_a = db.card_worktrees(&run_a).await?;
    assert_eq!(rows_a[0].state, State::MergedToRun);
    assert!(db.harvest_findings(&rows_a[0].id).await?.is_empty());
    let branch_a = format!("refs/heads/arrangement/wt-{}", run_a[19..].replace('-', ""));
    git(&project, None, &["show-ref", "--verify", &branch_a])?;
    git(&project, None, &["show-ref", "--verify", &branch_b])?;
    engine.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn shared_common_projects_isolate_unrelated_repos_and_sync_concurrent_discard() -> TestResult
{
    let scratch = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
    fs::create_dir_all(&scratch)?;
    let temp = tempfile::tempdir_in(scratch)?;
    let root = dunce::canonicalize(temp.path())?;
    let repo_other = root.join("repo-other");
    let repo_shared = root.join("repo-shared");
    let linked_proj = root.join("repo-shared-linked");
    for repo in [&repo_other, &repo_shared] {
        fs::create_dir(repo)?;
        git(repo, None, &["init", "-b", "main"])?;
        git(repo, None, &["config", "--local", "core.autocrlf", "false"])?;
        fs::write(repo.join("source.txt"), "base\n")?;
        git(repo, None, &["add", "."])?;
        git(repo, None, &["commit", "-m", "Base fixture"])?;
    }
    git(
        &repo_shared,
        None,
        &[
            "worktree",
            "add",
            "-b",
            "linked-proj",
            linked_proj.to_str().ok_or("utf8")?,
            "HEAD",
        ],
    )?;

    let paths = AppPaths {
        data_dir: root.join("data"),
        db_path: root.join("data/test.db"),
        log_dir: root.join("logs"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("data/sandbox-work"),
    };
    let db = fixture_storage(&paths)?;
    let proj_other = db
        .create_project("Other".into(), repo_other.to_string_lossy().into_owned())
        .await?
        .id;
    let proj_shared = db
        .create_project("Shared".into(), repo_shared.to_string_lossy().into_owned())
        .await?
        .id;
    let proj_linked = db
        .create_project("Linked".into(), linked_proj.to_string_lossy().into_owned())
        .await?
        .id;
    let s_other = db.create_session(&proj_other, "Other".into()).await?.id;
    let s_shared_old = db.create_session(&proj_shared, "Old".into()).await?.id;
    let s_shared_hold = db.create_session(&proj_shared, "Hold".into()).await?.id;
    let s_linked = db.create_session(&proj_linked, "Linked".into()).await?.id;

    let hold_started = Arc::new(tokio::sync::Notify::new());
    let hold_release = Arc::new(tokio::sync::Notify::new());
    let armed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let kernel = KernelBuilder::new(db.clone())
        .with_module(Arc::new(Fixture {
            project: repo_shared.clone(),
            scenario: Scenario::Clean,
            writers: None,
            first_hold: Some((hold_started.clone(), hold_release.clone(), armed.clone())),
        }))
        .build()?;
    let runs = RunService::new(&paths, |_| {}).with_kernel(&kernel);
    let baselines = runs.shared_baselines();
    let runners = runner::local_with_exec(ExecServices::from_capabilities(kernel.capabilities()));
    let engine = OrchestratorEngine::new(db.clone(), runs, runners);
    let mut aliases: Value =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    aliases["executables"]["codex"]["enabled"] = json!(true);
    aliases["executables"]["codex"]["localEnabled"] = json!(true);
    aliases["executables"]["codex"]["command"] = json!(std::env::current_exe()?);
    let aliases = Arc::new(serde_json::from_value::<AliasConfig>(aliases)?);

    let mut spec = builtin_layout_design_template();
    spec.id = "shared-common-wt".into();
    spec.name = "Shared common".into();
    spec.builtin = false;
    spec.edges.clear();
    spec.gates.clear();
    spec.nodes.retain(|node| node.id == "executor");
    spec.nodes[0].binding = Some(NodeBinding {
        driver_id: Some("codex".into()),
        ..Default::default()
    });
    let spec = db.save_workflow_template(spec).await?;

    let req_for = |session_id: String| OrchStartReq {
        budget: None,
        session_id,
        workflow_id: Some(spec.id.clone()),
        prompt: "Fixture write.".into(),
        refs: vec!["source.txt".into()],
        review: None,
        mode: RouteMode::Auto,
        pins: Default::default(),
        execution: ExecutionMode::Sandbox,
        write_isolation: Some(arr_kernel::ipc::dto::WriteIsolationMode::GitWorktree),
        isolation: None,
        confirm: None,
    };

    // 1. Run on repo_other leaves an active arrangement branch in another repo cleanly ignored by repo_shared.
    let run_other = engine
        .start(aliases.clone(), req_for(s_other))
        .await?
        .run_id;
    let run_old = engine
        .start(aliases.clone(), req_for(s_shared_old))
        .await?
        .run_id;
    for (label, id) in [("run_other", &run_other), ("run_old", &run_old)] {
        let Ok(done) = tokio::time::timeout(Duration::from_secs(45), async {
            loop {
                let view = db.get_run_view(id).await?;
                if settled(&view) {
                    return Ok::<_, AppError>(view);
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        else {
            return Err(format!(
                "timeout waiting for {label}: {}",
                serde_json::to_string(&db.get_run_view(id).await?)?
            )
            .into());
        };
        let done = done?;
        assert_eq!(done.state, OrchestrationState::Completed);
    }

    // 2. Start held run on repo_shared; while it holds S_shared, concurrently discard run_old AND
    // run another session on a separate project_id (linked_proj) sharing the same common Git dir.
    armed.store(true, std::sync::atomic::Ordering::SeqCst);
    let run_hold = engine
        .start(aliases.clone(), req_for(s_shared_hold))
        .await?
        .run_id;
    if tokio::time::timeout(Duration::from_secs(45), hold_started.notified())
        .await
        .is_err()
    {
        return Err(format!(
            "timeout waiting for hold_started: {}",
            serde_json::to_string(&db.get_run_view(&run_hold).await?)?
        )
        .into());
    }

    let wt_mgr = arr_kernel::sandbox::worktree::WorktreeManager::new(&paths.data_dir)
        .with_exec(fake_exec::fixtures(None))
        .with_baselines(baselines);
    let err = wt_mgr
        .discard(
            &db,
            ProjectWorktreeDiscardReq {
                worktree_id: run_old.clone(),
                confirm: None,
            },
        )
        .await
        .err()
        .ok_or("expected discard confirm")?;
    let confirm = serde_json::from_value(err.detail.ok_or("missing discard confirm")?)?;
    // Concurrently execute discard on proj_shared alongside linked run execution on proj_linked.
    let (discard_res, linked_res) = tokio::time::timeout(Duration::from_secs(45), async {
        tokio::join!(
            wt_mgr.discard(
                &db,
                ProjectWorktreeDiscardReq {
                    worktree_id: run_old.clone(),
                    confirm: Some(confirm),
                },
            ),
            async {
                let run_linked = engine.start(aliases, req_for(s_linked)).await?.run_id;
                loop {
                    let view = db.get_run_view(&run_linked).await?;
                    if settled(&view) {
                        return Ok::<_, AppError>(view);
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            }
        )
    })
    .await?;
    discard_res?;
    let done_linked = linked_res?;
    assert_eq!(done_linked.state, OrchestrationState::Completed);
    assert!(done_linked.decisions.is_empty());

    hold_release.notify_one();
    let Ok(done_hold) = tokio::time::timeout(Duration::from_secs(45), async {
        loop {
            let view = db.get_run_view(&run_hold).await?;
            if settled(&view) {
                return Ok::<_, AppError>(view);
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    else {
        return Err(format!(
            "timeout waiting for done_hold: {}",
            serde_json::to_string(&db.get_run_view(&run_hold).await?)?
        )
        .into());
    };
    let done_hold = done_hold?;
    assert_eq!(done_hold.state, OrchestrationState::Completed);
    assert!(done_hold.decisions.is_empty());

    let old_branch = format!(
        "refs/heads/arrangement/wt-{}",
        run_old[19..].replace('-', "")
    );
    assert!(
        Command::new("git")
            .current_dir(&repo_shared)
            .args(["show-ref", "--verify", "--quiet", &old_branch])
            .status()?
            .code()
            != Some(0),
        "discarded branch must not be resurrected by active hold card"
    );

    engine.shutdown().await;
    Ok(())
}
