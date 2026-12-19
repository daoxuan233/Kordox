#[path = "../../../../../../tools/test_support/fake_exec.rs"]
mod fake_exec;

use arr_kernel_api::{exec::*, verify::*, AppError, KernelModule, ModuleManifest, Registrar};
use arr_types::runner::contract::ProgramKind;
use async_trait::async_trait;
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering::SeqCst},
        Arc,
    },
};

pub const PROFILE: &str =
    "version = 1\n[[check]]\nid = \"anchor\"\nlevel = \"unit\"\nrun = [\"cargo\",\"test\"]\n";

#[derive(Default)]
pub struct Counters {
    pub fallback: bool,
    pub native: AtomicUsize,
    pub apply: AtomicUsize,
    pub commits: AtomicUsize,
    pub checks: AtomicUsize,
    pub launcher: Arc<fake_exec::FakeProcessLauncher>,
}

#[derive(Clone, Default)]
pub struct Module(pub Arc<Counters>);

impl KernelModule for Module {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "fixture",
            version: "1",
            api: arr_kernel_api::API_REQ,
            requires: &[],
            provides: &[CAP_PROCESS, CAP_VERIFIER],
        }
    }
    fn register(&self, r: &mut dyn Registrar) -> Result<(), AppError> {
        let launcher: Arc<dyn ProcessLauncher> = Arc::new(self.clone());
        let verifier: Arc<dyn VerifierProvider> = Arc::new(self.clone());
        r.provide_typed(CAP_PROCESS, Arc::new(launcher))?;
        r.provide_typed(CAP_VERIFIER, Arc::new(verifier))
    }
}

#[async_trait]
impl ProcessLauncher for Module {
    fn resolve_program(&self, p: &Path) -> Result<(PathBuf, ProgramKind), AppError> {
        fake_exec::fixtures(None).process()?.resolve_program(p)
    }
    async fn spawn(&self, mut spec: SpawnSpec) -> Result<Box<dyn ProcessHandle>, AppError> {
        let has = |arg: &str| spec.args.iter().any(|a| a == arg);
        if has("merge-tree") && has("-h") && self.0.fallback {
            // Only mask capability discovery. All diff/apply/index operations are real.
            spec.args = vec!["--version".into()];
        } else if has("merge-tree") && has("--write-tree") {
            self.0.native.fetch_add(1, SeqCst);
        } else if has("apply") {
            self.0.apply.fetch_add(1, SeqCst);
        } else if has("commit-tree") {
            self.0.commits.fetch_add(1, SeqCst);
        }
        fake_exec::fixtures(None).process()?.spawn(spec).await
    }
    fn open_pipes(&self, spec: PipeSpec) -> Result<ProcessPipes, AppError> {
        fake_exec::fixtures(None).process()?.open_pipes(spec)
    }
}

#[async_trait]
impl VerifierProvider for Module {
    fn parse_profile(&self, config: &str) -> Result<VerifyProfileSpec, AppError> {
        let mut profile = VerifyProfileSpec {
            version: 1,
            defaults: Default::default(),
            checks: vec![],
            worktree: Default::default(),
        };
        if config == PROFILE {
            profile.checks.push(VerifyCheckSpec {
                id: "anchor".into(),
                level: VerifyLevel::Unit,
                run: vec!["cargo".into(), "test".into()],
                timeout_secs: Some(10),
                when_changed: vec![],
            });
        } else {
            assert!(
                config.contains("mode = \"skip\""),
                "Used card profile: {config}"
            );
            profile.defaults.mode = VerifyMode::Skip;
        }
        Ok(profile)
    }
    async fn run_check(
        &self,
        process: &dyn ProcessLauncher,
        request: VerifyInvocation<'_>,
        _: &mut VerifyLogSink<'_>,
    ) -> Result<VerifyCheckOutcome, AppError> {
        let cwd = request.worktree;
        assert!(
            cwd.ends_with("checkout")
                && cwd
                    .ancestors()
                    .nth(2)
                    .is_some_and(|p| p.ends_with("queues"))
        );
        assert!(cwd.join(".git/HEAD").is_file());
        assert!(!std::fs::read_to_string(cwd.join(".git/HEAD"))
            .unwrap_or_default()
            .starts_with("ref:"));
        assert_eq!(request.check.id, "anchor");
        let mut child = process
            .spawn(SpawnSpec::new("test".into(), cwd.into(), request.env))
            .await?;
        child.wait().await?;
        self.0.checks.fetch_add(1, SeqCst);
        let failed = cwd.join("red").exists();
        Ok(VerifyCheckOutcome {
            status: if failed {
                VerifyCheckStatus::Failed
            } else {
                VerifyCheckStatus::Passed
            },
            exit_code: Some(i32::from(failed)),
        })
    }
}
