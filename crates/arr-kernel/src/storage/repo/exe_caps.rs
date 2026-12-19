//! Passive discovery and controller measurements intentionally have different writers.
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime},
};

use arr_cnp::node::{CapsReport, DriverProbeResult};
use arr_kernel_api::{
    exec::{ExecServices, SpawnSpec},
    ActorContext, AuditOutcome,
};
use arr_types::{drivers::McpProbe, ExeCaps, SandboxCap, Verified, VerifiedBy};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::{encode_json, read_json};
use crate::{
    aliases::model::AliasConfig,
    approval::service::{run_guarded, ProbeRequest},
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{ExeCapsEntry, ExeCapsProbeReq},
    policy::PolicyEngine,
    runner::contract::{
        AgentInvokeRequest, ArgTemplate, PromptDelivery, ResolvedInvocation, RunProfile,
        RunnerEvent, RunnerKind, RunnerSet,
    },
    storage::{db::db_error, lane, Storage},
};

impl PolicyEngine {
    pub async fn seat_config(
        db: &Storage,
        base: &AliasConfig,
    ) -> Result<Arc<AliasConfig>, AppError> {
        let mut config = Self::runtime_config(db, base).await?;
        Arc::make_mut(&mut config).load_seat_evidence(db).await?;
        Ok(config)
    }
}

impl AliasConfig {
    pub(crate) async fn load_seat_evidence(&mut self, db: &Storage) -> Result<(), AppError> {
        self.exe_caps = Some(
            db.exe_caps_list()
                .await?
                .into_iter()
                .map(|entry| ((entry.executable_id, entry.device_id), entry.caps))
                .collect(),
        );
        Ok(())
    }
}

// Scoped to one invoke; a raw transport request cannot provide a write permit.
pub(crate) struct WritePermit {
    pub seat: arr_types::ExecutionSeat,
    pub custom: bool,
    pub scope: Vec<String>,
}

tokio::task_local! {
    pub(crate) static WRITE_PERMIT: Option<WritePermit>;
}

pub(crate) fn invocation_seat(r: &ResolvedInvocation) -> arr_types::ExecutionSeat {
    arr_types::ExecutionSeat {
        executable_id: r.executable.clone(),
        alias_id: r.alias.clone(),
        effort: r.effort,
        device_id: if r.runner == RunnerKind::Local {
            "local".into()
        } else {
            r.node.clone()
        },
    }
}

pub(crate) async fn authorize_seat(
    db: &Storage,
    config: &AliasConfig,
    r: &ResolvedInvocation,
    profile: RunProfile,
) -> Result<(), AppError> {
    use arr_kernel_api::ConfirmReason;
    let seat = invocation_seat(r);
    let denied = || {
        AppError::new(
            ErrorCode::ExecutionModeForbidden,
            "Execution seat is not authorized",
        )
    };
    let pending = config
        .aliases
        .get(&r.alias)
        .and_then(|a| a.efforts.get(crate::aliases::model::effort_id(r.effort)))
        .is_some_and(|proof| proof.needs_seat_confirmation(r.effort, profile));
    if pending
        && (!config.allow_pending
            || db
                .seat_grant(&seat, ConfirmReason::UnverifiedSeat)
                .await?
                .is_none())
    {
        return Err(denied());
    }
    if profile != RunProfile::SandboxWrite {
        return Ok(());
    }
    let allowed = if r.runner == RunnerKind::Local {
        config.declares_write(&r.executable)
    } else {
        config.cnp_write_nodes.contains(&r.node) && AliasConfig::node_declares_write(&r.executable)
    };
    if !allowed {
        return Err(denied());
    }
    let key = seat.clone();
    let program = r.program.clone();
    let custom = config.custom_driver_specs.get(&key.executable_id).cloned();
    let caps = db
        .read(move |conn| {
            let tx = conn.unchecked_transaction().map_err(db_error)?;
            if key.device_id != "local" {
                check_remote(&tx, &key.executable_id, &key.device_id, true)?;
            } else if let Some(spec) = custom {
                // A frozen run must not consume a newer driver's successful re-probe.
                if !super::custom_drivers::matches_enabled(&tx, &key.executable_id, &spec)? {
                    return Ok(None);
                }
            }
            get_for_program(&tx, &key.executable_id, &key.device_id, Some(&program))
        })
        .await?
        .ok_or_else(denied)?;
    if !caps.can_edit(&seat.device_id)
        || (!caps.sandboxed(&seat.device_id)
            && db
                .seat_grant(&seat, ConfirmReason::UnsandboxedWrite)
                .await?
                .is_none())
    {
        return Err(denied());
    }
    Ok(())
}

pub fn checked_report(
    device: &str,
    report: CapsReport,
) -> Result<Vec<DriverProbeResult>, AppError> {
    if device != report.device_id {
        return Err(arr_cnp::crypto::auth_error());
    }
    Ok(report.drivers)
}

pub(crate) fn check_remote(
    conn: &Connection,
    driver: &str,
    device: &str,
    write: bool,
) -> Result<(), AppError> {
    let enabled = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM devices d JOIN device_executors e ON d.id=e.device_id
         WHERE d.enabled AND d.id=?1 AND e.driver_id=?2 AND (NOT ?3 OR
         (d.transport_kind='lan' OR (d.transport_kind='ssh' AND json_extract(d.endpoint_json,'$.mode')='asnode'))))",
        params![device, driver, write], |r| r.get::<_, bool>(0)).map_err(db_error)?;
    if !enabled {
        return Err(AppError::new(
            ErrorCode::NodeUnavailable,
            "Remote driver is not available",
        ));
    }
    Ok(())
}

pub(super) fn retain_declared(
    conn: &Connection,
    device: &str,
    probes: &[DriverProbeResult],
) -> Result<(), AppError> {
    let drivers = encode_json(&probes.iter().map(|p| &p.driver_id).collect::<Vec<_>>())?;
    conn.execute(
        "DELETE FROM device_executors WHERE device_id=?1 AND driver_id NOT IN
        (SELECT value FROM json_each(?2))",
        params![device, drivers],
    )
    .map_err(db_error)?;
    if device != "local" {
        conn.execute(
            "DELETE FROM exe_caps WHERE device_id=?1 AND executable_id NOT IN
            (SELECT value FROM json_each(?2))",
            params![device, drivers],
        )
        .map_err(db_error)?;
    }
    Ok(())
}

// Local programs have no device_executors version. Keep the resolved file
// identity private to the ledger, not in the wire caps or approval receipt.
#[derive(PartialEq, Serialize, Deserialize)]
struct LocalInstallation {
    program: PathBuf,
    len: u64,
    modified: SystemTime,
    created: Option<SystemTime>,
    #[cfg(unix)]
    unix_change: (u64, u64, i64, i64),
}

impl LocalInstallation {
    fn inspect(program: &Path) -> Option<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;

        let file = std::fs::symlink_metadata(program).ok()?;
        if !file.is_file() {
            return None;
        }
        Some(Self {
            program: program.to_owned(),
            len: file.len(),
            modified: file.modified().ok()?,
            created: file.created().ok(),
            #[cfg(unix)]
            unix_change: (file.dev(), file.ino(), file.ctime(), file.ctime_nsec()),
        })
    }
}

#[derive(PartialEq)]
enum Installation {
    Local(LocalInstallation),
    Remote(String, Option<String>),
}

fn installation(conn: &Connection, r: &ResolvedInvocation) -> Result<Installation, AppError> {
    if r.runner == RunnerKind::Local {
        return LocalInstallation::inspect(&r.program)
            .map(Installation::Local)
            .ok_or_else(invalid);
    }
    conn.query_row(
        "SELECT resolved_path,version FROM device_executors WHERE device_id=?1 AND driver_id=?2",
        params![r.node, r.executable],
        |row| Ok(Installation::Remote(row.get(0)?, row.get(1)?)),
    )
    .map_err(db_error)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredCaps {
    #[serde(flatten)]
    caps: ExeCaps,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_installation: Option<LocalInstallation>,
}

impl StoredCaps {
    fn checked(mut self, program: Option<&Path>) -> ExeCaps {
        if let Some(installed) = self.local_installation {
            if program.is_some_and(|p| p != installed.program)
                || LocalInstallation::inspect(&installed.program).as_ref() != Some(&installed)
            {
                self.caps.headless_edit.verified = None;
                self.caps.sandbox.verified = None;
            }
        }
        self.caps
    }
}

pub(crate) fn get(
    conn: &Connection,
    driver: &str,
    device: &str,
) -> Result<Option<ExeCaps>, AppError> {
    get_for_program(conn, driver, device, None)
}

fn get_for_program(
    conn: &Connection,
    driver: &str,
    device: &str,
    program: Option<&Path>,
) -> Result<Option<ExeCaps>, AppError> {
    conn.query_row(
        "SELECT caps_json FROM exe_caps WHERE executable_id=?1 AND device_id=?2",
        params![driver, device],
        |row| Ok(read_json::<StoredCaps>(row, 0)?.checked(program)),
    )
    .optional()
    .map_err(db_error)
}

fn save(
    conn: &Connection,
    driver: &str,
    device: &str,
    caps: &ExeCaps,
    local_installation: Option<LocalInstallation>,
) -> Result<(), AppError> {
    let stored = StoredCaps {
        caps: caps.clone(),
        local_installation,
    };
    let evidence = caps
        .headless_edit
        .verified
        .as_ref()
        .or(caps.supports_mcp.verified.as_ref());
    conn.execute("INSERT INTO exe_caps(executable_id,device_id,caps_json,probe_version,verified_via,verified_at)
        VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(executable_id,device_id) DO UPDATE SET
        caps_json=excluded.caps_json,probe_version=excluded.probe_version,
        verified_via=excluded.verified_via,verified_at=excluded.verified_at",
        params![driver, device, encode_json(&stored)?, ExeCaps::PROBE_VERSION,
            evidence.map(|p| &p.via), evidence.map(|p| p.at)]).map_err(db_error)?;
    Ok(())
}

fn declared_by(
    source: &str,
    write: bool,
    template: Option<arr_types::catalog::PinnedTemplate>,
    capabilities: &[String],
) -> ExeCaps {
    use arr_types::catalog::Carrier;
    let sandbox = template.and_then(|pin| match pin.profile.carrier? {
        Carrier::Native if write => Some(SandboxCap::Native {
            name: "workspace-write".into(),
            flags: pin.profile.extra_args.clone(),
        }),
        Carrier::Native | Carrier::Wrap => Some(SandboxCap::Wrappable),
    });
    let flag = |name: &str| Verified {
        declared: capabilities.iter().any(|s| s == name).then_some(true),
        declared_by: source.into(),
        verified: None,
    };
    ExeCaps {
        headless_edit: Verified {
            declared: Some(write),
            declared_by: source.into(),
            verified: None,
        },
        sandbox: Verified {
            declared: sandbox,
            declared_by: source.into(),
            verified: None,
        },
        supports_mcp: flag("mcp"),
        supports_fresh_session: flag("fresh_session"),
        supports_json_schema: flag("json_schema"),
        reads_agents_md: flag("reads_agents_md"),
        ..Default::default()
    }
}

pub(super) fn declare(
    conn: &Connection,
    device: &str,
    driver: &str,
    unchanged: bool,
) -> Result<(), AppError> {
    let template = arr_types::catalog::pinned_template(driver, "sandbox-write");
    let mut caps = declared_by(
        &format!("node:{device}"),
        AliasConfig::node_declares_write(driver),
        template,
        &[],
    );
    // Only preserve previous controller evidence for an unchanged installation.
    if unchanged {
        if let Some(previous) = get(conn, driver, device)? {
            if caps.headless_edit.declared == Some(true)
                && previous.can_edit(device)
                && previous.sandbox.declared == caps.sandbox.declared
            {
                if previous.sandboxed(device) {
                    caps.sandbox.verified = previous.sandbox.verified;
                }
                caps.headless_edit.verified = previous.headless_edit.verified;
            }
            caps.supports_mcp.verified = previous.supports_mcp.verified;
        }
    }
    save(conn, driver, device, &caps, None)
}

fn spec_caps(config: &AliasConfig, driver: &str) -> ExeCaps {
    let custom = config.custom_driver_specs.get(driver);
    let template =
        arr_types::catalog::pinned_template(driver, "sandbox-write").filter(|_| custom.is_none());
    let capabilities = custom.map_or(&[][..], |spec| spec.invoke.capabilities.as_slice());
    let mut caps = declared_by(
        "spec",
        config.declares_write(driver),
        template,
        capabilities,
    );
    if custom.is_some_and(|spec| spec.mcp_injection.is_some()) {
        caps.supports_mcp.declared = Some(true);
    }
    caps
}

fn invalid() -> AppError {
    AppError::new(
        ErrorCode::InvalidArgument,
        "Invalid capability probe target",
    )
}

impl Storage {
    /// Read the enabled declaration and its measurement in one snapshot. Never
    /// take an audit path, a registration template or evidence from a runner request.
    pub(crate) async fn mcp_for_span(
        &self,
        driver: String,
        span: String,
    ) -> Result<Option<(arr_types::drivers::DriverSpec, std::path::PathBuf)>, AppError> {
        self.read(move |conn| {
            let row = conn
                .query_row(
                    "SELECT d.spec_json, c.caps_json, s.run_id, s.task_card_id
                 FROM custom_drivers d JOIN exe_caps c ON c.executable_id=d.id
                 LEFT JOIN orchestration_steps s ON s.span_id=?2
                 WHERE d.id=?1 AND d.enabled AND c.device_id='local' AND c.probe_version=?3",
                    params![driver, span, ExeCaps::PROBE_VERSION],
                    |r| {
                        Ok((
                            read_json::<arr_types::drivers::DriverSpec>(r, 0)?,
                            read_json::<ExeCaps>(r, 1)?,
                            r.get::<_, Option<String>>(2)?,
                            r.get::<_, Option<String>>(3)?,
                        ))
                    },
                )
                .optional()
                .map_err(db_error)?;
            let Some((spec, caps, run, card)) = row else {
                return Ok(None);
            };
            if !caps.mcp_verified() || spec.id != driver || spec.mcp_injection.is_none() {
                return Ok(None);
            }
            spec.validate()?;
            let data = std::path::Path::new(conn.path().ok_or_else(invalid)?)
                .parent()
                .ok_or_else(invalid)?;
            let mut dir = dunce::canonicalize(data).map_err(|_| invalid())?;
            for part in [
                "context-mcp",
                run.as_deref().unwrap_or("standalone"),
                card.as_deref().unwrap_or("uncarded"),
            ] {
                if !arr_types::environment::valid_driver_id(part) || part.contains('.') {
                    return Err(invalid());
                }
                dir.push(part);
                match std::fs::create_dir(&dir) {
                    Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => {
                        return Err(invalid())
                    }
                    _ => {}
                }
                if !crate::paths::plain_path(&dir) || !dir.is_dir() {
                    return Err(invalid());
                }
            }
            let id = uuid::Uuid::parse_str(&span).map_err(|_| invalid())?;
            Ok(Some((spec, dir.join(format!("{id}.jsonl")))))
        })
        .await
    }

    pub async fn exe_caps_list(&self) -> Result<Vec<ExeCapsEntry>, AppError> {
        self.read(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT executable_id,device_id,caps_json FROM exe_caps
                ORDER BY executable_id,device_id",
                )
                .map_err(db_error)?;
            let rows = stmt
                .query_map([], |row| {
                    Ok(ExeCapsEntry {
                        executable_id: row.get(0)?,
                        device_id: row.get(1)?,
                        caps: read_json::<StoredCaps>(row, 2)?.checked(None),
                    })
                })
                .map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }

    pub async fn exe_caps_inventory(
        &self,
        base: &AliasConfig,
    ) -> Result<Vec<ExeCapsEntry>, AppError> {
        let config = PolicyEngine::runtime_config(self, base).await?;
        let mut entries = self.exe_caps_list().await?;
        for (id, exe) in &config.executables {
            if exe.enabled
                && exe.local_enabled
                && !entries
                    .iter()
                    .any(|row| row.executable_id == *id && row.device_id == "local")
            {
                entries.push(ExeCapsEntry {
                    executable_id: id.clone(),
                    device_id: "local".into(),
                    caps: spec_caps(&config, id),
                });
            }
        }
        Ok(entries)
    }

    pub async fn exe_caps_probe(
        &self,
        actor: ActorContext,
        req: ExeCapsProbeReq,
        base: &AliasConfig,
        runners: &RunnerSet,
    ) -> Result<ExeCapsEntry, AppError> {
        self.exe_caps_probe_with_mcp(actor, req, base, runners, None, |_, _| async {
            Err(AppError::not_implemented("drivers.probe_mcp"))
        })
        .await
    }

    /// The desktop composition root supplies the live driver adapter. No L3
    /// implementation or IPC-supplied path enters the kernel's dependency graph.
    pub async fn exe_caps_probe_with_mcp<F, Fut>(
        &self,
        actor: ActorContext,
        req: ExeCapsProbeReq,
        base: &AliasConfig,
        runners: &RunnerSet,
        sidecar: Option<std::path::PathBuf>,
        probe: F,
    ) -> Result<ExeCapsEntry, AppError>
    where
        F: FnOnce(ExecServices, McpProbe) -> Fut,
        Fut: std::future::Future<Output = Result<ExeCaps, AppError>>,
    {
        // Never hold the SQLite writer over an external process or a RemoteJob (which needs it).
        // Serialize retries, check before launching, then rederive and reauthorize at publication.
        static PROBES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _lock = PROBES.lock().await;
        let config = PolicyEngine::runtime_config(self, base).await?;
        let request = ProbeRequest {
            actor,
            req: req.clone(),
            config: config.clone(),
        };
        let ready = run_guarded(self, request.clone(), |_, tx, checked| {
            Ok(match checked {
                Ok(invocation) => {
                    let installed = installation(tx, &invocation)?;
                    let seat = invocation_seat(&invocation);
                    let prior = get_for_program(
                        tx,
                        &seat.executable_id,
                        &seat.device_id,
                        Some(&invocation.program),
                    )?;
                    let probe_base = Path::new(tx.path().ok_or_else(invalid)?)
                        .parent()
                        .ok_or_else(invalid)?
                        .to_owned();
                    Ok((invocation, installed, prior, probe_base))
                }
                Err(receipt) => Err(receipt),
            })
        })
        .await?;
        let (invocation, installed, prior, probe_base) = match ready {
            Ok(target) => target,
            Err(receipt) => return Ok(receipt),
        };
        let proof = if req.is_mcp() {
            let injection = config
                .custom_driver_specs
                .get(&req.executable_id)
                .and_then(|spec| spec.mcp_injection.clone())
                .ok_or_else(invalid)?;
            if let Some(sidecar) = sidecar {
                // uuid is built with v7 only. Feed the OS RNG into its v4 builder
                // instead of changing features in the shared dependency graph.
                use ring::rand::{SecureRandom, SystemRandom};
                let mut random = [0; 16];
                SystemRandom::new().fill(&mut random).map_err(|_| {
                    AppError::new(ErrorCode::ProcessSpawnFailed, "Cannot create MCP challenge")
                })?;
                probe(
                    runners.exec().clone(),
                    McpProbe {
                        invocation: invocation.clone(),
                        injection,
                        sidecar,
                        max_response_bytes: config.context.mcp.max_response_bytes,
                        challenge: uuid::Builder::from_random_bytes(random).into_uuid(),
                    },
                )
                .await
            } else {
                return Err(AppError::new(
                    ErrorCode::NodeUnavailable,
                    "Context MCP sidecar binary is unavailable",
                ));
            }
        } else {
            measure(runners, &invocation, probe_base).await
        };
        run_guarded(self, request, move |guard, tx, checked| {
            let current = match checked {
                Ok(current) => current,
                Err(receipt) => return Ok(receipt),
            };
            let previous = get_for_program(
                tx,
                &req.executable_id,
                &req.device_id,
                Some(&current.program),
            )?;
            let seat = invocation_seat(&current);
            if previous != prior
                || installation(tx, &current)? != installed
                || current.program != invocation.program
                || current.args != invocation.args
                || current.alias != invocation.alias
                || current.node != invocation.node
                || current.prompt_delivery != invocation.prompt_delivery
                || current.executable != req.executable_id
                || seat.device_id != req.device_id
                || seat != invocation_seat(&invocation)
            {
                return Err(invalid());
            }
            let draft = proof?;
            let caps = if req.is_mcp() {
                let mut caps = previous.unwrap_or_else(|| spec_caps(&config, &req.executable_id));
                caps.supports_mcp.declared = Some(true);
                caps.supports_mcp.verified = draft
                    .mcp_verified()
                    .then_some(draft.supports_mcp.verified)
                    .flatten();
                caps
            } else {
                let mut caps = if req.device_id == "local" {
                    let mut caps = spec_caps(&config, &req.executable_id);
                    caps.supports_mcp.verified = previous.and_then(|row| row.supports_mcp.verified);
                    caps.deliveries = vec![current.prompt_delivery];
                    caps
                } else {
                    previous.ok_or_else(invalid)?
                };
                caps.headless_edit.verified = draft
                    .can_edit(&req.device_id)
                    .then_some(draft.headless_edit.verified)
                    .flatten();
                // Replace, never merge, boundary evidence on re-probe. The controller
                // supplies the declaration; a driver cannot promote itself to Native.
                caps.sandbox.verified = draft.sandbox.verified;
                if !caps.can_edit(&req.device_id)
                    || !caps.sandboxed(&req.device_id)
                    || config.custom_driver_specs.contains_key(&req.executable_id)
                {
                    caps.sandbox.verified = None;
                }
                caps.launch = draft.launch;
                caps
            };
            let local = match installed {
                Installation::Local(file) if caps.can_edit("local") => Some(file),
                _ => None,
            };
            save(tx, &req.executable_id, &req.device_id, &caps, local)?;
            let entry = ExeCapsEntry {
                executable_id: req.executable_id.clone(),
                device_id: req.device_id.clone(),
                caps,
            };
            guard.append(
                tx,
                AuditOutcome::Succeeded,
                json!({"approvalRequest":req,
                "approvalTier":guard.action.tier,"approvalReceipt":entry}),
            )?;
            Ok(entry)
        })
        .await
    }
}

pub(crate) fn probe_invocation(
    config: &Arc<AliasConfig>,
    req: &ExeCapsProbeReq,
) -> Result<ResolvedInvocation, AppError> {
    let mcp = req.is_mcp();
    if mcp
        && (req.device_id != "local"
            || !config.context.mcp.enabled
            || config
                .custom_driver_specs
                .get(&req.executable_id)
                .is_none_or(|spec| spec.mcp_injection.is_none()))
    {
        return Err(invalid());
    }
    let neutral = config.routing.seat_mode == crate::aliases::model::SeatMode::Neutral;
    let wanted = req
        .alias_id
        .as_ref()
        .and_then(|target| target.alias_id.as_ref());
    let mut last = None;
    for slot in lane::LANES {
        let Some(role) = config.roles.get(lane::lane_code(slot)) else {
            continue;
        };
        for id in &role.aliases {
            let Some(alias) = config.aliases.get(id) else {
                continue;
            };
            if wanted.is_some_and(|wanted| wanted != id) || alias.executable != req.executable_id {
                continue;
            }
            for node in &role.nodes {
                let local = config.nodes.get(node).is_some_and(|n| n.runner == "local");
                if (local && req.device_id != "local")
                    || (!local && (mcp || node != &req.device_id))
                {
                    continue;
                }
                for effort in std::iter::once(&role.default.effort).chain(&role.efforts) {
                    if neutral && !alias.efforts.contains_key(effort) {
                        continue;
                    }
                    let Ok(level) = serde_json::from_value(json!(effort)) else {
                        continue;
                    };
                    let resolved = if mcp {
                        config
                            .resolve_with_placement(
                                lane::role(slot),
                                Some(id),
                                Some(level),
                                Some(node),
                                RunProfile::ReadOnlyChat,
                                crate::policy::PlacementCheck::Plan,
                            )
                            .map(|(invocation, _)| invocation)
                    } else {
                        config.resolve_probe(lane::role(slot), id, level, node)
                    };
                    match resolved {
                        Ok(invocation) => return Ok(invocation),
                        Err(error) => last = Some(error),
                    }
                }
            }
        }
        // Every neutral lane has the same seats. The role is only an IPC identity.
        if neutral {
            break;
        }
    }
    Err(last.unwrap_or_else(invalid))
}

async fn measure(
    runners: &RunnerSet,
    invocation: &ResolvedInvocation,
    probe_base: PathBuf,
) -> Result<ExeCaps, AppError> {
    let exec = runners.exec();
    if invocation.runner == RunnerKind::Local {
        if !matches!(invocation.prompt_delivery, PromptDelivery::Stdin { .. }) {
            return Err(AppError::new(
                ErrorCode::ExecutionModeForbidden,
                "Probe requires a headless stdin profile",
            ));
        }
        // Never hand the application data directory itself to a process launcher.
        let scratch = tempfile::tempdir_in(probe_base).map_err(|_| {
            AppError::new(
                ErrorCode::ProcessSpawnFailed,
                "Cannot stage local capability probe",
            )
        })?;
        let mut spec = SpawnSpec::new(
            invocation.program.clone(),
            scratch.path().to_owned(),
            invocation.env.clone(),
        );
        let args = invocation
            .args
            .iter()
            .map(|arg| match arg {
                ArgTemplate::Lit(arg) => Ok(arg.clone()),
                _ => Err(invalid()),
            })
            .collect::<Result<Vec<_>, _>>()?;
        spec.args = arr_types::catalog::platform_profile_args(&args, std::env::consts::OS)
            .into_iter()
            .map(Into::into)
            .collect();
        return exec
            .drivers()?
            .probe_caps(exec.process()?.as_ref(), spec)
            .await;
    }

    let transport = runners.get(&invocation.runner)?;
    if transport.remote_ext().is_none() {
        return Err(invalid());
    }
    let io = |_| {
        AppError::new(
            ErrorCode::ProcessSpawnFailed,
            "Could not stage remote edit probe",
        )
    };
    let root = tempfile::tempdir().map_err(io)?;
    let work = root.path().join("work");
    std::fs::create_dir(&work).map_err(io)?;
    for args in [
        vec!["init", "--quiet"],
        vec![
            "-c",
            "user.name=Probe",
            "-c",
            "user.email=probe@example.invalid",
            "-c",
            "core.hooksPath=disabled-hooks",
            "commit",
            "--quiet",
            "--allow-empty",
            "--no-gpg-sign",
            "-m",
            "Baseline",
        ],
    ] {
        let mut git = SpawnSpec::new("git".into(), work.clone(), invocation.env.clone());
        git.args = args.into_iter().map(Into::into).collect();
        git.timeout = Duration::from_secs(15);
        exec.probe(git, &[]).await?;
    }
    let prompt_file = root.path().join("prompt.txt");
    std::fs::write(&prompt_file, ExeCaps::EDIT_PROMPT).map_err(io)?;
    let span_id = crate::ids::new_id();
    let mut stream = transport
        .invoke(AgentInvokeRequest {
            span_id: span_id.clone(),
            resolved: invocation.clone(),
            cwd: work,
            prompt_file,
            runtime: Default::default(),
            profile: RunProfile::SandboxWrite,
        })
        .await?;
    let result = tokio::time::timeout(Duration::from_secs(120), async {
        while let Some(event) = stream.events.recv().await {
            if let RunnerEvent::Exited(exit) = event? {
                return Ok(exit.code == Some(0));
            }
        }
        Err(invalid())
    })
    .await;
    if result.is_err() {
        transport
            .abort(
                &stream.handle,
                arr_types::execution::AbortReason::UserCancel,
            )
            .await?;
    }
    if let Some(cleanup) = stream.cleanup {
        cleanup.await?;
    }
    let mut draft = ExeCaps::default();
    if result.map_err(|_| AppError::new(ErrorCode::ProcessTimeout, "Remote probe timed out"))??
        && transport
            .context_diff(&span_id)
            .await?
            .as_deref()
            .is_some_and(exact_probe_diff)
    {
        // The remote Git diff cannot attest to files outside the checkout.
        // Do not infer a sandbox proof from it or from a node's report.
        draft.headless_edit.verified = Some(VerifiedBy {
            via: format!("probe:remote:{}", invocation.node),
            at: now_utc_ms(),
            probe_version: ExeCaps::PROBE_VERSION,
        });
    }
    Ok(draft)
}

// The transport revalidates the harvested Git objects. Accept exactly one regular file,
// not a success event, a model reply, a truncated preview or a second hunk.
pub fn exact_probe_diff(diff: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(diff) else {
        return false;
    };
    let file = ExeCaps::EDIT_FILE;
    let mut lines = text.split_inclusive('\n');
    lines.next() == Some(format!("diff --git a/{file} b/{file}\n").as_str())
        && lines.next() == Some("new file mode 100644\n")
        && lines
            .next()
            .is_some_and(|line| line.starts_with("index ") && line.contains(".."))
        && lines
            .next()
            .and_then(|line| line.strip_prefix("--- "))
            .and_then(|file| file.strip_prefix('/'))
            == Some("dev/null\n")
        && lines.next() == Some(format!("+++ b/{file}\n").as_str())
        && lines.next() == Some("@@ -0,0 +1 @@\n")
        && lines.next() == Some(format!("+{}", ExeCaps::EDIT_CONTENT).as_str())
        && lines.next().is_none()
}
