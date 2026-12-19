use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::Arc,
};

use arr_ccp::wire::*;
use arr_kernel_api::{ActorContext, AuditOutcome};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine as _};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use super::{error, race, t2::Approval, CcpRouter};
use crate::{
    aliases::model::AliasConfig,
    approval::guard::{Action, CompanionAdmin, Guard},
    companion::{
        challenge, devices, invalid, pairing,
        session::{Admission, RpConfig, SessionId},
    },
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{
        OrchCancelReq, OrchDecideOptions, OrchDecideReq, ProjectWorktreeDiscardReq, Role,
        RunStartReq, RunTarget, SandboxMergeReq,
    },
    orchestrator::OrchestratorEngine,
    projects::write_lock::ProjectWriteLock,
    runner::contract::RunnerSet,
    runs::RunService,
    sandbox::worktree::WorktreeManager,
    storage::{
        repo::{approval_audit::db_error, companion_devices},
        Storage,
    },
};

pub struct MethodServices {
    pub engine: Arc<OrchestratorEngine>,
    pub config: Arc<AliasConfig>,
    pub runs: RunService,
    pub runners: RunnerSet,
    pub locks: ProjectWriteLock,
    pub worktrees: WorktreeManager,
}

type Screen = Arc<dyn Fn(&str, &str) + Send + Sync>;
pub(super) struct Methods {
    pub(super) rp: RpConfig,
    pub(super) nonces: challenge::Table,
    pub(super) show: Screen,
    pub(super) services: Option<Arc<MethodServices>>,
    paired: HashMap<String, (Option<SessionId>, pairing::Registration)>,
    refs: HashMap<SessionId, VecDeque<(String, String)>>,
}

impl Default for Methods {
    fn default() -> Self {
        Self {
            rp: RpConfig {
                rp_id: String::new(),
                allowed_origins: vec![],
            },
            nonces: Default::default(),
            show: Arc::new(|_, _| {}),
            services: None,
            paired: HashMap::new(),
            refs: HashMap::new(),
        }
    }
}

#[derive(Clone)]
pub(super) enum Call {
    Run(RunStartParams),
    Orch(OrchStartParams),
    Stop(RunStopParams),
    Decision(OrchDecideReq, Option<AckPriorRemoteJob>),
    Apply(MergeApplyParams),
    QueueApply(MergeQueueApplyParams),
    MemoryResolve(MemoryCandidateResolveParams),
    Rollback(MergeRollbackParams),
    Discard(WorktreeDiscardParams),
    Push(PushRegisterParams),
    Revoke,
    Register(DeviceWebauthnRegisterParams),
}

pub(super) fn field(name: &str, reason: &str) -> JsonRpcError {
    let mut e = error::rpc(INVALID_PARAMS);
    e.data = Some(JsonRpcErrorData::InvalidParams {
        field: name.into(),
        reason: reason.into(),
    });
    e
}

impl Call {
    pub(super) fn decode(req: JsonRpcRequest) -> Result<Self, Box<JsonRpcError>> {
        let raw = req.params.as_ref();
        match req.method.as_str() {
            RunStartParams::NAME => req.into_params().map(Self::Run),
            OrchStartParams::NAME => {
                if raw.is_some_and(|m| m.contains_key("notBefore")) {
                    return Err(Box::new(field("notBefore", "reserved")));
                }
                if let Some(m) = raw {
                    if m.get("mode") == Some(&json!("race")) {
                        if m.get("seats").and_then(Value::as_array).is_none_or(|a| {
                            let mut ids = HashSet::new();
                            !(2..=4).contains(&a.len())
                                || a.iter().any(|s| {
                                    let id = s["seatId"].as_str().unwrap_or_default().trim();
                                    id.is_empty()
                                        || !ids.insert(id)
                                        || s["model"].as_str().unwrap_or_default().trim().is_empty()
                                })
                        }) {
                            return Err(Box::new(field("seats", "invalid")));
                        }
                        if m.get("templateId").is_some_and(|v| !v.is_null()) {
                            return Err(Box::new(field("templateId", "race")));
                        }
                    }
                }
                req.into_params::<OrchStartParams>().map(Self::Orch)
            }
            RunStopParams::NAME => req.into_params().map(Self::Stop),
            DecisionResolveParams::NAME => {
                if raw.is_some_and(|m| {
                    m.contains_key("newMaxTokens")
                        != (m.get("choice") == Some(&json!("raise_budget")))
                }) {
                    return Err(Box::new(field("newMaxTokens", "choice")));
                }
                let p = req
                    .into_params::<DecisionResolveParams>()
                    .map_err(error::rpc)?;
                let choice = serde_json::from_value(json!(p.choice))
                    .map_err(|_| field("choice", "invalid"))?;
                let confirm = p
                    .confirm
                    .map(|g| serde_json::from_value(json!(g)))
                    .transpose()
                    .map_err(|_| field("confirm", "invalid"))?;
                Ok(Self::Decision(
                    OrchDecideReq {
                        run_id: p.run_id,
                        decision_id: p.decision_id,
                        request_id: p.auth.request_id,
                        rev: p.expected_rev,
                        choice,
                        confirm,
                        note: p.note,
                        options: p.new_max_tokens.map(|n| OrchDecideOptions {
                            new_max_tokens: Some(n),
                            effort_max: None,
                            confirm: None,
                            entry_id: None,
                        }),
                    },
                    p.ack_prior_remote_job,
                ))
            }
            MergeApplyParams::NAME => req.into_params().map(Self::Apply),
            MergeQueueApplyParams::NAME => {
                req.into_params::<MergeQueueApplyParams>().map(|mut p| {
                    if let Some(paths) = &mut p.approved_out_of_scope_paths {
                        paths.sort_unstable();
                        paths.dedup();
                    }
                    Self::QueueApply(p)
                })
            }
            MemoryCandidateResolveParams::NAME => req.into_params().map(Self::MemoryResolve),
            MergeRollbackParams::NAME => req.into_params().map(Self::Rollback),
            WorktreeDiscardParams::NAME => req.into_params().map(Self::Discard),
            PushRegisterParams::NAME => req.into_params().map(Self::Push),
            DeviceSelfRevokeParams::NAME => req
                .into_params::<DeviceSelfRevokeParams>()
                .map(|_| Self::Revoke),
            DeviceWebauthnRegisterParams::NAME => req.into_params().map(Self::Register),
            _ => Err(METHOD_NOT_FOUND),
        }
        .map_err(|code| Box::new(error::rpc(code)))
    }
}

impl CcpRouter {
    pub fn configure_methods(
        &mut self,
        services: MethodServices,
        rp: RpConfig,
        show: impl Fn(&str, &str) + Send + Sync + 'static,
    ) {
        self.sandbox = self.sandbox.clone().with_worktrees(&services.worktrees);
        self.methods.services = Some(Arc::new(services));
        self.configure_relying_party(rp, show);
    }

    pub fn configure_relying_party(
        &mut self,
        rp: RpConfig,
        show: impl Fn(&str, &str) + Send + Sync + 'static,
    ) {
        self.methods.nonces = Default::default();
        self.methods.rp = rp;
        self.methods.show = Arc::new(show);
    }

    pub fn bind_pairing(
        &mut self,
        id: SessionId,
        confirmed: pairing::Confirmed,
    ) -> Result<(), AppError> {
        if !self.sessions.contains(id) {
            return Err(invalid());
        }
        self.allow_registration(&confirmed, Some(id));
        Ok(())
    }

    pub(in crate::companion) fn allow_registration(
        &mut self,
        confirmed: &pairing::Confirmed,
        session: Option<SessionId>,
    ) {
        let now = (self.sessions.clock)();
        self.methods
            .paired
            .retain(|_, (_, grant)| grant.expires_at > now);
        self.methods.paired.insert(
            confirmed.device_id.clone(),
            (session, confirmed.registration.clone()),
        );
    }

    pub(in crate::companion) fn forget(&mut self, id: SessionId) {
        self.methods.nonces.forget(id);
        self.methods
            .paired
            .retain(|_, (session, _)| *session != Some(id));
        self.methods.refs.remove(&id);
    }

    pub(super) async fn search(
        &mut self,
        id: SessionId,
        a: Admission,
        req: JsonRpcRequest,
    ) -> Result<Value, AppError> {
        let project = req
            .clone()
            .into_params::<ProjectFilesSearchParams>()
            .map_err(|_| invalid())?
            .project_id;
        let hits = self.t0(id, a, req).await?;
        for path in hits["paths"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            let refs = self.methods.refs.entry(id).or_default();
            refs.push_back((project.clone(), path.to_owned()));
            if refs.len() > 4096 {
                refs.pop_front();
            }
        }
        Ok(hits)
    }

    pub(super) async fn signed(
        &mut self,
        id: SessionId,
        a: Admission,
        request: JsonRpcRequest,
    ) -> Result<Work, JsonRpcError> {
        if request.method == MemoryCandidateResolveParams::NAME
            && !request
                .params
                .as_ref()
                .is_some_and(|p| p.contains_key("auth"))
        {
            return Err(error::wire(invalid()));
        }
        self.methods.nonces.retain_live(&self.sessions, a.now);
        let call = match Call::decode(request.clone()) {
            Ok(call) => call,
            Err(e) => {
                if let Some(auth) = request.params.as_ref().and_then(|p| p.get("auth")) {
                    if let Some(nonce) = auth["webauthn"]["nonce"].as_str() {
                        self.methods.nonces.take(
                            id,
                            a.device_id(),
                            auth["requestId"].as_str().unwrap_or(""),
                            nonce,
                            a.now,
                        );
                    }
                }
                return Err(*e);
            }
        };
        let result = self.invoke(id, &a, request, call).await;
        self.finish_signed(id, a.device_id(), result)
            .map_err(|error| *error)
    }

    pub(super) fn finish_signed<T>(
        &mut self,
        id: SessionId,
        device: &str,
        result: Result<T, AppError>,
    ) -> Result<T, Box<JsonRpcError>> {
        if let Err(e) = &result {
            if e.detail
                .as_ref()
                .is_some_and(|d| d["reason"] == "WebAuthnCounterRegressed")
            {
                devices::evict(&mut self.sessions, device);
                self.forget(id);
            }
        }
        self.methods
            .nonces
            .retain_live(&self.sessions, (self.sessions.clock)());
        result.map_err(|error| Box::new(error::wire(error)))
    }

    async fn invoke(
        &mut self,
        id: SessionId,
        a: &Admission,
        request: JsonRpcRequest,
        call: Call,
    ) -> Result<Work, AppError> {
        let raw = request.params.as_ref().ok_or_else(invalid)?;
        let auth = match &call {
            Call::QueueApply(p) => p.auth.clone(),
            Call::MemoryResolve(p) => p.auth.clone(),
            _ => serde_json::from_value(raw.get("auth").cloned().ok_or_else(invalid)?)
                .map_err(|_| invalid())?,
        };
        // Envelope signature excludes auth. Verify it even when an expired nonce
        // requires a fresh first round. Never forward an unverified assertion.
        let mut envelope = request.clone();
        if let Some(Value::Object(fields)) =
            envelope.params.as_mut().and_then(|p| p.get_mut("auth"))
        {
            fields.remove("webauthn");
        }
        let mut actor = a
            .authenticate(&envelope, &self.methods.rp, None)
            .map_err(|e| {
                if matches!(call, Call::QueueApply(_) | Call::MemoryResolve(_))
                    && e.code == ErrorCode::SignatureInvalid
                {
                    invalid()
                } else {
                    e
                }
            })?;
        let ticket = auth.webauthn.as_ref().and_then(|proof| {
            self.methods
                .nonces
                .take(id, a.device_id(), &auth.request_id, &proof.nonce, a.now)
        });
        let db = self.sessions.db.clone();

        if !matches!(
            call,
            Call::Decision(..) | Call::Apply(_) | Call::Rollback(_) | Call::MemoryResolve(_)
        ) {
            let rid = auth.request_id.clone();
            let device = a.device_id().to_owned();
            let processed = db
                .read(move |c| {
                    c.query_row(
                        "SELECT EXISTS(SELECT 1 FROM approval_audit WHERE request_id=?1
                 AND actor_device_id=?2 AND outcome='succeeded')",
                        params![rid, device],
                        |r| r.get::<_, bool>(0),
                    )
                    .map_err(db_error)
                })
                .await?;
            if let Call::QueueApply(p) = &call {
                if let Some(receipt) = self
                    .queue_receipt(a, &actor, &request, p, processed)
                    .await?
                {
                    return Ok(Work::Ready(receipt));
                }
            }
            if processed {
                return Err(AppError::new(
                    ErrorCode::RequestReplayed,
                    "Request already processed",
                ));
            }
        }
        if let (Call::Decision(req, _), Some(proof), None) = (&call, &auth.webauthn, &ticket) {
            if self.replay_decision(a, &request, req, &proof.nonce).await? {
                return Ok(Work::Ready(json!({})));
            }
        }
        if let Some(t) = &ticket {
            actor = match a.authenticate(&request, &self.methods.rp, Some(&t.challenge)) {
                Ok(verified) => verified,
                Err(err) => {
                    return db
                        .guarded(
                            Guard::pending(actor, "companion.request", auth.request_id),
                            move |_, _| Err(err),
                        )
                        .await
                }
            };
        }
        if matches!(call, Call::Run(_) | Call::Orch(_)) {
            let project = raw
                .get("projectId")
                .and_then(Value::as_str)
                .ok_or_else(invalid)?;
            if !a.scopes.iter().any(|p| p == project) {
                return Err(error::outside());
            }
            let refs = raw
                .get("refs")
                .and_then(Value::as_array)
                .ok_or_else(invalid)?;
            if refs.len() > 20
                || refs.iter().any(|r| {
                    !self
                        .methods
                        .refs
                        .get(&id)
                        .into_iter()
                        .flatten()
                        .any(|(p, path)| p == project && r.as_str() == Some(path.as_str()))
                })
            {
                return Err(invalid());
            }
        }
        let approval = self
            .authorize(id, &actor, &request, &call, &auth, ticket)
            .await?;
        if auth.webauthn.is_some() && approval.is_none() {
            return Err(invalid());
        }
        let device = a.device_id().to_owned();
        let now = (self.sessions.clock)();
        match call {
            Call::Revoke => {
                devices::revoke_self(&mut self.sessions, actor).await?;
                self.forget(id);
            }
            Call::Push(p) => {
                let guard = Guard::new(
                    actor,
                    Action::CompanionAdmin(CompanionAdmin::PushRegister),
                    device.clone(),
                );
                db.guarded(guard, move |g, tx| {
                    g.authorize(tx, None)?;
                    if let Some(sub) = p.subscription {
                        let endpoint = sub.endpoint;
                        let key = sub.keys.p256dh;
                        let secret = sub.keys.auth;
                        if !endpoint.starts_with("https://")
                            || !(9..=2048).contains(&endpoint.len())
                            || !(86..=88).contains(&key.len())
                            || !(22..=24).contains(&secret.len())
                        {
                            return Err(invalid());
                        }
                        // The repository's upsert starts its own transaction. Keep quota,
                        // ownership, mutation and success audit under this guard instead.
                        let changed = tx
                            .execute(
                                "INSERT INTO companion_push_subscriptions
                             (id, device_id, endpoint, p256dh, auth_secret, created_at)
                             SELECT ?1,?2,?3,?4,?5,?6
                             WHERE (SELECT count(*) FROM companion_push_subscriptions
                                    WHERE device_id=?2 AND endpoint<>?3)<2
                             ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh,
                                auth_secret=excluded.auth_secret, failures=0
                             WHERE device_id=excluded.device_id",
                                params![new_id(), device, endpoint, key, secret, now],
                            )
                            .map_err(db_error)?;
                        if changed != 1 {
                            return Err(error::detail(
                                ErrorCode::InvalidArgument,
                                json!({"field":"subscription","reason":"limit_or_ownership"}),
                            ));
                        }
                    } else {
                        tx.execute(
                            "DELETE FROM companion_push_subscriptions WHERE device_id=?1",
                            [&device],
                        )
                        .map_err(db_error)?;
                    }
                    g.append(tx, AuditOutcome::Succeeded, json!({})).map(|_| ())
                })
                .await?;
            }
            Call::Register(p) => {
                if p.alg != -7 {
                    return Err(AppError::new(
                        ErrorCode::WebAuthnAlgUnsupported,
                        "Expected ES256",
                    ));
                }
                let grant = self
                    .methods
                    .paired
                    .get(&device)
                    .filter(|(session, _)| session.is_none_or(|bound| bound == id))
                    .map(|(_, grant)| grant.clone());
                let clock = self.sessions.clock.clone();
                let guard = Guard::new(
                    actor,
                    Action::CompanionAdmin(CompanionAdmin::WebAuthnRegister),
                    device.clone(),
                );
                let registered = device.clone();
                db.guarded(guard, move |g, tx| {
                    g.authorize(tx, None)?;
                    let missing = || {
                        error::detail(
                            ErrorCode::GuardForbidden,
                            json!({"reason":"MissingCapability"}),
                        )
                    };
                    let grant = grant.ok_or_else(missing)?;
                    let now = clock();
                    if now >= grant.expires_at
                        || !tx
                            .query_row(
                                "SELECT EXISTS(SELECT 1 FROM companion_pairings p
                         JOIN companion_devices d ON d.id=p.device_id
                         WHERE p.id=?1 AND d.id=?2 AND p.state='confirmed'
                         AND p.confirmed_at<=?3 AND p.expires_at>?3 AND d.revoked_at IS NULL
                         AND d.pubkey=?4 AND d.sign_pub_spki=?5 AND d.webauthn_cred IS NULL)",
                                params![
                                    grant.pairing_id,
                                    device,
                                    now,
                                    grant.pubkey,
                                    grant.sign_pub_spki
                                ],
                                |r| r.get::<_, bool>(0),
                            )
                            .map_err(db_error)?
                    {
                        return Err(missing());
                    }
                    if B64.decode(&p.cred_id).map_err(|_| invalid())?.is_empty() {
                        return Err(invalid());
                    }
                    arr_ccp::p256::validate_webauthn_registration(
                        &B64.decode(&p.public_key_spki).map_err(|_| invalid())?,
                        p.alg,
                    )
                    .map_err(|_| invalid())?;
                    companion_devices::set_webauthn(
                        tx,
                        &device,
                        &p.cred_id,
                        &p.public_key_spki,
                        p.alg,
                        now,
                    )?;
                    g.append(
                        tx,
                        AuditOutcome::Succeeded,
                        json!({"alg":p.alg,"transports":p.transports}),
                    )?;
                    Ok(())
                })
                .await?;
                self.methods.paired.remove(&registered);
            }
            _ => {
                return Ok(Work::Execute(Box::new(Execution {
                    actor,
                    call,
                    approval,
                    db,
                    services: self.methods.services.clone(),
                    sandbox: self.sandbox.clone(),
                    clock: self.sessions.clock.clone(),
                })))
            }
        }
        Ok(Work::Ready(json!({})))
    }

    // Never submit new work with an expired ticket. Verify the original assertion
    // against the committed challenge, then allow only the receipt inspector.
    async fn replay_decision(
        &self,
        a: &Admission,
        request: &JsonRpcRequest,
        req: &OrchDecideReq,
        nonce: &str,
    ) -> Result<bool, AppError> {
        use crate::storage::repo::decisions::DecisionSubmission;
        use sha2::{Digest, Sha256};
        let device = a.device_id().to_owned();
        let rid = req.request_id.clone();
        let db = &self.sessions.db;
        let detail: Option<String> = db.read(move |c| c.query_row(
            "SELECT a.detail_json FROM approval_audit a JOIN decisions d ON d.request_id=a.request_id
             WHERE a.actor_device_id=?1 AND a.request_id=?2 AND a.outcome='succeeded'
             AND a.webauthn_used=1 AND d.state='resolved' AND d.actor_device_id=?1
             AND json_type(a.detail_json,'$.challenge')='text' LIMIT 1",
            params![device,rid], |r|r.get(0)).optional().map_err(db_error)).await?;
        let Some(detail) = detail else {
            return Ok(false);
        };
        let meta: Value = serde_json::from_str(&detail).map_err(|_| invalid())?;
        let challenge: [u8; 32] = B64
            .decode(meta["challenge"].as_str().ok_or_else(invalid)?)
            .map_err(|_| invalid())?
            .try_into()
            .map_err(|_| invalid())?;
        let actor = a.authenticate(request, &self.methods.rp, Some(&challenge))?;
        let digest =
            crate::approval::params_digest::params_digest(&request.method, &json!(request.params))?;
        if meta["nonceId"] != hex::encode(Sha256::digest(nonce.as_bytes()))
            || meta["paramsDigest"] != hex::encode(digest)
        {
            return Err(AppError::new(
                ErrorCode::IdempotencyConflict,
                "Decision request changed",
            ));
        }
        let gate = req.confirm.clone().ok_or_else(invalid)?;
        let _flight = super::verified::InFlight::install(
            &actor,
            Approval {
                gate,
                payload: Value::Null,
                audit_meta: meta,
                factors: arr_kernel_api::CompanionFactors {
                    webauthn_challenge: challenge,
                    confirm_code: None,
                },
            },
        )?;
        Ok(db
            .inspect_decision(DecisionSubmission::new(actor, req.clone()))
            .await?
            .is_some())
    }
}

pub(super) enum Work {
    Ready(Value),
    Execute(Box<Execution>),
}

pub(super) struct Execution {
    pub(super) actor: ActorContext,
    call: Call,
    approval: Option<Approval>,
    db: Storage,
    services: Option<Arc<MethodServices>>,
    sandbox: crate::sandbox::FilesystemSandboxStore,
    clock: crate::companion::Clock,
}

impl Execution {
    pub(super) async fn execute(self) -> Result<Value, AppError> {
        let Self {
            actor,
            call,
            approval,
            db,
            services,
            sandbox,
            clock,
        } = self;
        let _flight = approval
            .clone()
            .map(|a| super::verified::InFlight::install(&actor, a))
            .transpose()?;
        let services = || services.as_deref().ok_or_else(invalid);
        match call {
            Call::Run(p) => {
                let svc = services()?;
                let (session_id, project) = session(&db, &p.project_id, p.session_id).await?;
                let res = svc
                    .runs
                    .start_prepared_as(
                        actor,
                        &db,
                        svc.config.clone(),
                        &svc.runners,
                        project,
                        RunStartReq {
                            session_id,
                            prompt: p.prompt,
                            refs: p.refs,
                            confirm: None,
                            target: RunTarget {
                                role: Role::Controller,
                                alias: p.target,
                                effort: None,
                                node: None,
                            },
                        },
                    )
                    .await?;
                return Ok(json!(RunStartResult {
                    run_id: res.span_id
                }));
            }
            Call::Orch(p) => return race::start(&db, services()?, actor, p, approval).await,
            Call::Stop(p) => {
                let run = p.run_id.clone();
                let orch = db
                    .read(move |c| {
                        c.query_row(
                            "SELECT EXISTS(SELECT 1 FROM orchestration_runs WHERE id=?1)",
                            [run],
                            |r| r.get::<_, bool>(0),
                        )
                        .map_err(db_error)
                    })
                    .await?;
                if orch {
                    services()?
                        .engine
                        .cancel_expected_as(
                            actor,
                            Some(p.expected_state),
                            OrchCancelReq {
                                run_id: p.run_id,
                                reason: None,
                            },
                        )
                        .await?;
                } else {
                    services()?
                        .runs
                        .cancel_expected_as(actor, &db, &p.run_id, Some(p.expected_state))
                        .await?;
                }
            }
            Call::Decision(req, _) => {
                let svc = services()?;
                svc.engine
                    .decide_as(actor, Some(svc.config.clone()), req)
                    .await?;
            }
            Call::Apply(p) => {
                let mut value = json!(p);
                value.as_object_mut().ok_or_else(invalid)?.remove("auth");
                value["confirm"] = json!(approval.ok_or_else(invalid)?.gate);
                let req = SandboxMergeReq::from_wire(value)?;
                let merged = sandbox
                    .with_worktrees(&services()?.worktrees)
                    .merge_outputs_as(&db, &services()?.locks, actor, req)
                    .await?;
                return Ok(json!(MergeApplyResult {
                    merge_id: merged.merge_id
                }));
            }
            Call::QueueApply(p) => {
                return super::t2::apply_queue(
                    sandbox,
                    &db,
                    &services()?.locks,
                    actor,
                    p,
                    approval.ok_or_else(invalid)?.gate,
                )
                .await;
            }
            Call::Rollback(p) => {
                let svc = services()?;
                return super::rollback::execute(
                    sandbox.with_worktrees(&svc.worktrees),
                    &db,
                    &svc.locks,
                    actor,
                    p,
                    approval.ok_or_else(invalid)?.gate,
                    clock,
                )
                .await;
            }
            Call::Discard(p) => {
                services()?
                    .worktrees
                    .discard_with_snapshot_as(
                        &db,
                        actor,
                        ProjectWorktreeDiscardReq {
                            worktree_id: p.worktree_id,
                            confirm: Some(approval.ok_or_else(invalid)?.gate),
                        },
                        p.snapshot,
                    )
                    .await?;
            }
            Call::MemoryResolve(p) => {
                if !services().is_ok_and(|s| s.engine.memory_available()) {
                    return Err(AppError::new(
                        ErrorCode::NotFound,
                        "Memory module unavailable",
                    ));
                }
                let receipt = crate::orchestrator::memory::resolve::resolve_candidate(
                    &db,
                    actor,
                    p.candidate_id,
                    p.scope,
                    Some(p.idempotency_key),
                )
                .await?;
                return Ok(json!(MemoryCandidateResolveResult {
                    candidate_id: receipt.candidate_id,
                    resolution: receipt.resolution,
                    item_id: receipt.item_id,
                    sync_state: receipt.sync_state,
                }));
            }
            Call::Revoke | Call::Push(_) | Call::Register(_) => return Err(invalid()),
        }
        Ok(json!({}))
    }
}

pub(super) async fn session(
    db: &Storage,
    project: &str,
    session: Option<String>,
) -> Result<(String, Option<String>), AppError> {
    if let Some(id) = session {
        if db
            .get_session(&id)
            .await?
            .is_none_or(|s| s.summary.project_id != project)
        {
            return Err(error::outside());
        }
        Ok((id, None))
    } else {
        Ok((new_id(), Some(project.to_owned())))
    }
}
