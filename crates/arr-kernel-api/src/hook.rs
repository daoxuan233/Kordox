use async_trait::async_trait;
use serde_json::Value;

use crate::{AppError, ErrorCode};

/// JSON is data only. No module receives a verifier, command or event handle.
pub type HookData = Value;

#[derive(Debug, Clone, Copy)]
pub struct ReviewEvidence<'a> {
    pub kind: &'a str,
    pub file: &'a str,
    pub lines: &'a [u32],
    pub evidence_ref: &'a str,
    pub verified_command: bool,
    pub repro_passed: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HookPoint {
    BeforeDispatch,
    AfterSpan,
    AfterHarvest,
    BeforeReviewPrompt,
    OnReviewVerdict,
    OnGateExhausted,
    BeforeMergeApply,
    AfterMergeApply,
    AfterDecision,
    BudgetTick,
    ScoreSeats,
}

/// Point-specific inputs are borrowed read-only. Changes must be proposed via `HookOutcome`.
#[derive(Debug, Clone, Copy)]
pub enum HookCtx<'a> {
    BeforeDispatch {
        run_id: &'a str,
        step_id: &'a str,
        task_card_id: Option<&'a str>,
    },
    AfterSpan {
        run_id: &'a str,
        span_id: &'a str,
        succeeded: bool,
    },
    AfterHarvest {
        run_id: &'a str,
        task_card_id: &'a str,
        card_worktree_id: &'a str,
        base_sha: &'a str,
        harvest_sha: &'a str,
    },
    BeforeReviewPrompt {
        run_id: &'a str,
        prompt: &'a str,
        identities: &'a [String],
        prereg: bool,
        structured: bool,
        layers: &'a [arr_types::template::SmdpLayer],
    },
    OnReviewVerdict {
        run_id: &'a str,
        verdict: &'a str,
        evidence: ReviewEvidence<'a>,
    },
    OnGateExhausted {
        run_id: &'a str,
        gate_id: &'a str,
    },
    BeforeMergeApply {
        run_id: &'a str,
        merge_id: &'a str,
    },
    AfterMergeApply {
        run_id: &'a str,
        merge_id: &'a str,
    },
    AfterDecision {
        run_id: &'a str,
        decision_id: &'a str,
    },
    BudgetTick {
        run_id: &'a str,
        spent_tokens: u64,
    },
    ScoreSeats {
        run_id: &'a str,
        candidates: &'a [arr_types::ModelFamilyKey],
        review_pairs: &'a [(arr_types::ModelFamilyKey, arr_types::ModelFamilyKey)],
        config: &'a arr_types::template::SmdpConfig,
    },
}

impl HookCtx<'_> {
    pub fn point(&self) -> HookPoint {
        match self {
            Self::BeforeDispatch { .. } => HookPoint::BeforeDispatch,
            Self::AfterSpan { .. } => HookPoint::AfterSpan,
            Self::AfterHarvest { .. } => HookPoint::AfterHarvest,
            Self::BeforeReviewPrompt { .. } => HookPoint::BeforeReviewPrompt,
            Self::OnReviewVerdict { .. } => HookPoint::OnReviewVerdict,
            Self::OnGateExhausted { .. } => HookPoint::OnGateExhausted,
            Self::BeforeMergeApply { .. } => HookPoint::BeforeMergeApply,
            Self::AfterMergeApply { .. } => HookPoint::AfterMergeApply,
            Self::AfterDecision { .. } => HookPoint::AfterDecision,
            Self::BudgetTick { .. } => HookPoint::BudgetTick,
            Self::ScoreSeats { .. } => HookPoint::ScoreSeats,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionSpec {
    pub code: ErrorCode,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum HookOutcome {
    Continue,
    /// A proposal limited to fields the kernel allows at this point.
    Amend(Value),
    RetryWithFeedback {
        feedback: String,
        max_attempts: u32,
    },
    RequireDecision(DecisionSpec),
    Block {
        code: ErrorCode,
        reason: String,
    },
}

#[async_trait]
pub trait Hook: Send + Sync {
    fn id(&self) -> &'static str;
    async fn call(&self, ctx: &mut HookCtx<'_>) -> Result<HookOutcome, AppError>;
}
