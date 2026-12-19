use std::{collections::HashSet, fmt};

use serde::{de, de::Error as _, Deserialize, Deserializer, Serialize};
use serde_json::Value;
use ts_rs::TS;

use crate::{
    error::{AppError, ErrorCode},
    redact::Redactor,
    types::TransportCapabilities,
};

pub const SANDBOX_PROTOCOL_VERSION: &str = "cnp/0.3";
pub const PROTOCOL_VERSION: &str = "cnp/0.2";
pub const LEGACY_PROTOCOL_VERSION: &str = "cnp/0.1";
pub const SUPPORTED_PROTOCOLS: &[&str] = &[
    SANDBOX_PROTOCOL_VERSION,
    PROTOCOL_VERSION,
    LEGACY_PROTOCOL_VERSION,
];
pub const JSON_RPC_VERSION: &str = "2.0";
pub const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

pub fn protocol_at_least(selected: &str, floor: &str) -> bool {
    let rank = |version| SUPPORTED_PROTOCOLS.iter().position(|&v| v == version);
    rank(selected)
        .zip(rank(floor))
        .is_some_and(|(selected, floor)| selected <= floor)
}

pub fn negotiate_protocol(ours: &[&str], theirs: &[&str]) -> Option<&'static str> {
    SUPPORTED_PROTOCOLS
        .iter()
        .copied()
        .find(|version| ours.contains(version) && theirs.contains(version))
}

pub fn advertised_protocol(primary: &str, protocols: &[String]) -> Option<&'static str> {
    if protocols.is_empty() {
        negotiate_protocol(SUPPORTED_PROTOCOLS, &[primary])
    } else if protocols.iter().any(|version| version == primary) {
        let offered: Vec<_> = protocols.iter().map(String::as_str).collect();
        negotiate_protocol(SUPPORTED_PROTOCOLS, &offered)
    } else {
        None
    }
}

pub fn version_unsupported() -> AppError {
    AppError::new(
        ErrorCode::CnpVersionUnsupported,
        "Unsupported or inconsistent CNP protocol version",
    )
}

pub fn check_protocol(selected: &str, primary: &str, protocols: &[String]) -> Result<(), AppError> {
    if primary == selected && advertised_protocol(primary, protocols) == Some(selected) {
        Ok(())
    } else {
        Err(version_unsupported())
    }
}

/// This action requires approval at the remote provider; there is no desktop digest to issue.
pub fn remote_redispatch_required(message: &str) -> AppError {
    let mut error = AppError::new(ErrorCode::ConfirmationRequired, message);
    error.detail = Some(serde_json::json!({"reason": "remote_redispatch", "tier": "t2"}));
    error
}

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

#[derive(Clone, Debug, Serialize, TS)]
pub struct CnpResponse {
    pub jsonrpc: String,
    pub id: u64,
    #[serde(flatten)]
    pub outcome: CnpOutcome,
}

#[derive(Clone, Debug, Serialize, TS)]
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

/// Inbound frames on connections that multiplex replies and notifications.
#[derive(Debug)]
pub enum CnpIncoming {
    Response(CnpResponse),
    Notification(CnpNotification),
}

#[derive(Default)]
struct RpcFields {
    jsonrpc: Option<String>,
    id: Option<u64>,
    method: Option<String>,
    params: Value,
    outcome: Option<CnpOutcome>,
}

struct RpcFieldsVisitor;

// A JSON-RPC error must be an object. A bare Serde struct also accepts a
// positional array; flattening here requires a map without losing duplicate keys.
#[derive(Deserialize)]
struct ErrorObject {
    #[serde(flatten)]
    error: CnpError,
}

impl<'de> de::Visitor<'de> for RpcFieldsVisitor {
    type Value = RpcFields;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a CNP object with unique top-level fields")
    }

    fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<RpcFields, A::Error> {
        let mut fields = RpcFields::default();
        let mut seen = HashSet::new();
        // Check keys on the original map; going through Value would silently
        // overwrite duplicates before we could distinguish a peer rejection.
        while let Some(key) = map.next_key::<String>()? {
            if seen.contains(&key) {
                return Err(A::Error::custom("duplicate CNP field"));
            }
            match key.as_str() {
                "jsonrpc" => fields.jsonrpc = Some(map.next_value()?),
                "id" => fields.id = Some(map.next_value()?),
                "method" => fields.method = Some(map.next_value()?),
                "params" => fields.params = map.next_value()?,
                "result" | "error" if fields.outcome.is_some() => {
                    return Err(A::Error::custom("conflicting CNP outcomes"));
                }
                "result" => {
                    fields.outcome = Some(CnpOutcome::Success {
                        result: map.next_value()?,
                    })
                }
                "error" => {
                    fields.outcome = Some(CnpOutcome::Failure {
                        error: map.next_value::<ErrorObject>()?.error,
                    })
                }
                _ => {
                    // Even discarded extensions must contain valid UTF-8 JSON.
                    map.next_value::<Value>()?;
                }
            }
            seen.insert(key);
        }
        Ok(fields)
    }
}

impl<'de> Deserialize<'de> for CnpOutcome {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_map(RpcFieldsVisitor)?
            .outcome
            .ok_or_else(|| D::Error::custom("missing CNP outcome"))
    }
}

impl<'de> Deserialize<'de> for CnpIncoming {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let fields = d.deserialize_map(RpcFieldsVisitor)?;
        let jsonrpc = fields
            .jsonrpc
            .ok_or_else(|| D::Error::missing_field("jsonrpc"))?;
        match (fields.id, fields.method, fields.outcome) {
            (Some(id), None, Some(outcome)) => Ok(Self::Response(CnpResponse {
                jsonrpc,
                id,
                outcome,
            })),
            (None, Some(method), None) => Ok(Self::Notification(CnpNotification {
                jsonrpc,
                method,
                params: fields.params,
            })),
            _ => Err(D::Error::custom("expected a CNP reply or notification")),
        }
    }
}

impl<'de> Deserialize<'de> for CnpResponse {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        match CnpIncoming::deserialize(d)? {
            CnpIncoming::Response(reply) => Ok(reply),
            CnpIncoming::Notification(_) => Err(D::Error::custom("expected a CNP reply")),
        }
    }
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
            .unwrap_or_else(|| AppError::new(ErrorCode::RemoteUnavailable, error.message))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub protocol_version: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub protocols: Vec<String>,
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
    const JOB_PREFIX: &str = "remote_job.";

    pub const HEALTH: &str = "transport.health";
    pub const INVOKE: &str = "transport.invoke";
    pub const ABORT: &str = "transport.abort";
    pub const EVENT: &str = "transport.event";
    pub const INSPECT: &str = "remote_job.inspect";
    pub const DIFF: &str = "remote_job.diff";
    pub const REVIEW: &str = "remote_job.review";
    pub const MERGE: &str = "remote_job.merge";
    pub const DISCARD: &str = "remote_job.discard";
    pub const CANCEL: &str = "remote_job.cancel";
    pub const ISO_GC: &str = "remote_job.iso_gc";
    pub const ROUTE_PREVIEW: &str = "remote_job.route_preview";

    pub const REMOTE_JOBS: &[&str] = &[
        INSPECT,
        DIFF,
        REVIEW,
        MERGE,
        DISCARD,
        CANCEL,
        ISO_GC,
        ROUTE_PREVIEW,
    ];

    /// Only dispatch a job method explicitly advertised by the sidecar.
    pub fn advertised_job_method<'a>(canonical: &str, advertised: &'a [String]) -> Option<&'a str> {
        canonical.strip_prefix(JOB_PREFIX)?;
        advertised
            .iter()
            .find(|name| name.as_str() == canonical)
            .map(String::as_str)
    }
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
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct UnsignedManifest<'a> {
            id: &'a str,
            name: &'a str,
            version: &'a str,
            protocol_version: &'a str,
            #[serde(skip_serializing_if = "<[String]>::is_empty")]
            protocols: &'a [String],
            min_core_version: &'a str,
            entrypoint: &'a str,
            args: &'a [String],
            transports: &'a [String],
            capabilities: &'a TransportCapabilities,
            #[serde(skip_serializing_if = "Option::is_none")]
            sha256: Option<&'a str>,
        }
        let mut payload = serde_json::to_vec(&UnsignedManifest {
            id: &self.id,
            name: &self.name,
            version: &self.version,
            protocol_version: &self.protocol_version,
            protocols: &self.protocols,
            min_core_version: &self.min_core_version,
            entrypoint: &self.entrypoint,
            args: &self.args,
            transports: &self.transports,
            capabilities: &self.capabilities,
            sha256: self.sha256.as_deref(),
        })?;
        payload.extend_from_slice(binary_sha256);
        Ok(payload)
    }
}

#[cfg(test)]
mod tests {
    use super::method::{advertised_job_method, DIFF, DISCARD, REMOTE_JOBS};
    use super::{
        check_protocol, negotiate_protocol, CnpIncoming, CnpOutcome, CnpResponse,
        LEGACY_PROTOCOL_VERSION, PROTOCOL_VERSION, SUPPORTED_PROTOCOLS,
    };

    #[test]
    fn rpc_outcomes_require_exactly_one_top_level_result_or_error() -> serde_json::Result<()> {
        let error = r#""error":{"code":-32602,"message":"invalid model"}"#;
        for fields in [
            String::new(),
            r#","result":null,"res\u0075lt":true"#.into(),
            format!(",{error},{error}"),
            format!(r#","result":null,{error}"#),
            format!(r#",{error},"result":null"#),
            format!(r#","result":null,"result":false,{error}"#),
            r#","result":1,"error":null"#.into(),
            r#","error":null"#.into(),
            r#","error":[-32602,"invalid model",null]"#.into(),
            r#","result":true,"ext":1,"ext":2"#.into(),
        ] {
            let reply = format!(r#"{{"jsonrpc":"2.0","id":1{fields}}}"#);
            assert!(
                serde_json::from_str::<CnpResponse>(&reply).is_err(),
                "{reply}"
            );
            assert!(
                serde_json::from_str::<CnpIncoming>(&reply).is_err(),
                "{reply}"
            );
            let outcome = format!("{{{}}}", fields.trim_start_matches(','));
            assert!(
                serde_json::from_str::<CnpOutcome>(&outcome).is_err(),
                "{outcome}"
            );
        }
        for result in ["null", r#"{"result":1,"error":2}"#] {
            let reply = format!(r#"{{"jsonrpc":"2.0","ext":true,"id":1,"result":{result}}}"#);
            assert!(matches!(
                serde_json::from_str::<CnpResponse>(&reply)?.outcome,
                CnpOutcome::Success { .. }
            ));
        }
        let reply = format!(r#"{{"jsonrpc":"2.0","id":1,{error}}}"#);
        assert!(matches!(
            serde_json::from_str::<CnpResponse>(&reply)?.outcome,
            CnpOutcome::Failure { .. }
        ));
        Ok(())
    }

    #[test]
    fn negotiation_is_order_independent_and_requires_intersection() {
        assert_eq!(
            negotiate_protocol(
                SUPPORTED_PROTOCOLS,
                &[LEGACY_PROTOCOL_VERSION, PROTOCOL_VERSION]
            ),
            Some(PROTOCOL_VERSION)
        );
        assert_eq!(
            negotiate_protocol(SUPPORTED_PROTOCOLS, &[LEGACY_PROTOCOL_VERSION]),
            Some(LEGACY_PROTOCOL_VERSION)
        );
        assert_eq!(negotiate_protocol(SUPPORTED_PROTOCOLS, &["cnp/0.4"]), None);
        assert!(check_protocol(LEGACY_PROTOCOL_VERSION, LEGACY_PROTOCOL_VERSION, &[]).is_ok());
        let dual = [LEGACY_PROTOCOL_VERSION.into(), PROTOCOL_VERSION.into()];
        assert!(check_protocol(LEGACY_PROTOCOL_VERSION, LEGACY_PROTOCOL_VERSION, &dual).is_err());
        assert!(check_protocol(PROTOCOL_VERSION, LEGACY_PROTOCOL_VERSION, &dual).is_err());
    }

    #[test]
    fn requires_an_exact_advertised_job_method() {
        for &canonical in REMOTE_JOBS {
            let advertised = [canonical.into()];
            assert_eq!(
                advertised_job_method(canonical, &advertised),
                Some(canonical)
            );
        }
        assert_eq!(advertised_job_method(DISCARD, &[DIFF.into()]), None);
    }

    #[test]
    fn v03_is_the_ceiling_not_the_minimum() {
        use super::{advertised_protocol, protocol_at_least, SANDBOX_PROTOCOL_VERSION};

        assert_eq!(SUPPORTED_PROTOCOLS.first(), Some(&SANDBOX_PROTOCOL_VERSION));
        assert_eq!(
            negotiate_protocol(
                SUPPORTED_PROTOCOLS,
                &[PROTOCOL_VERSION, SANDBOX_PROTOCOL_VERSION]
            ),
            Some(SANDBOX_PROTOCOL_VERSION)
        );
        assert!(protocol_at_least(
            SANDBOX_PROTOCOL_VERSION,
            PROTOCOL_VERSION
        ));
        assert!(protocol_at_least(PROTOCOL_VERSION, PROTOCOL_VERSION));
        assert!(!protocol_at_least(
            PROTOCOL_VERSION,
            SANDBOX_PROTOCOL_VERSION
        ));
        assert!(!protocol_at_least(
            LEGACY_PROTOCOL_VERSION,
            PROTOCOL_VERSION
        ));
        assert!(!protocol_at_least("cnp/0.4", LEGACY_PROTOCOL_VERSION));
        assert!(!protocol_at_least(SANDBOX_PROTOCOL_VERSION, "cnp/0.4"));
        assert_eq!(
            advertised_protocol(PROTOCOL_VERSION, &[]),
            Some(PROTOCOL_VERSION)
        );
        assert_eq!(
            advertised_protocol(SANDBOX_PROTOCOL_VERSION, &[PROTOCOL_VERSION.into()]),
            None
        );
    }
}
