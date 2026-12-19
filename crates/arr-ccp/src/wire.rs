use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::error::CcpErrorData;
pub(crate) mod check;
mod methods;
pub use methods::*;

pub const MAX_RESPONSE_BYTES: usize = 60 * 1024;
pub const PARSE_ERROR: i32 = -32700;
pub const INVALID_REQUEST: i32 = -32600;
pub const METHOD_NOT_FOUND: i32 = -32601;
pub const INVALID_PARAMS: i32 = -32602;
pub const BUSINESS_ERROR: i32 = -32000;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, TS)]
pub enum RpcVersion {
    #[serde(rename = "2.0")]
    V2,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct JsonRpcRequest {
    pub jsonrpc: RpcVersion,
    #[serde(with = "check::id")]
    #[ts(as = "String")]
    pub id: String,
    pub method: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "check::present"
    )]
    #[ts(optional, type = "Record<string, unknown>")]
    pub params: Option<serde_json::Map<String, Value>>,
}

impl JsonRpcRequest {
    pub fn decode(bytes: &[u8]) -> Result<Self, i32> {
        if bytes.iter().copied().find(|b| !b.is_ascii_whitespace()) == Some(b'[') {
            return Err(INVALID_REQUEST);
        }
        serde_json::from_slice(bytes).map_err(|e| {
            if e.is_data() {
                INVALID_REQUEST
            } else {
                PARSE_ERROR
            }
        })
    }

    pub fn into_params<P: MethodParams>(self) -> Result<P, i32> {
        if self.method != P::NAME {
            return Err(METHOD_NOT_FOUND);
        }
        serde_json::from_value(Value::Object(self.params.unwrap_or_default()))
            .map_err(|_| INVALID_PARAMS)
    }
}

pub trait MethodParams: DeserializeOwned + TS + 'static {
    const NAME: &'static str;
    type Result: TS + 'static;
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum JsonRpcErrorData {
    Business(CcpErrorData),
    InvalidParams { field: String, reason: String },
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
pub struct JsonRpcError {
    pub code: i32,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub data: Option<JsonRpcErrorData>,
}

impl JsonRpcError {
    pub fn business(message: String, data: CcpErrorData) -> Self {
        Self {
            code: BUSINESS_ERROR,
            message,
            data: Some(JsonRpcErrorData::Business(data)),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(untagged, deny_unknown_fields)]
pub enum JsonRpcResponse {
    Success {
        jsonrpc: RpcVersion,
        #[serde(with = "check::id")]
        #[ts(as = "String")]
        id: String,
        #[ts(type = "unknown")]
        result: Value,
    },
    Error {
        jsonrpc: RpcVersion,
        #[serde(with = "check::error_id")]
        #[ts(as = "Option<String>")]
        id: Option<String>,
        error: JsonRpcError,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResponseError {
    TooLarge,
    Invalid,
}

impl JsonRpcResponse {
    pub fn encode(&self) -> Result<Vec<u8>, ResponseError> {
        let bytes = serde_json::to_vec(self).map_err(|_| ResponseError::Invalid)?;
        if bytes.len() > MAX_RESPONSE_BYTES {
            return Err(ResponseError::TooLarge);
        }
        Ok(bytes)
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, ResponseError> {
        if bytes.len() > MAX_RESPONSE_BYTES {
            return Err(ResponseError::TooLarge);
        }
        if bytes.iter().copied().find(|b| !b.is_ascii_whitespace()) != Some(b'{') {
            return Err(ResponseError::Invalid);
        }
        serde_json::from_slice(bytes).map_err(|_| ResponseError::Invalid)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(tag = "method", deny_unknown_fields)]
pub enum ServerNotification {
    #[serde(rename = "inbox.event")]
    InboxEvent {
        jsonrpc: RpcVersion,
        params: InboxEvent,
    },
    #[serde(rename = "paths.changed")]
    PathsChanged {
        jsonrpc: RpcVersion,
        params: PathsChanged,
    },
    #[serde(rename = "session.closing")]
    SessionClosing {
        jsonrpc: RpcVersion,
        params: SessionClosing,
    },
}
