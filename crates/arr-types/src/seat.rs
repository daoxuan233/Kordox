//! A slot describes work, a seat identifies a model, and evidence belongs to a device.
use crate::{
    execution::{LaunchKind, PromptDelivery},
    types::Effort,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowSlot {
    Controller,
    Planner,
    Reviewer,
    Synthesizer,
    Executor,
    Verifier,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionSeat {
    pub executable_id: String,
    pub alias_id: String,
    pub effort: Effort,
    pub device_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SeatRef {
    pub executable_id: String,
    pub alias_id: String,
    pub device_id: String,
}

impl ExecutionSeat {
    pub fn reference(&self) -> SeatRef {
        SeatRef {
            executable_id: self.executable_id.clone(),
            alias_id: self.alias_id.clone(),
            device_id: self.device_id.clone(),
        }
    }

    pub fn scope_key(&self) -> String {
        format!(
            "seat:{}/{}@{}",
            self.executable_id, self.alias_id, self.device_id
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedBy {
    pub via: String,
    pub at: i64,
    pub probe_version: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Verified<T> {
    pub declared: Option<T>,
    pub declared_by: String,
    pub verified: Option<VerifiedBy>,
}

impl<T> Default for Verified<T> {
    fn default() -> Self {
        Self {
            declared: None,
            declared_by: "spec".into(),
            verified: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SandboxCap {
    Native { name: String, flags: Vec<String> },
    Wrappable,
    None,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(default, rename_all = "camelCase")]
pub struct ExeCaps {
    pub headless_edit: Verified<bool>,
    pub sandbox: Verified<SandboxCap>,
    pub supports_fresh_session: Verified<bool>,
    pub supports_json_schema: Verified<bool>,
    pub supports_mcp: Verified<bool>,
    pub reads_agents_md: Verified<bool>,
    pub deliveries: Vec<PromptDelivery>,
    pub launch: Option<LaunchKind>,
}

impl ExeCaps {
    pub const PROBE_VERSION: u32 = 1;
    pub const EDIT_FILE: &'static str = "seat-check.txt";
    pub const EDIT_CONTENT: &'static str = "headless-edit-ok\n";
    pub const EDIT_PROMPT: &'static str =
        "Create only seat-check.txt with the single line headless-edit-ok followed by one LF. Do not modify anything else.";

    pub fn can_edit(&self, device: &str) -> bool {
        self.headless_edit.verified.as_ref().is_some_and(|proof| {
            proof.probe_version == Self::PROBE_VERSION
                && if device == "local" {
                    proof.via == "probe:local"
                } else {
                    proof.via.strip_prefix("probe:remote:") == Some(device)
                }
        })
    }

    pub fn sandboxed(&self, device: &str) -> bool {
        matches!(self.sandbox.declared, Some(SandboxCap::Native { .. }))
            && self.sandbox.verified.as_ref().is_some_and(|proof| {
                proof.probe_version == Self::PROBE_VERSION
                    && if device == "local" {
                        proof.via == "probe:local"
                    } else {
                        proof.via.strip_prefix("probe:remote:") == Some(device)
                    }
            })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ModelFamilyKey {
    pub provider: String,
    pub model_family: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum UnavailableReason {
    Offline,
    CapabilityMissing,
    ModelUnavailable,
    UserSwitched,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Persona {
    Author,
    Reviewer,
    Skeptic,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum RouteAdjustment {
    SeatUnavailable {
        slot: WorkflowSlot,
        from: SeatRef,
        to: SeatRef,
        reason: UnavailableReason,
    },
    CrossVendorFallback {
        slot: WorkflowSlot,
        from: SeatRef,
        to: SeatRef,
    },
    UnverifiedSeatUsed {
        slot: WorkflowSlot,
        seat: SeatRef,
        audit_seq: i64,
    },
    QuotaExhausted {
        slot: WorkflowSlot,
        from: SeatRef,
        to: Option<SeatRef>,
        retry_after_ms: Option<u64>,
    },
    PlacementRedirected {
        slot: WorkflowSlot,
        rule_id: String,
        from_device: String,
        to_device: String,
    },
    SmdpPersona {
        slot: WorkflowSlot,
        persona: Persona,
        effort: Option<(Effort, Effort)>,
    },
    SharedTool {
        slot: WorkflowSlot,
    },
    RestrictedSeed {
        slot: WorkflowSlot,
    },
    EffortChanged {
        slot: WorkflowSlot,
        from: Effort,
        to: Effort,
    },
    DataDriven {
        slot: WorkflowSlot,
        from: SeatRef,
        to: SeatRef,
        prefix: String,
        lower_bound_permille: u16,
        samples: u32,
        mode: DataDrivenMode,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DataDrivenMode {
    Suggested,
    Applied,
}
