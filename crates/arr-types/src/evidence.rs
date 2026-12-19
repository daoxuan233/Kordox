//! Wire data only. The kernel owns assembly, canonicalization and sealing.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const SCHEMA: &str = "kordox.evidence/1";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceBundleV1 {
    pub schema: String,
    pub subject: Subject,
    pub merged_verifier: MergedVerifier,
    pub adversarial: Option<Adversarial>,
    pub review_ledger: Vec<ReviewLedgerItem>,
    pub harvest_gate: HarvestGate,
    pub contracts: Option<Contracts>,
    pub mutation: Option<()>,
    pub repro: Repro,
    pub bypasses: Vec<Bypass>,
    pub truncated: Vec<Truncated>,
    pub generated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Subject {
    pub project_id: String,
    pub queue_id: String,
    pub batch_id: String,
    pub base_commit: String,
    pub integration_commit: String,
    pub target_head_before: Option<String>,
    pub target_state_before: Option<String>,
    pub cards: Vec<SubjectCard>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubjectCard {
    pub run_id: String,
    pub task_card_id: String,
    pub attempt: u32,
    pub harvest_sha: String,
    pub outputs_digest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedVerifier {
    pub profile_id: Option<String>,
    pub sandbox: Option<VerifierSandbox>,
    pub checks: Vec<VerifierCheck>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VerifierSandbox {
    pub fs: Option<String>,
    pub net: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifierCheck {
    pub check_id: String,
    pub state: String,
    pub exit_code: Option<i32>,
    pub duration_ms: Option<u64>,
    pub log_sha256: Option<String>,
    pub log_bytes: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Adversarial {
    pub authors: u32,
    pub frozen_suites: Vec<FrozenSuite>,
    pub tests: AdversarialTests,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FrozenSuite {
    pub author: String,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdversarialTests {
    pub valid: u32,
    pub passed: u32,
    pub flaky: u32,
    pub invalid: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewLedgerItem {
    pub snapshot_sha256: Option<String>,
    pub path: Option<String>,
    pub lines: Option<Vec<[u32; 2]>>,
    pub reviewer_slot: Option<String>,
    pub provider: Option<String>,
    pub verdict: Option<String>,
    pub evidence_ref: Option<String>,
    pub verified_command: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HarvestGate {
    pub findings: Vec<HarvestFinding>,
    pub open: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarvestFinding {
    pub check_id: String,
    pub class: String,
    pub resolution: String,
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Contracts {
    pub deltas: Vec<ContractDelta>,
    pub notices: u32,
    pub coverage: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContractDelta {
    pub path: String,
    pub symbol: String,
    pub change: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Repro {
    pub commit: String,
    pub commands: Option<Vec<Vec<String>>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bypass {
    pub audit_seq: i64,
    pub action: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Truncated {
    Missing { field: String, reason: String },
    Omitted { field: String, omitted: u64 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceReportView {
    pub schema: String,
    pub bundle_sha256: String,
    pub integration_commit: String,
    pub summary: EvidenceSummary,
    #[ts(inline)]
    pub report_state: ReportState,
    pub markdown: Option<String>,
    pub markdown_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceSummary {
    #[ts(inline)]
    pub verifier: VerifierSummary,
    #[ts(inline)]
    pub adversarial: Option<AdversarialSummary>,
    pub ledger: u32,
    pub open_findings: u32,
    pub contract_changes: Option<u32>,
    #[ts(inline)]
    pub mutation: MutationState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct VerifierSummary {
    pub passed: u32,
    pub total: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AdversarialSummary {
    pub valid: u32,
    pub passed: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ReportState {
    Enabled,
    Disabled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum MutationState {
    Disabled,
}

#[cfg(test)]
mod tests {
    #[test]
    fn mutation_is_always_null() -> Result<(), serde_json::Error> {
        for mutation in [None, Some(())] {
            assert!(serde_json::to_value(mutation)?.is_null());
        }
        assert!(serde_json::from_str::<Option<()>>("false").is_err());
        Ok(())
    }
}
