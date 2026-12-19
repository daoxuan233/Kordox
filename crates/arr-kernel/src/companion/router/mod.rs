pub(super) mod error;
mod race;
mod rollback;
mod t0;
mod t1;
mod t2;
mod t3;
mod verified;
pub use t1::MethodServices;
pub(crate) use verified::{dispatch_context, verified_audit_meta, verified_factors};

use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
};

#[doc(hidden)]
pub fn review_for_test(
    _: arr_kernel_api::TestOnly,
    request: JsonRpcRequest,
    attempt: u32,
) -> Result<serde_json::Value, AppError> {
    t2::review_for_test(request, attempt)
}

#[doc(hidden)]
pub fn summary_for_test(
    _: arr_kernel_api::TestOnly,
    payload: serde_json::Value,
) -> Result<serde_json::Value, AppError> {
    super::challenge::abbreviated(payload)
}

use arr_ccp::wire::{
    CompanionPingParams, JsonRpcError, JsonRpcRequest, JsonRpcResponse, MethodParams, MethodTier,
    RpcVersion, METHODS, METHOD_NOT_FOUND,
};
use arr_kernel_api::companion::TransportStatus;

use super::{
    session::{Routes, SessionId, Sessions},
    Clock,
};
use crate::{error::AppError, paths::AppPaths, sandbox::FilesystemSandboxStore, storage::Storage};

#[doc(hidden)]
pub const M4_FAIL_CLOSED: &[&str] = &[];

// Admission and the route counter have one linearization point. The high bit
// seals the count even when shutdown races a worker on another runtime thread.
#[derive(Default)]
pub(crate) struct ShutdownGate(AtomicU64);

impl ShutdownGate {
    const CLOSED: u64 = 1 << 63;

    pub(super) fn close(&self) {
        self.0.fetch_or(Self::CLOSED, Ordering::AcqRel);
    }

    pub(super) fn closed(&self) -> bool {
        self.0.load(Ordering::Acquire) & Self::CLOSED != 0
    }

    pub(super) fn calls(&self) -> u64 {
        self.0.load(Ordering::Acquire) & !Self::CLOSED
    }

    fn admit_route(&self) -> bool {
        self.0
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |value| {
                (value < Self::CLOSED - 1).then(|| value + 1)
            })
            .is_ok()
    }
}

fn shutting_down() -> JsonRpcError {
    JsonRpcError {
        code: arr_ccp::wire::BUSINESS_ERROR,
        message: "APP_EXIT".into(),
        data: None,
    }
}

pub struct CcpRouter {
    methods: t1::Methods,
    sessions: Sessions,
    sandbox: FilesystemSandboxStore,
    pub routes: Routes,
    previews: u64,
}

impl CcpRouter {
    pub fn new(db: Storage, paths: &AppPaths, clock: Clock) -> Self {
        Self {
            methods: t1::Methods::default(),
            sessions: Sessions::new(db, &paths.data_dir, clock),
            sandbox: FilesystemSandboxStore::new(paths),
            routes: Routes {
                status: TransportStatus {
                    udp_port: None,
                    dtls_fp: None,
                    relay_connected: false,
                },
                direct_host: None,
                tailnet_wss: None,
            },
            previews: 0,
        }
    }

    pub fn sessions(&mut self) -> &mut Sessions {
        &mut self.sessions
    }

    pub(crate) fn gate(&self) -> Arc<ShutdownGate> {
        self.sessions.gate.clone()
    }

    pub fn close_gate(&self) {
        self.sessions.gate.close();
    }

    pub fn route_calls(&self) -> u64 {
        self.sessions.gate.calls()
    }

    pub fn preview_calls(&self) -> u64 {
        self.previews
    }

    /// Plaintext inside an established Noise transport. No batch or notification dispatch.
    pub async fn handle(&mut self, id: SessionId, bytes: &[u8]) -> Vec<u8> {
        if !self.sessions.gate.admit_route() {
            return failure(None, shutting_down());
        }
        let (rid, work) = self.prepare(id, bytes).await;
        let result = match work {
            Ok(t1::Work::Ready(value)) => Ok(value),
            Ok(t1::Work::Execute(job)) => {
                let device = job.actor.device_id().unwrap_or_default().to_owned();
                self.finish_signed(id, &device, job.execute().await)
                    .map_err(|error| *error)
            }
            Err(error) => Err(error),
        };
        Self::encode(rid, result)
    }

    pub(super) async fn handle_shared(
        router: &tokio::sync::Mutex<Self>,
        gate: &ShutdownGate,
        id: SessionId,
        bytes: &[u8],
    ) -> Vec<u8> {
        if gate.closed() {
            return failure(None, shutting_down());
        }
        let (rid, work) = {
            let mut router = router.lock().await;
            if !router.sessions.gate.admit_route() {
                return failure(None, shutting_down());
            }
            router.prepare(id, bytes).await
        };
        let result = match work {
            Ok(t1::Work::Ready(value)) => Ok(value),
            Ok(t1::Work::Execute(job)) => {
                let device = job.actor.device_id().unwrap_or_default().to_owned();
                let result = job.execute().await;
                router
                    .lock()
                    .await
                    .finish_signed(id, &device, result)
                    .map_err(|error| *error)
            }
            Err(error) => Err(error),
        };
        Self::encode(rid, result)
    }

    async fn prepare(
        &mut self,
        id: SessionId,
        bytes: &[u8],
    ) -> (Option<String>, Result<t1::Work, JsonRpcError>) {
        let request = JsonRpcRequest::decode(bytes);
        let rid = request.as_ref().ok().map(|r| r.id.clone());
        // Unwired methods are indistinguishable from unknown methods, even
        // with malformed params. Never enter signed()'s nonce cleanup path.
        if request
            .as_ref()
            .is_ok_and(|r| M4_FAIL_CLOSED.contains(&r.method.as_str()))
        {
            return (rid, Err(error::rpc(METHOD_NOT_FOUND)));
        }
        let activity = request.as_ref().is_ok_and(|r| {
            !matches!(
                r.method.as_str(),
                CompanionPingParams::NAME
                    | arr_ccp::wire::EvidenceGetParams::NAME
                    | arr_ccp::wire::RaceReportGetParams::NAME
                    | arr_ccp::wire::MemoryCandidatesListParams::NAME
            )
        });
        let result = async {
            let admission = self
                .sessions
                .admit(id, activity)
                .await
                .map_err(error::wire)?;
            let request = request.map_err(error::rpc)?;
            match METHODS
                .iter()
                .find(|m| m.name == request.method)
                .map(|m| m.tier)
            {
                Some(MethodTier::T0)
                    if request.method == arr_ccp::wire::ProjectFilesSearchParams::NAME =>
                {
                    self.search(id, admission, request)
                        .await
                        .map(t1::Work::Ready)
                        .map_err(error::wire)
                }
                Some(MethodTier::T0) => self
                    .t0(id, admission, request)
                    .await
                    .map(t1::Work::Ready)
                    .map_err(error::wire),
                Some(_) => self.signed(id, admission, request).await,
                _ => Err(error::rpc(METHOD_NOT_FOUND)),
            }
        }
        .await;
        (rid, result)
    }

    fn encode(rid: Option<String>, result: Result<serde_json::Value, JsonRpcError>) -> Vec<u8> {
        match result {
            Ok(result) => {
                let response = JsonRpcResponse::Success {
                    jsonrpc: RpcVersion::V2,
                    id: rid.clone().unwrap_or_default(),
                    result,
                };
                response
                    .encode()
                    .unwrap_or_else(|_| failure(rid, error::rpc(-32603)))
            }
            Err(error) => failure(rid, error),
        }
    }

    pub fn decode_frame<'a>(
        &self,
        bytes: &'a [u8],
    ) -> Result<(arr_ccp::frame::FrameKind, &'a [u8]), AppError> {
        use arr_ccp::frame::{self, FrameError};
        frame::decode(bytes).map_err(|e| match e {
            FrameError::BadVersion => error::detail(
                crate::error::ErrorCode::ProtocolVersion,
                serde_json::json!({"supported":[frame::VERSION]}),
            ),
            _ => super::invalid(),
        })
    }
}

fn failure(id: Option<String>, error: JsonRpcError) -> Vec<u8> {
    JsonRpcResponse::Error {
        jsonrpc: RpcVersion::V2,
        id,
        error,
    }
    .encode()
    .unwrap_or_else(|_| {
        br#"{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"Internal error"}}"#
            .to_vec()
    })
}
