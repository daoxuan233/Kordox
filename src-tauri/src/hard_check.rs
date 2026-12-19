//! Desktop-only ast-grep service. The host owns all launch policy and binary selection.
use serde::Serialize;
use ts_rs::TS;

const VERSION: &str = "0.51.4";
const PIN: &str = env!("KORDOX_AST_GREP_BINARY_SHA256");

#[derive(Serialize, TS)]
pub struct BundledAstGrep {
    pub version: String,
    pub sha256: String,
    pub ok: bool,
}

#[derive(Serialize, TS)]
pub struct ExternalAstGrep {
    pub path: String,
    pub version: String,
    pub sha256: String,
}

#[derive(Serialize, TS)]
pub struct AstGrepProbeView {
    pub bundled: BundledAstGrep,
    pub external: Vec<ExternalAstGrep>,
}

impl Default for AstGrepProbeView {
    fn default() -> Self {
        Self {
            bundled: BundledAstGrep {
                version: VERSION.into(),
                sha256: PIN.into(),
                ok: false,
            },
            external: vec![],
        }
    }
}

#[cfg(feature = "mod-sandbox")]
pub use host::HostHardCheckModule;

#[cfg(feature = "mod-sandbox")]
mod host {
    use super::*;
    use arr_kernel::{
        clock::now_utc_ms,
        ipc::dto::TranscriptStream,
        paths::{is_link_or_reparse, plain_path},
        runner::{contract::EnvPlan, local_cli::sibling_binary},
        storage::{repo::approval_audit::AuditEntry, Storage},
        verification::ast_grep::{open_regular, private_dir, version_pair, Location},
    };
    use arr_kernel_api::{
        exec::{self, ProcessLauncher, SpawnSpec},
        memory::{
            BinaryIdentity, HardCheckOutcome as Outcome, HardCheckRequest, HardCheckRunner,
            ProbeReport, ProbeRequest, UnavailableReason as Reason, CAP_MEMORY_HARD_CHECK,
        },
        verify::valid_changed_path,
        AppError, ErrorCode, KernelModule, ModuleManifest, Registrar, API_REQ,
    };
    use arr_sandbox::{
        effective_caps, environment::deny_roots, FsStrength, NetNeed, SandboxPolicy,
        SandboxProvider, SandboxedLauncher,
    };
    use serde::Deserialize;
    use sha2::{Digest, Sha256};
    use std::{
        ffi::OsString,
        fs::{self, File, Metadata},
        io::{self, Read, Seek},
        path::{Path, PathBuf},
        sync::{Arc, OnceLock},
        time::Duration,
    };

    impl AstGrepProbeView {
        pub fn probe(runner: &dyn HardCheckRunner) -> Self {
            let mut view = Self::default();
            if let ProbeReport::Available {
                version, sha256, ..
            } = runner.probe(ProbeRequest::Bundled)
            {
                view.bundled = BundledAstGrep {
                    version,
                    sha256,
                    ok: true,
                };
            }
            if let ProbeReport::Available {
                path,
                version,
                sha256,
            } = runner.probe(ProbeRequest::DiscoverExternal)
            {
                if let Some(path) = path.to_str() {
                    view.external.push(ExternalAstGrep {
                        path: path.into(),
                        version,
                        sha256,
                    });
                }
            }
            view
        }
    }

    struct Backend {
        provider: Arc<dyn SandboxProvider>,
        process: Arc<dyn ProcessLauncher>,
    }

    pub struct HostHardCheckModule(Arc<Host>);

    struct Host {
        data: PathBuf,
        storage: Storage,
        exe: Option<PathBuf>,
        pin: String,
        backend: OnceLock<Backend>,
    }

    impl HostHardCheckModule {
        pub fn new(data: &Path, storage: Storage) -> Self {
            Self(Arc::new(Host {
                data: data.to_owned(),
                storage,
                exe: std::env::current_exe().ok(),
                pin: PIN.into(),
                backend: OnceLock::new(),
            }))
        }

        pub fn attach(
            &self,
            provider: Arc<dyn SandboxProvider>,
            process: Arc<dyn ProcessLauncher>,
        ) {
            let _ = self.0.backend.set(Backend { provider, process });
        }

        #[doc(hidden)]
        pub fn fixture(
            _: arr_kernel_api::TestOnly,
            data: &Path,
            storage: Storage,
            exe: PathBuf,
            pin: String,
        ) -> Self {
            Self(Arc::new(Host {
                data: data.into(),
                storage,
                exe: Some(exe),
                pin,
                backend: OnceLock::new(),
            }))
        }

        #[doc(hidden)]
        pub fn check_identity(
            &self,
            _: arr_kernel_api::TestOnly,
            binary: BinaryIdentity,
        ) -> Result<PathBuf, Reason> {
            self.0.resolve(binary).map(|b| b.path)
        }

        #[doc(hidden)]
        pub fn discover_identity(&self, _: arr_kernel_api::TestOnly) -> Result<PathBuf, Reason> {
            self.0.discover().map(|(path, _)| path)
        }
    }

    impl KernelModule for HostHardCheckModule {
        fn manifest(&self) -> ModuleManifest {
            ModuleManifest {
                id: "host-hard-check",
                version: env!("CARGO_PKG_VERSION"),
                api: API_REQ,
                provides: &[CAP_MEMORY_HARD_CHECK],
                requires: &[],
            }
        }

        fn register(&self, registrar: &mut dyn Registrar) -> Result<(), AppError> {
            let runner: Arc<dyn HardCheckRunner> = self.0.clone();
            registrar.provide_typed(CAP_MEMORY_HARD_CHECK, Arc::new(runner))
        }
    }

    #[derive(Clone, PartialEq)]
    struct Identity {
        #[cfg(unix)]
        unix: (u64, u64, i64, i64, i64, i64),
        size: u64,
        modified: std::time::SystemTime,
    }

    fn identity(meta: &Metadata) -> io::Result<Identity> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        if !meta.is_file()
            || is_link_or_reparse(meta)
            || meta.len() == 0
            || meta.len() > 512 * 1024 * 1024
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        #[cfg(unix)]
        if meta.mode() & 0o111 == 0 {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        Ok(Identity {
            #[cfg(unix)]
            unix: (
                meta.dev(),
                meta.ino(),
                meta.mtime(),
                meta.mtime_nsec(),
                meta.ctime(),
                meta.ctime_nsec(),
            ),
            size: meta.len(),
            modified: meta.modified()?,
        })
    }

    struct Binary {
        path: PathBuf,
        file: File,
        id: Identity,
        sha: String,
    }

    // Preparation may yield. Tie the carrier's own launch-time inspection
    // back to our open handle on both sides of the synchronous wrap.
    struct PinnedProvider {
        host: Arc<dyn SandboxProvider>,
        path: PathBuf,
        expected: Identity,
    }

    #[async_trait::async_trait]
    impl SandboxProvider for PinnedProvider {
        fn caps(&self) -> arr_sandbox::SandboxCaps {
            self.host.caps()
        }

        async fn prepare(
            &self,
            policy: &SandboxPolicy,
            attempt: &str,
        ) -> Result<arr_sandbox::PreparedSandbox, AppError> {
            self.host.prepare(policy, attempt).await
        }

        fn wrap(
            &self,
            spec: SpawnSpec,
            prepared: &arr_sandbox::PreparedSandbox,
            ticket: &arr_sandbox::SandboxTicket,
        ) -> Result<SpawnSpec, AppError> {
            let unchanged = || {
                self.path
                    .symlink_metadata()
                    .and_then(|m| identity(&m))
                    .is_ok_and(|id| id == self.expected)
            };
            if spec.program != self.path || !unchanged() {
                return Err(denied());
            }
            let carrier = self.host.wrap(spec, prepared, ticket)?;
            if !unchanged() {
                return Err(denied());
            }
            Ok(carrier)
        }
    }

    impl Binary {
        fn open(path: &Path) -> io::Result<Self> {
            if !path.is_absolute() || !plain_path(path) {
                return Err(io::ErrorKind::InvalidInput.into());
            }
            let path = dunce::canonicalize(path)?;
            let mut file = open_regular(&path)?;
            let id = identity(&file.metadata()?)?;
            let mut hash = Sha256::new();
            let mut reader = (&mut file).take(id.size + 1);
            let mut buf = [0; 65536];
            loop {
                let n = reader.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                hash.update(&buf[..n]);
            }
            if reader.limit() != 1 {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let binary = Self {
                path,
                file,
                id,
                sha: hex::encode(hash.finalize()),
            };
            binary.recheck()?;
            Ok(binary)
        }

        fn recheck(&self) -> io::Result<()> {
            if self.id != identity(&self.file.metadata()?)?
                || self.id != identity(&self.path.symlink_metadata()?)?
                || dunce::canonicalize(&self.path)? != self.path
            {
                return Err(io::ErrorKind::InvalidData.into());
            }
            Ok(())
        }

        fn cached(mut self, data: &Path) -> io::Result<Self> {
            let base = directory(data, "bin-cache")?;
            let dir = directory(&base, &self.sha)?;
            let target = dir.join(format!("ast-grep{}", std::env::consts::EXE_SUFFIX));
            if !target.try_exists()? {
                let temp = private_dir(&dir, None)?;
                let candidate = temp.path().join("binary");
                let mut out = File::create_new(&candidate)?;
                self.file.rewind()?;
                if io::copy(&mut (&mut self.file).take(self.id.size + 1), &mut out)? != self.id.size
                {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                self.recheck()?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    out.set_permissions(fs::Permissions::from_mode(0o500))?;
                }
                #[cfg(not(unix))]
                {
                    let mut mode = out.metadata()?.permissions();
                    mode.set_readonly(true);
                    out.set_permissions(mode)?;
                }
                drop(out);
                // Publish only complete files without replacing another attempt's pinned inode.
                if let Err(err) = fs::hard_link(&candidate, &target) {
                    if err.kind() != io::ErrorKind::AlreadyExists {
                        return Err(err);
                    }
                }
            }
            let copy = Self::open(&target)?;
            if copy.sha != self.sha
                || copy.path != target
                || !copy.file.metadata()?.permissions().readonly()
            {
                return Err(io::ErrorKind::InvalidData.into());
            }
            Ok(copy)
        }
    }

    fn directory(parent: &Path, name: &str) -> io::Result<PathBuf> {
        let child = dunce::canonicalize(parent)?.join(name);
        if let Err(e) = fs::create_dir(&child) {
            if e.kind() != io::ErrorKind::AlreadyExists {
                return Err(e);
            }
        }
        if !child.is_dir() || !plain_path(&child) || dunce::canonicalize(&child)? != child {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(child)
    }

    fn hard_check_policy(
        checkout: &Path,
        binary: &Path,
        scratch: &Path,
    ) -> Result<SandboxPolicy, AppError> {
        let real = std::env::home_dir().ok_or_else(denied)?;
        // The platform grants OS runtime libraries implicitly. A sidecar in
        // one of those trees would also expose its neighbours.
        #[cfg(target_os = "linux")]
        let system = [
            "/bin",
            "/usr/bin",
            "/lib",
            "/lib64",
            "/usr/lib",
            "/usr/lib64",
            "/usr/share",
        ]
        .as_slice();
        #[cfg(target_os = "macos")]
        let system = ["/usr", "/System", "/Library", "/bin", "/private/var/db"].as_slice();
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let system: &[&str] = &[];
        if binary.starts_with(checkout)
            || binary.starts_with(scratch)
            || system.iter().any(|root| binary.starts_with(root))
        {
            return Err(denied());
        }
        Ok(SandboxPolicy {
            read_roots: vec![checkout.into(), binary.into()],
            write_roots: vec![scratch.into()],
            deny_roots: deny_roots(&real),
            home: scratch.join("home"),
            state_dir: None,
            env_allow: vec![],
            net: NetNeed::Offline,
            local_sockets: false,
            min_fs: FsStrength::Standard,
        })
    }

    fn denied() -> AppError {
        AppError::new(
            ErrorCode::SandboxViolation,
            "Hard check isolation unavailable",
        )
    }

    fn unavailable() -> Reason {
        Reason::HardCheckUnavailable
    }

    enum LaunchError {
        Unavailable(Reason),
        Interrupted,
        Unconfirmed,
    }

    impl From<Reason> for LaunchError {
        fn from(reason: Reason) -> Self {
            Self::Unavailable(reason)
        }
    }

    impl LaunchError {
        fn reason(self) -> Reason {
            match self {
                Self::Unavailable(reason) => reason,
                _ => unavailable(),
            }
        }
    }

    // HardCheckRunner is synchronous by contract. Its callers run on a
    // blocking worker; both audit persistence and spawn use the host runtime.
    fn wait<F: std::future::Future>(future: F) -> Result<F::Output, Reason> {
        Ok(tokio::runtime::Handle::try_current()
            .map_err(|_| unavailable())?
            .block_on(future))
    }

    impl Host {
        fn backend(&self) -> Result<&Backend, Reason> {
            let backend = self.backend.get().ok_or(Reason::SandboxUnsupported)?;
            if !cfg!(any(target_os = "linux", target_os = "macos"))
                || effective_caps(Some(backend.provider.as_ref())).fs < FsStrength::Standard
            {
                return Err(Reason::SandboxUnsupported);
            }
            if self.pin.is_empty() {
                return Err(unavailable());
            }
            Ok(backend)
        }

        fn audit(&self, action: &'static str) -> Result<(), Reason> {
            let entry = AuditEntry {
                action: action.into(),
                target_id: "memory.astGrep".into(),
                tier: "t0".into(),
                actor_kind: "system".into(),
                actor_device_id: None,
                channel: "system".into(),
                webauthn_used: false,
                request_id: None,
                outcome: "rejected".into(),
                detail: serde_json::json!({}),
                occurred_at: now_utc_ms(),
            };
            wait(self.storage.append_approval_audit(entry))?.map_err(|_| unavailable())?;
            Ok(())
        }

        fn resolve(&self, selection: BinaryIdentity) -> Result<Binary, Reason> {
            if let BinaryIdentity::External {
                path,
                sha256,
                version,
                confirmed_at,
            } = selection
            {
                let compatible =
                    confirmed_at > 0 && version_pair(&version) == version_pair(VERSION);
                if compatible {
                    if let Ok(binary) = Binary::open(&path) {
                        if binary.path == path && binary.sha.eq_ignore_ascii_case(&sha256) {
                            if let Ok(copy) = binary.cached(&self.data) {
                                return Ok(copy);
                            }
                        }
                    }
                }
                self.audit("memory.ast_grep.external_changed")?;
            }
            let exe = self.exe.as_ref().ok_or_else(unavailable)?;
            if let Some(path) = sibling_binary(exe, "ast-grep") {
                if let Ok(binary) = Binary::open(&path) {
                    if binary.sha == self.pin {
                        return Ok(binary);
                    }
                }
            } else if exe
                .with_file_name(format!("ast-grep{}", std::env::consts::EXE_SUFFIX))
                .symlink_metadata()
                .is_err()
            {
                return Err(unavailable());
            }
            self.audit("memory.ast_grep.integrity_failed")?;
            Err(Reason::IntegrityFailed)
        }

        fn discover(&self) -> Result<(PathBuf, Binary), Reason> {
            let name = Path::new("ast-grep");
            // which_program canonicalizes: preserve and inspect the directory entry too.
            let entry = exec::which_program_entry(name).ok_or_else(unavailable)?;
            let (path, _) = exec::which_program(name).ok_or_else(unavailable)?;
            let binary = Binary::open(&entry).map_err(|_| unavailable())?;
            if binary.path != path {
                return Err(unavailable());
            }
            let copy = binary.cached(&self.data).map_err(|_| unavailable())?;
            Ok((path, copy))
        }

        fn invoke(
            &self,
            binary: &Binary,
            checkout: &Path,
            scan: Option<(&[u8], &[String])>,
        ) -> Result<(i32, Vec<u8>), LaunchError> {
            let backend = self.backend()?;
            let base = directory(&self.data, "hard-check").map_err(|_| unavailable())?;
            let mut scratch = private_dir(&base, None).map_err(|_| unavailable())?;
            let dir = scratch.path().to_owned();
            let mut spec = SpawnSpec::new(
                binary.path.clone(),
                checkout.into(),
                EnvPlan {
                    inherit: false,
                    set: Default::default(),
                    remove: vec![],
                },
            );
            spec.verify_direct = true;
            spec.raw_output = true;
            if let Some((bytes, paths)) = scan {
                spec.timeout = Duration::from_secs(30);
                spec.args = scan_args(&dir, bytes, paths).map_err(|_| unavailable())?;
            } else {
                spec.timeout = Duration::from_secs(5);
                spec.args.push("--version".into());
            }
            let program = binary.path.clone();
            let launcher = SandboxedLauncher::new(backend.process.clone()).with_host(
                Arc::new(PinnedProvider {
                    host: backend.provider.clone(),
                    path: binary.path.clone(),
                    expected: binary.id.clone(),
                }),
                move |cwd, _| {
                    let home = private_dir(&dir, Some("home")).map_err(|_| denied())?;
                    Ok((hard_check_policy(cwd, &program, &dir)?, home))
                },
            );
            if binary.recheck().is_err() {
                self.audit("memory.ast_grep.integrity_failed")?;
                return Err(Reason::IntegrityFailed.into());
            }
            let result = wait(collect(launcher, spec))?;
            if matches!(result, Err(LaunchError::Unconfirmed)) {
                scratch.disable_cleanup(true);
            }
            if result.is_err() && binary.recheck().is_err() {
                let _ = self.audit("memory.ast_grep.integrity_failed");
            }
            result
        }

        fn probe_inner(&self, req: ProbeRequest) -> Result<ProbeReport, Reason> {
            self.backend()?;
            let (path, binary) = match req {
                ProbeRequest::Bundled => {
                    let bin = self.resolve(BinaryIdentity::Bundled)?;
                    (bin.path.clone(), bin)
                }
                ProbeRequest::DiscoverExternal => self.discover()?,
            };
            let version = self.version(&binary)?;
            if req == ProbeRequest::Bundled && version != VERSION {
                return Err(Reason::IncompatibleVersion);
            }
            Ok(ProbeReport::Available {
                path,
                sha256: binary.sha,
                version,
            })
        }

        fn version(&self, binary: &Binary) -> Result<String, Reason> {
            let base = directory(&self.data, "hard-check").map_err(|_| unavailable())?;
            let empty = private_dir(&base, None).map_err(|_| unavailable())?;
            let (code, out) = self
                .invoke(binary, empty.path(), None)
                .map_err(LaunchError::reason)?;
            let version = std::str::from_utf8(&out)
                .ok()
                .and_then(|s| s.trim_end_matches(['\r', '\n']).strip_prefix("ast-grep "))
                .filter(|v| code == 0 && version_pair(v).is_some())
                .ok_or(Reason::IncompatibleVersion)?;
            Ok(version.into())
        }

        fn scan(&self, req: HardCheckRequest) -> Result<Outcome, Reason> {
            self.backend()?;
            let mut binary = self.resolve(req.binary.clone())?;
            if let BinaryIdentity::External {
                version, sha256, ..
            } = &req.binary
            {
                if binary.sha.eq_ignore_ascii_case(sha256) && self.version(&binary)? != *version {
                    self.audit("memory.ast_grep.external_changed")?;
                    binary = self.resolve(BinaryIdentity::Bundled)?;
                }
            }
            let checkout = dunce::canonicalize(&req.checkout).map_err(|_| unavailable())?;
            if !plain_path(&req.checkout) || !checkout.is_dir() {
                return Err(unavailable());
            }
            let mut paths = vec![];
            if req.changed_paths.is_empty() {
                // B24 validates candidates on an empty, disposable checkout only.
                if fs::read_dir(&checkout)
                    .map_err(|_| unavailable())?
                    .next()
                    .is_some()
                {
                    return Err(unavailable());
                }
            } else {
                let root = dunce::canonicalize(&self.data)
                    .map_err(|_| unavailable())?
                    .join("verifier-worktrees");
                if !checkout.starts_with(root) || !checkout.ends_with("tree") {
                    return Err(unavailable());
                }
                for path in req.changed_paths {
                    if !valid_changed_path(&path) {
                        return Err(unavailable());
                    }
                    let file = checkout.join(&path);
                    match file.symlink_metadata() {
                        Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                        Ok(m)
                            if m.is_file()
                                && !is_link_or_reparse(&m)
                                && dunce::canonicalize(&file).ok().as_ref() == Some(&file) =>
                        {
                            paths.push(path)
                        }
                        _ => return Err(unavailable()),
                    }
                }
                if paths.is_empty() {
                    return Ok(Outcome::Passed { matches: 0 });
                }
            }
            let (code, out) = match self.invoke(&binary, &checkout, Some((&req.rule_bytes, &paths)))
            {
                Ok(output) => output,
                Err(LaunchError::Unavailable(reason)) => return Err(reason),
                Err(LaunchError::Unconfirmed) => {
                    return Ok(Outcome::Errored {
                        reason: "cleanup_unconfirmed".into(),
                    })
                }
                Err(LaunchError::Interrupted) => {
                    return Ok(Outcome::Errored {
                        reason: "scan_interrupted".into(),
                    })
                }
            };
            Ok(
                parse_scan(code, &out, &paths).unwrap_or_else(|| Outcome::Errored {
                    reason: "invalid_scan_result".into(),
                }),
            )
        }
    }

    impl HardCheckRunner for Host {
        fn probe(&self, req: ProbeRequest) -> ProbeReport {
            self.probe_inner(req)
                .unwrap_or_else(ProbeReport::Unavailable)
        }

        fn run(&self, req: HardCheckRequest) -> Outcome {
            self.scan(req).unwrap_or_else(Outcome::Skipped)
        }
    }

    async fn collect(
        launcher: SandboxedLauncher,
        spec: SpawnSpec,
    ) -> Result<(i32, Vec<u8>), LaunchError> {
        let mut child = launcher.spawn(spec).await.map_err(|e| {
            if exec::tree_unconfirmed(&e) {
                LaunchError::Unconfirmed
            } else if e.code == ErrorCode::SandboxViolation {
                Reason::SandboxUnsupported.into()
            } else {
                unavailable().into()
            }
        })?;
        let result = async {
            let mut lines = child.lines().ok_or_else(unavailable)?;
            let mut out = vec![];
            let mut remaining = 8 * 1024 * 1024_usize;
            while let Some(line) = lines.recv().await {
                let line = line.map_err(|_| unavailable())?;
                remaining = remaining
                    .checked_sub(line.bytes.len())
                    .ok_or_else(unavailable)?;
                if line.stream == TranscriptStream::Stdout {
                    out.extend_from_slice(&line.bytes);
                }
            }
            Ok::<_, Reason>(out)
        }
        .await;
        let Ok(out) = result else {
            child
                .kill_tree()
                .await
                .map_err(|_| LaunchError::Unconfirmed)?;
            return Err(LaunchError::Interrupted);
        };
        let exit = child.wait().await.map_err(|error| {
            if exec::tree_unconfirmed(&error) {
                LaunchError::Unconfirmed
            } else {
                LaunchError::Interrupted
            }
        })?;
        match exit.code {
            Some(125) => Err(Reason::SandboxUnsupported.into()),
            Some(code) => Ok((code, out)),
            None => Err(LaunchError::Interrupted),
        }
    }

    fn scan_args(scratch: &Path, bytes: &[u8], paths: &[String]) -> io::Result<Vec<OsString>> {
        let config = scratch.join("sgconfig.yml");
        let rules = scratch.join("rules");
        fs::create_dir(&rules)?;
        fs::write(rules.join("approved.yml"), bytes)?;
        // --rule alone still discovers project utilities. Load only our one rule.
        fs::write(&config, b"ruleDirs:\n  - rules\n")?;
        let mut args = vec![
            "scan".into(),
            "--config".into(),
            config.into_os_string(),
            "--custom-languages".into(),
            "ignore".into(),
            "--json=stream".into(),
            "--".into(),
        ];
        args.extend(paths.iter().map(OsString::from));
        if paths.is_empty() {
            args.push(".".into());
        }
        Ok(args)
    }

    #[derive(Deserialize)]
    struct Match {
        file: String,
        severity: String,
        range: Range,
    }
    #[derive(Deserialize)]
    struct Range {
        start: Position,
    }
    #[derive(Deserialize)]
    struct Position {
        line: u32,
    }

    fn parse_scan(code: i32, output: &[u8], paths: &[String]) -> Option<Outcome> {
        let mut locations = vec![];
        let mut error = false;
        for line in std::str::from_utf8(output).ok()?.lines() {
            let hit: Match = serde_json::from_str(line).ok()?;
            let path = hit.file.strip_prefix("./").unwrap_or(&hit.file);
            if !paths.iter().any(|p| p == path) {
                return None;
            }
            error |= hit.severity == "error";
            locations.push(Location {
                path: path.into(),
                line: hit.range.start.line.checked_add(1)?,
            });
        }
        let matches = u32::try_from(locations.len()).ok()?;
        if error {
            Some(Outcome::Failed {
                matches,
                excerpt: serde_json::to_string(&locations).ok()?,
            })
        } else if code == 0 {
            Some(arr_kernel::verification::ast_grep::passed(locations))
        } else {
            None
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn only_the_selected_file_and_checkout_are_read_roots() -> Result<(), AppError> {
            let base = std::env::current_dir().map_err(|_| denied())?;
            let bin = base.join("installation/ast-grep");
            let checkout = base.join("checkout");
            let scratch = base.join("scratch");
            let policy = hard_check_policy(&checkout, &bin, &scratch)?;
            assert_eq!(policy.home, scratch.join("home"));
            assert_eq!(policy.read_roots, [checkout, bin]);
            assert_eq!(policy.write_roots, [scratch]);
            assert!(policy.state_dir.is_none() && policy.env_allow.is_empty());
            assert!(!policy.local_sockets && !policy.deny_roots.is_empty());
            assert_eq!(policy.net, NetNeed::Offline);
            assert_eq!(policy.min_fs, FsStrength::Standard);
            Ok(())
        }

        #[test]
        fn golden_scan_argv_and_stream_projection() -> io::Result<()> {
            let temp = tempfile::tempdir()?;
            let dir = temp.path();
            let paths = vec!["-name.rs".into()];
            let args = scan_args(dir, b"approved", &paths)?;
            assert_eq!(args[0], "scan");
            assert_eq!(args[1], "--config");
            assert_eq!(args[2], dir.join("sgconfig.yml"));
            assert_eq!(
                args[3..],
                [
                    "--custom-languages",
                    "ignore",
                    "--json=stream",
                    "--",
                    "-name.rs"
                ]
            );
            assert_eq!(fs::read(dir.join("rules/approved.yml"))?, b"approved");
            let record = |level| {
                serde_json::json!({"file":"./-name.rs","severity":level,
                "range":{"start":{"line":0}},"text":"private","ruleId":"rule"})
                .to_string()
            };
            assert_eq!(
                parse_scan(0, record("warning").as_bytes(), &paths),
                Some(Outcome::Passed { matches: 1 })
            );
            assert_eq!(
                parse_scan(1, record("error").as_bytes(), &paths),
                Some(Outcome::Failed {
                    matches: 1,
                    excerpt: r#"[{"path":"-name.rs","line":1}]"#.into()
                })
            );
            assert!(parse_scan(0, record("error").as_bytes(), &[]).is_none());
            assert!(parse_scan(0, b"invalid", &paths).is_none());
            assert!(parse_scan(2, b"", &paths).is_none());
            Ok(())
        }
    }
}
