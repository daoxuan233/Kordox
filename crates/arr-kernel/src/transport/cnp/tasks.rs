use std::path::{Path, PathBuf};

use crate::transport::wire::{
    git, io_error,
    wire::{self, Session},
};
use arr_cnp::{node::*, types::*};
use arr_types::error::{AppError, ErrorCode};
use async_trait::async_trait;
use base64::{prelude::BASE64_STANDARD, Engine};
use tokio::io::AsyncWriteExt;

use super::{
    decode_run_event, device_routes, verify_remote_receipt, CnpTransport, Git, SupervisedGit,
};
use crate::{
    storage::repo::{cnp_tasks::CnpTask, devices::DeviceRecord, spans::RemoteSandboxTicket},
    transport::{RemoteJobTransport, Transport},
};

pub(super) struct RunReceiptGate {
    pub(super) ticket: RemoteSandboxTicket,
    pubkey: String,
}

pub(super) fn decode_job_event(
    protocol: &str,
    mut params: serde_json::Value,
) -> Result<(RunEvent, Option<SandboxReceipt>), AppError> {
    let receipt = if protocol == arr_cnp::rpc::SANDBOX_PROTOCOL_VERSION {
        params
            .as_object_mut()
            .and_then(|map| map.remove("receipt"))
            .and_then(|raw| serde_json::from_value(raw).ok())
    } else {
        None
    };
    Ok((decode_run_event(protocol, params)?, receipt))
}

impl CnpTransport {
    pub(super) async fn run_receipt_gate(
        &self,
        device: &DeviceRecord,
        id: &str,
    ) -> Result<Option<RunReceiptGate>, AppError> {
        let Some(ticket) = self.storage.remote_run_ticket(id).await? else {
            return Ok(None);
        };
        let pubkey = device.pubkey.clone().ok_or_else(crate::runner::denied)?;
        if ticket.node_id != device.id
            || ticket.job_id != id
            || ticket.verifier
            || arr_cnp::crypto::fingerprint(&pubkey)? != device.id
        {
            return Err(crate::runner::denied());
        }
        Ok(Some(RunReceiptGate { ticket, pubkey }))
    }

    pub(super) async fn check_run_receipt(
        &self,
        gate: &RunReceiptGate,
        receipt: Option<&SandboxReceipt>,
    ) -> Result<(), AppError> {
        match verify_remote_receipt(&self.storage, &gate.ticket, &gate.pubkey, receipt).await {
            Ok(()) => Ok(()),
            Err(error) => {
                self.storage.reject_remote_sandbox(&gate.ticket).await?;
                Err(error)
            }
        }
    }

    pub(super) fn task_dir(&self, id: &str) -> Result<PathBuf, AppError> {
        Ok(self
            .root
            .join("tasks")
            .join(crate::transport::wire::span_id(id)?))
    }

    pub(super) async fn harvest(
        &self,
        session: &mut Session,
        task: &CnpTask,
        gate: Option<&crate::sandbox::SeedGate>,
    ) -> Result<String, AppError> {
        self.storage.require_remote_harvest(&task.id).await?;
        if task.scope.is_some() && gate.is_none() {
            return Err(AppError::new(
                ErrorCode::GuardForbidden,
                "A recalled orchestration result needs the controller harvest gate",
            ));
        }
        let base = task.base.as_deref().ok_or_else(wire::protocol_error)?;
        let dir = self.task_dir(&task.id)?;
        let staged = tempfile::tempdir_in(&dir).map_err(io_error("Could not stage node result"))?;
        let path = staged.path().join("result.bundle");
        let mut file = tokio::fs::File::create(&path)
            .await
            .map_err(io_error("Could not stage node result"))?;
        let mut offset = 0;
        let mut head = None;
        loop {
            let chunk: BundleChunk = session
                .call(
                    HARVEST_BUNDLE,
                    HarvestBundle {
                        span_id: task.id.clone(),
                        offset,
                    },
                )
                .await?;
            if chunk.offset != offset
                || chunk.base != base
                || !git::valid_oid(&chunk.head)
                || head
                    .as_ref()
                    .is_some_and(|expected| *expected != chunk.head)
            {
                return Err(wire::protocol_error());
            }
            head = Some(chunk.head);
            let bytes = BASE64_STANDARD
                .decode(chunk.data)
                .map_err(|_| wire::protocol_error())?;
            if bytes.is_empty() || bytes.len() > BUNDLE_CHUNK_BYTES {
                return Err(wire::protocol_error());
            }
            offset += bytes.len() as u64;
            if offset > MAX_BUNDLE_BYTES {
                return Err(wire::protocol_error());
            }
            file.write_all(&bytes)
                .await
                .map_err(io_error("Could not save node result"))?;
            if chunk.done {
                break;
            }
        }
        file.sync_all()
            .await
            .map_err(io_error("Could not flush node result"))?;
        drop(file);
        let head = head.ok_or_else(wire::protocol_error)?;
        let review =
            tempfile::tempdir_in(&dir).map_err(io_error("Could not isolate node result"))?;
        let git = self.git();
        git.checkout_bundle(review.path(), &dir.join("input.bundle"), base)
            .await?;
        git.unbundle(review.path(), &path, &head).await?;
        // Review the original objects before the transport projects them to
        // regular files. Keep the transport's existing restrictions as well.
        let row = match gate {
            Some(gate) => Some(
                gate.review_bundle(&self.storage, &self.exec(), review.path(), base, &head)
                    .await?,
            ),
            None => None,
        };
        let verified = async {
            git.verify_result(review.path(), base, &head).await?;
            git.verify_scope(review.path(), base, &head, task.scope.as_deref())
                .await?;
            tokio::fs::rename(path, dir.join("result.bundle"))
                .await
                .map_err(io_error("Could not publish node result"))
        }
        .await;
        let recorded = if let Some(row) = row {
            use crate::storage::repo::card_worktrees::State;
            let next = if verified.is_ok() {
                State::Harvested
            } else {
                State::Failed
            };
            self.storage
                .transition_card_worktree(row, next)
                .await
                .map(|_| ())
        } else {
            Ok(())
        };
        // A failed bookkeeping write cannot replace a negative Git tree receipt.
        verified.and(recorded)?;
        Ok(head)
    }

    async fn read_task(&self, id: &str) -> Result<CnpTask, AppError> {
        crate::transport::wire::span_id(id)?;
        self.storage
            .cnp_task(id)
            .await?
            .filter(|task| task.transport == self.id())
            .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Remote job not found"))
    }

    async fn reconcile(&self, mut task: CnpTask) -> Result<CnpTask, AppError> {
        if !matches!(
            task.state.as_str(),
            "result_unknown" | "dispatching" | "running"
        ) || self.active.lock().await.contains_key(&task.id)
        {
            return Ok(task);
        }
        // Readback carries no signed evidence. Never reconstruct authorization
        // to harvest from a status or retry a launch after losing its session.
        if self.storage.remote_run_ticket(&task.id).await?.is_some() {
            return Ok(task);
        }
        let device = self.device(&task.node_id).await?;
        let mut session = self.session(&device).await?;
        let status: RunStatus = session
            .call(
                session.method(JOB_READBACK, TASK_READBACK),
                SpanRequest {
                    span_id: task.id.clone(),
                },
            )
            .await?;
        if status.span_id != task.id {
            return Err(wire::protocol_error());
        }
        let state = match status.state {
            RunState::Succeeded => "succeeded",
            RunState::Failed => "failed",
            RunState::Cancelled => "cancelled",
            RunState::Running | RunState::ResultUnknown => return Ok(task),
        };
        let expected = task.state.clone();
        if state == "succeeded" && task.base.is_some() && task.write {
            task.head = Some(self.harvest(&mut session, &task, None).await?);
        }
        task.state = state.into();
        task.error = status.error;
        self.storage.update_cnp_task(&task, &expected).await?;
        Ok(task)
    }

    async fn task_diff(&self, task: &CnpTask) -> Result<WorkspaceDiff, AppError> {
        let review = self.verified_harvest(task).await?;
        let (base, head) = commits(task)?;
        self.git().diff(review.path(), base, head).await
    }

    async fn verified_harvest(&self, task: &CnpTask) -> Result<tempfile::TempDir, AppError> {
        self.storage.require_remote_harvest(&task.id).await?;
        let (base, head) = commits(task)?;
        let dir = self.task_dir(&task.id)?;
        let review =
            tempfile::tempdir_in(&dir).map_err(io_error("Could not open isolated review"))?;
        verify_harvest(
            &self.git(),
            review.path(),
            &dir.join("input.bundle"),
            &dir.join("result.bundle"),
            base,
            head,
            task.scope.as_deref(),
        )
        .await?;
        Ok(review)
    }

    pub(super) async fn materialize(&self, task: &CnpTask, work: &Path) -> Result<(), AppError> {
        self.storage.require_remote_harvest(&task.id).await?;
        let (base, head) = commits(task)?;
        let scope = task.scope.as_deref().ok_or_else(wire::protocol_error)?;
        let dir = self.task_dir(&task.id)?;
        let review = tempfile::tempdir_in(&dir).map_err(io_error("Could not isolate result"))?;
        self.git()
            .checkout_bundle(review.path(), &dir.join("input.bundle"), base)
            .await?;
        self.git()
            .unbundle(review.path(), &dir.join("result.bundle"), head)
            .await?;
        self.git().verify_result(review.path(), base, head).await?;
        self.git()
            .verify_scope(review.path(), base, head, Some(scope))
            .await?;
        let mut changes = Vec::new();
        let mut total = 0;
        for path in self.git().changed_paths(review.path(), base, head).await? {
            let output = self.git().file_at(review.path(), head, &path).await?;
            total += output.as_ref().map_or(0, Vec::len);
            if total > 32 * 1024 * 1024 {
                return Err(git::conflict(
                    "Remote sandbox outputs exceed the recall limit",
                ));
            }
            changes.push((path, output));
        }
        crate::sandbox::restore_remote_outputs(work, changes)
    }

    async fn discard_one(&self, target: RemoteDiscardTarget) -> Result<String, AppError> {
        let mut task = self.read_task(&target.remote_job_id).await?;
        if matches!(
            task.state.as_str(),
            "running" | "dispatching" | "result_unknown" | "merged" | "merging"
        ) || task.project_id.as_deref().unwrap_or_default() != target.project_id
            || (!target.ref_name.is_empty() && git::result_ref(&task.id) != target.ref_name)
        {
            return Err(AppError::new(
                ErrorCode::DecisionStale,
                "Remote discard target has changed or is active",
            ));
        }
        let previous = task.state.clone();
        if previous != "discarded" {
            // A direct SSH run never creates a remote workspace.
            if let Ok(device) = self.device(&task.node_id).await {
                if !super::is_direct(&device) {
                    let mut session = self.session(&device).await?;
                    session
                        .call::<_, ()>(
                            WORKSPACE_DISCARD,
                            SpanRequest {
                                span_id: task.id.clone(),
                            },
                        )
                        .await?;
                }
            }
            match tokio::fs::remove_dir_all(self.task_dir(&task.id)?).await {
                Ok(()) => (),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                Err(error) => return Err(io_error("Could not remove staged node output")(error)),
            }
            task.state = "discarded".into();
            self.storage.update_cnp_task(&task, &previous).await?;
        }
        Ok(task.id)
    }
}

async fn verify_harvest(
    git: &Git<SupervisedGit>,
    review: &Path,
    input: &Path,
    result: &Path,
    base: &str,
    head: &str,
    scope: Option<&[String]>,
) -> Result<(), AppError> {
    git.checkout_bundle(review, input, base).await?;
    git.unbundle(review, result, head).await?;
    git.verify_result(review, base, head).await?;
    git.verify_scope(review, base, head, scope).await
}

fn commits(task: &CnpTask) -> Result<(&str, &str), AppError> {
    task.base
        .as_deref()
        .zip(task.head.as_deref())
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Task has no reviewable Git result"))
}

fn summary(task: &CnpTask) -> RemoteJobSummary {
    RemoteJobSummary {
        task_id: task.id.clone(),
        state: task.state.clone(),
        thread_id: None,
        node_id: Some(task.node_id.clone()),
        outcome: task.head.clone(),
        diagnostic_code: task.error.as_ref().map(|err| format!("{:?}", err.code)),
        report_status: Some(task.state.clone()),
        report_message: (task.state == "merged")
            .then(|| git::result_ref(&task.id))
            .or_else(|| task.error.as_ref().map(|error| error.message.clone())),
    }
}

fn confirm(confirmed: bool) -> Result<(), AppError> {
    if !confirmed {
        return Err(arr_cnp::rpc::remote_redispatch_required(
            "Confirm the remote job action",
        ));
    }
    Ok(())
}

#[async_trait]
impl RemoteJobTransport for CnpTransport {
    async fn inspect(&self, req: RemoteJobReq) -> Result<RemoteJobInspect, AppError> {
        let _lock = self.decisions.lock().await;
        let mut task = self.read_task(&req.task_id).await?;
        match self.reconcile(task.clone()).await {
            Ok(resolved) => task = resolved,
            Err(error) => {
                task.state = "result_unknown".into();
                task.error = Some(error);
            }
        }
        Ok(RemoteJobInspect { task: summary(&task),
            verification: task.base.as_ref().zip(task.head.as_ref()).map(|(base, head)|
                serde_json::json!({ "base": base, "head": head, "refName": git::result_ref(&task.id), "projectId": task.project_id })),
            recent_events: Vec::new(), events_has_more: false })
    }

    async fn diff(&self, req: RemoteJobReq) -> Result<RemoteJobDiff, AppError> {
        let _lock = self.decisions.lock().await;
        let mut task = self.read_task(&req.task_id).await?;
        let diff = self.task_diff(&task).await?;
        if task.state == "succeeded" {
            task.state = "reviewable".into();
            self.storage.update_cnp_task(&task, "succeeded").await?;
        }
        Ok(RemoteJobDiff {
            stat: Some(diff.stat),
            patch: Some(diff.patch),
            truncated: false,
            next_offset: None,
            preview_limit: None,
        })
    }

    async fn review(&self, req: RemoteJobReviewReq) -> Result<RemoteJobSummary, AppError> {
        confirm(req.confirmed)?;
        let _lock = self.decisions.lock().await;
        let mut task = self.read_task(&req.task_id).await?;
        let previous = task.state.clone();
        if !matches!(previous.as_str(), "reviewable" | "approved" | "returned") {
            return Err(AppError::new(
                ErrorCode::DecisionStale,
                "Inspect the Git diff before reviewing this task",
            ));
        }
        self.task_diff(&task).await?;
        task.state = match req.decision {
            RemoteReviewDecision::Approve => "approved",
            RemoteReviewDecision::Return => "returned",
            RemoteReviewDecision::Reject => "rejected",
        }
        .into();
        self.storage.update_cnp_task(&task, &previous).await?;
        Ok(summary(&task))
    }

    async fn merge(&self, req: RemoteJobMergeReq) -> Result<RemoteJobSummary, AppError> {
        confirm(req.confirmed)?;
        let _lock = self.decisions.lock().await;
        let mut task = self.read_task(&req.task_id).await?;
        if task.scope.is_some() {
            return Err(AppError::new(
                ErrorCode::GuardForbidden,
                "Orchestration results must use the sandbox merge with accepted harvest findings",
            ));
        }
        match task.state.as_str() {
            "merged" => return Ok(summary(&task)),
            "approved" => {
                task.state = "merging".into();
                self.storage.update_cnp_task(&task, "approved").await?;
            }
            "merging" => (),
            _ => {
                return Err(AppError::new(
                    ErrorCode::DecisionStale,
                    "Approve the reviewed Git diff before merging",
                ))
            }
        }
        let result = async {
            self.task_diff(&task).await?;
            let (base, head) = commits(&task)?;
            let root = task.root.as_deref().ok_or_else(wire::protocol_error)?;
            let _project_lock = match &task.project_id {
                Some(id) => Some(self.storage.lock_project(id).await?),
                None => None,
            };
            if let Some(id) = &task.project_id {
                if self.storage.get_project(id).await?.is_none_or(|record| {
                    record.archived_at.is_some() || Path::new(&record.project.root_path) != root
                }) {
                    return Err(AppError::new(
                        ErrorCode::DecisionStale,
                        "Project registration changed",
                    ));
                }
            }
            self.git()
                .unbundle(root, &self.task_dir(&task.id)?.join("result.bundle"), head)
                .await?;
            self.git().publish(root, &task.id, base, head).await
        }
        .await;
        if let Err(error) = result {
            task.state = "approved".into();
            self.storage.update_cnp_task(&task, "merging").await?;
            return Err(error);
        }
        task.state = "merged".into();
        self.storage.update_cnp_task(&task, "merging").await?;
        Ok(summary(&task))
    }

    async fn discard(&self, req: RemoteJobDiscardReq) -> Result<RemoteJobDiscardReport, AppError> {
        confirm(req.confirmed)?;
        let _lock = self.decisions.lock().await;
        let mut report = RemoteJobDiscardReport {
            discarded: Vec::new(),
            skipped: Vec::new(),
            errors: Vec::new(),
        };
        for target in req.targets {
            let id = target.remote_job_id.clone();
            match self.discard_one(target).await {
                Ok(id) => report.discarded.push(id),
                Err(error) if error.code == ErrorCode::DecisionStale => {
                    report.skipped.push(RemoteJobDiscardSkip {
                        remote_job_id: id,
                        reason: error.message,
                    })
                }
                Err(error) => report.errors.push(error),
            }
        }
        Ok(report)
    }

    async fn cancel(&self, req: RemoteJobCancelReq) -> Result<(), AppError> {
        self.abort(
            &arr_types::execution::ExecutionHandle {
                span_id: req.span_id,
            },
            arr_types::execution::AbortReason::UserCancel,
        )
        .await
    }

    async fn route_preview(
        &self,
        req: RemoteRoutePreviewReq,
    ) -> Result<RemoteRoutePreview, AppError> {
        self.storage
            .get_project(&req.project_id)
            .await?
            .filter(|record| record.archived_at.is_none())
            .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Project not registered"))?;
        let active = self.active.lock().await;
        let ids: Vec<_> = active.values().map(|run| run.node_id.clone()).collect();
        drop(active);
        let mut counts = std::collections::BTreeMap::<String, u32>::new();
        for id in ids {
            *counts.entry(id).or_default() += 1;
        }
        let mut candidates = Vec::new();
        for device in self
            .storage
            .list_devices()
            .await?
            .into_iter()
            .filter(|device| device.endpoint.kind() == self.id())
        {
            let (agents, _) = device_routes(
                self.storage
                    .list_device_executors(&device.id)
                    .await?
                    .into_iter()
                    .map(|row| row.probe),
            );
            let agent = match req.agent.as_ref() {
                Some(agent) => agents.into_iter().find(|candidate| candidate == agent),
                None => agents.into_iter().next(),
            };
            let mut reasons = Vec::new();
            if !device.enabled {
                reasons.push("Device is disabled".into());
            }
            if req.node.as_ref().is_some_and(|node| *node != device.id) {
                reasons.push("Different device requested".into());
            }
            if agent.is_none() {
                reasons.push("Requested driver was not found".into());
            }
            candidates.push(RemoteRouteCandidate {
                active_sessions: Some(*counts.get(&device.id).unwrap_or(&0)),
                effective_max_sessions: None,
                node_id: device.id,
                agent,
                eligible: reasons.is_empty(),
                reasons,
            });
        }
        let selected = candidates
            .iter()
            .filter(|row| row.eligible)
            .min_by_key(|row| row.active_sessions);
        Ok(RemoteRoutePreview {
            selected_node_id: selected.map(|row| row.node_id.clone()),
            selected_agent: selected.and_then(|row| row.agent.clone()),
            reason: selected
                .is_none()
                .then(|| "No eligible registered device".into()),
            candidates,
        })
    }
}

macro_rules! impl_transport {
    ($($kind:ty),+ $(,)?) => {
        $(
            #[async_trait]
            impl Transport for $kind {
                fn id(&self) -> &str { self.0.id() }

                fn capabilities(&self) -> TransportCapabilities {
                    use arr_cnp::rpc::method;
                    TransportCapabilities {
                        invoke: true, abort: true,
                        remote_jobs: [method::INSPECT, method::DIFF, method::REVIEW, method::MERGE,
                            method::DISCARD, method::CANCEL, method::ROUTE_PREVIEW].map(str::to_owned).into(),
                    }
                }

                fn remote_ext(&self) -> Option<&dyn RemoteJobTransport> { Some(&self.0) }

                fn cached_health(&self) -> Vec<NodeStatus> { self.0.cached_health() }

                fn cached_sandbox_caps(&self, device: &str) -> Option<arr_kernel_api::sandbox::SandboxCaps> {
                    self.0.cached_sandbox_caps(device)
                }

                fn cached_node_quota_scope(&self, device: &str, driver: &str, alias: &str, provider: &str) -> Option<String> {
                    self.0.cached_node_quota_scope(device, driver, alias, provider)
                }

                async fn probe_live(&self, device: &str, request: arr_cnp::node::LiveProbeRequest) -> Result<arr_cnp::node::LiveProbeResult, AppError> {
                    self.0.probe_live(device, request).await
                }

                async fn context_diff(&self, span_id: &str) -> Result<Option<Vec<u8>>, AppError> {
                    let _lock = self.0.decisions.lock().await;
                    let Some(task) = self.0.storage.cnp_task(span_id).await?
                        .filter(|task| task.transport == self.0.id() && task.head.is_some()) else {
                        return Ok(None);
                    };
                    let review = self.0.verified_harvest(&task).await?;
                    let (base, head) = commits(&task)?;
                    Ok(Some(self.0.git().context_diff(review.path(), base, head).await?))
                }

                async fn health_check(&self) -> Result<Vec<NodeStatus>, AppError> { self.0.health_check().await }

                async fn invoke(&self, req: super::AgentInvokeRequest) -> Result<super::AgentEventStream, AppError> {
                    self.0.invoke(req).await
                }

                async fn abort(&self, handle: &super::ExecutionHandle, reason: super::AbortReason) -> Result<(), AppError> {
                    self.0.abort(handle, reason).await
                }
            }
        )+
    };
}

impl_transport!(
    crate::transport::LanNodeTransport,
    crate::transport::SshTransport
);
