use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::{
    error::{AppError, ErrorCode},
    redact::Redactor,
    types::TransportCapabilities,
};

pub const PROTOCOL_VERSION: &str = "cnp/0.1";
pub const JSON_RPC_VERSION: &str = "2.0";
pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
pub struct CnpRequest {
    pub jsonrpc: String,
    pub id: u64,
    pub method: String,
    #[serde(default)]
    #[ts(type = "unknown")]
    pub params: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
pub struct CnpNotification {
    pub jsonrpc: String,
    pub method: String,
    #[serde(default)]
    #[ts(type = "unknown")]
    pub params: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
pub struct CnpResponse {
    pub jsonrpc: String,
    pub id: u64,
    #[serde(flatten)]
    pub outcome: CnpOutcome,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum CnpOutcome {
    Success {
        #[ts(type = "unknown")]
        result: Value,
    },
    Failure {
        error: CnpError,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
pub struct CnpError {
    pub code: i32,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "unknown")]
    pub data: Option<Value>,
}

impl From<AppError> for CnpError {
    fn from(error: AppError) -> Self {
        Self {
            code: -32000,
            message: Redactor::diagnostics().text(&error.message),
            data: serde_json::to_value(error).ok(),
        }
    }
}

impl From<CnpError> for AppError {
    fn from(error: CnpError) -> Self {
        error
            .data
            .and_then(|data| serde_json::from_value(data).ok())
            .unwrap_or_else(|| AppError::new(ErrorCode::BridgeUnavailable, error.message))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub protocol_version: String,
    pub min_core_version: String,
    pub entrypoint: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub transports: Vec<String>,
    pub capabilities: TransportCapabilities,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
}

pub mod method {
    pub const HEALTH: &str = "transport.health";
    pub const INVOKE: &str = "transport.invoke";
    pub const ABORT: &str = "transport.abort";
    pub const EVENT: &str = "transport.event";
    pub const INSPECT: &str = "remote_task.inspect";
    pub const DIFF: &str = "remote_task.diff";
    pub const REVIEW: &str = "remote_task.review";
    pub const MERGE: &str = "remote_task.merge";
    pub const DISCARD: &str = "remote_task.discard";
    pub const CANCEL: &str = "remote_task.cancel";
    pub const ISO_GC: &str = "remote_task.iso_gc";
    pub const ROUTE_PREVIEW: &str = "remote_task.route_preview";
    pub const LEGACY_SYNC_PAUSE: &str = "remote_task.legacy_sync_pause";

    pub const REMOTE_TASKS: &[&str] = &[
        INSPECT,
        DIFF,
        REVIEW,
        MERGE,
        DISCARD,
        CANCEL,
        ISO_GC,
        ROUTE_PREVIEW,
        LEGACY_SYNC_PAUSE,
    ];
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct InvocationEvent {
    pub request_id: u64,
    pub event: crate::execution::RunnerEvent,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct InvokeAbort {
    pub span_id: String,
    pub reason: crate::execution::AbortReason,
}

#[derive(Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TransportParams<T> {
    pub transport_id: String,
    pub request: T,
}

impl PluginManifest {
    /// Ed25519 signs compact JSON without the signature field followed by the
    /// raw SHA-256 digest of the installed executable.
    pub fn signing_payload(&self, binary_sha256: &[u8]) -> Result<Vec<u8>, serde_json::Error> {
        let mut unsigned = self.clone();
        unsigned.signature = None;
        let mut payload = serde_json::to_vec(&unsigned)?;
        payload.extend_from_slice(binary_sha256);
        Ok(payload)
    }
}
