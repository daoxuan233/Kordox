//! Gate and decision policy, independent of the runner and persistence.

use crate::ipc::dto::{
    DecisionChoiceKind, DecisionKind, DecisionOption, R3Limit, ReviewConfig, ReviewSeverity,
    ReviewVerdict, VerifiedLevel,
};

use super::schema::ReviewOutput;

pub const R1_ROUNDS: u32 = 2;
pub const R2_ROUNDS: u32 = 2;
pub const MAX_R3_EXTRA_ROUNDS: u32 = 2;
pub const MAX_REPLANS: u32 = 1;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RulesConfig {
    /// Copied at Start. Changes to settings do not affect an active run.
    pub review: ReviewConfig,
    /// Capability of the selected execution seat after external alias validation.
    pub effort_max: EffortMax,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct EffortMax {
    pub allowed: bool,
    pub verified: Option<VerifiedLevel>,
}

impl EffortMax {
    pub fn disabled_reason(self) -> Option<&'static str> {
        if !self.allowed {
            Some("当前执行席位不允许 max 档")
        } else if self.verified != Some(VerifiedLevel::Live) {
            Some("当前执行席位的 max 档未经实测验证")
        } else {
            None
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EffectiveReview {
    pub r1: bool,
    pub r2: bool,
    pub r3: bool,
}

impl From<&ReviewConfig> for EffectiveReview {
    fn from(review: &ReviewConfig) -> Self {
        Self {
            r1: review.master && review.r1,
            r2: review.master && review.r2,
            r3: review.master && review.r3,
        }
    }
}

pub fn is_blocking(review: &ReviewOutput) -> bool {
    review.verdict == ReviewVerdict::Blocking
        || review
            .points
            .iter()
            .any(|point| point.severity == ReviewSeverity::Blocking)
}

pub fn only_minor(review: &ReviewOutput) -> bool {
    !review.points.is_empty()
        && review.verdict != ReviewVerdict::Blocking
        && review
            .points
            .iter()
            .all(|point| point.severity == ReviewSeverity::Minor)
}

pub fn r3_round_limit(limit: R3Limit, extra: u32) -> u32 {
    u32::from(limit as u8) + extra.min(MAX_R3_EXTRA_ROUNDS)
}

#[derive(Debug, Clone, Copy, Default)]
pub struct DecisionFacts {
    pub interrupted: bool,
    pub replan_count: u32,
    pub r2_revision_used: bool,
    pub r3_extra_rounds: u32,
    pub r3_only_minor: bool,
    pub confirm_remote_job: bool,
    pub effort_max: EffortMax,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChoiceOption {
    pub choice: DecisionChoiceKind,
    pub label: &'static str,
    pub recommended: bool,
    pub requires_confirm: bool,
    pub disabled_reason: Option<&'static str>,
}

impl From<ChoiceOption> for DecisionOption {
    fn from(option: ChoiceOption) -> Self {
        Self {
            choice: option.choice,
            label: option.label.to_owned(),
            recommended: option.recommended,
            requires_confirm: option.requires_confirm,
            disabled_reason: option.disabled_reason.map(str::to_owned),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecisionOptions {
    pub choices: Vec<ChoiceOption>,
    /// This disables only the optional effort override, not the extra round itself.
    pub effort_max_disabled_reason: Option<&'static str>,
}

pub fn decision_options(kind: DecisionKind, facts: DecisionFacts) -> DecisionOptions {
    use DecisionChoiceKind as C;
    use DecisionKind as D;

    let mut choices = Vec::new();
    let mut add = |choice, label, recommended, requires_confirm, disabled_reason| {
        choices.push(ChoiceOption {
            choice,
            label,
            recommended,
            requires_confirm,
            disabled_reason,
        });
    };
    let stop_confirm = match kind {
        D::D4PlanDispute => {
            add(
                C::SynthesizeWithDispute,
                "综合并标注分歧",
                true,
                false,
                None,
            );
            add(C::AdoptClaude, "采纳 第一席方案", false, false, None);
            add(C::AdoptGemini, "采纳 第二席方案", false, false, None);
            true
        }
        D::D4TaskcardDispute => {
            add(C::ForceDispatch, "按当前任务卡派发", false, true, None);
            add(
                C::ReviseOnce,
                "再修订一次",
                false,
                false,
                facts.r2_revision_used.then_some("已使用人工修订机会"),
            );
            true
        }
        D::R3Fuse => {
            add(
                C::AuthorizeExtraRound,
                "授权额外一轮",
                false,
                false,
                (facts.r3_extra_rounds >= MAX_R3_EXTRA_ROUNDS).then_some("额外轮次已达上限"),
            );
            add(
                C::AcceptCurrent,
                "采纳（产出保留在沙箱 · 合入归 M4）",
                facts.r3_only_minor,
                false,
                None,
            );
            true
        }
        D::StepFailure | D::PlanInvalid => {
            add(
                C::RetryStep,
                if facts.interrupted {
                    "检查并清理后从安全断点重试"
                } else {
                    "重试步骤"
                },
                false,
                kind == D::StepFailure && facts.confirm_remote_job,
                None,
            );
            false
        }
        D::AppRestarted => {
            add(C::Resume, "恢复编排", false, facts.confirm_remote_job, None);
            false
        }
        D::HarvestFindings => {
            add(
                C::AcceptFindings,
                "Accept harvest findings",
                false,
                true,
                None,
            );
            false
        }
        D::BudgetExceeded => {
            add(C::RaiseBudget, "提高预算", false, true, None);
            add(C::AcceptCurrent, "接受当前产出", false, false, None);
            false
        }
        D::SeatConfirm => {
            add(C::ConfirmSeat, "确认席位", false, true, None);
            add(C::SwitchSeat, "切换席位", false, false, None);
            false
        }
        D::VerifyFailed | D::VerifyUntrusted => false,
        D::CapacityExhausted => {
            add(C::WaitAndResume, "等待并续跑", false, false, None);
            add(C::SwitchSeat, "确认使用此席位一次", false, false, None);
            false
        }
        D::RecoveryDiverged => false,
        D::SandboxUnavailable => false,
        D::MergeConflict | D::ContractDrift | D::RaceInconclusive => false,
    };
    if matches!(
        kind,
        D::D4PlanDispute | D::D4TaskcardDispute | D::R3Fuse | D::PlanInvalid
    ) || (kind == D::StepFailure && facts.interrupted)
    {
        add(
            C::Replan,
            if facts.interrupted {
                "由规划席位重编任务卡"
            } else {
                "重新规划"
            },
            false,
            false,
            (facts.replan_count >= MAX_REPLANS).then_some("已使用重新规划机会"),
        );
    }
    add(
        C::Stop,
        if facts.interrupted {
            "中控全停"
        } else {
            "停止编排"
        },
        false,
        stop_confirm,
        None,
    );
    let effort_max_disabled_reason = if kind == D::R3Fuse {
        facts.effort_max.disabled_reason()
    } else {
        None
    };
    DecisionOptions {
        choices,
        effort_max_disabled_reason,
    }
}
