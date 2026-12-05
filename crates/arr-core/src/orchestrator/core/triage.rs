//! Integer rule scoring. Alias resolution and model calls belong to the caller.

use crate::ipc::dto::{TriageBand, TriageLevel, TriageView};

use super::schema::TriageReview;

const EASY: [&str; 7] = ["改字", "文案", "注释", "颜色", "拼写", "typo", "日志"];
const HARD: [&str; 12] = [
    "重构",
    "架构",
    "迁移",
    "安全",
    "并发",
    "性能",
    "鉴权",
    "数据库",
    "状态机",
    "租约",
    "跨端",
    "worktree",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TriageConfig {
    pub l1_max_x10: u32,
    pub l3_min_x10: u32,
    pub review_bands_x10: Vec<(u32, u32)>,
}

impl Default for TriageConfig {
    fn default() -> Self {
        Self {
            l1_max_x10: 45,
            l3_min_x10: 80,
            review_bands_x10: vec![(42, 52), (74, 84)],
        }
    }
}

impl TriageConfig {
    pub fn classify(&self, score_x10: u32) -> (TriageLevel, TriageBand) {
        let level = if score_x10 <= self.l1_max_x10 {
            TriageLevel::L1
        } else if score_x10 >= self.l3_min_x10 {
            TriageLevel::L3
        } else {
            TriageLevel::L2
        };
        let band = if self
            .review_bands_x10
            .iter()
            .any(|&(min, max)| (min..=max).contains(&score_x10))
        {
            TriageBand::Boundary
        } else {
            TriageBand::Clear
        };
        (level, band)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Triage {
    /// The original rule level is kept separately so a review cannot chain adjustments.
    pub rule_level: TriageLevel,
    pub level: TriageLevel,
    pub score_x10: u32,
    pub reasons: Vec<String>,
    pub band: TriageBand,
    pub llm_reviewed: bool,
    pub llm_span_id: Option<String>,
}

impl From<Triage> for TriageView {
    fn from(value: Triage) -> Self {
        Self {
            level: value.level,
            score_x10: value.score_x10,
            reasons: value.reasons,
            band: value.band,
            llm_reviewed: value.llm_reviewed,
            llm_span_id: value.llm_span_id,
        }
    }
}

pub fn score(prompt: &str, refs: usize, config: &TriageConfig) -> Triage {
    let chars = prompt.chars().count();
    let easy: Vec<_> = EASY
        .into_iter()
        .filter(|word| prompt.contains(word))
        .collect();
    let (s, mut reasons) = if prompt.is_empty() {
        (68, vec!["空输入预览 6.8".to_owned()])
    } else if chars < 40 && !easy.is_empty() {
        (32, vec![format!("短输入命中 {}，取 3.2", easy.join("/"))])
    } else {
        let mut s = 62;
        let mut reasons = vec!["基础分 6.2".to_owned()];
        let mut add = |reason: &str, points: u32| {
            s += points;
            reasons.push(format!("{reason} +{}.{}", points / 10, points % 10));
        };
        if chars > 60 {
            add("字符数超过 60", 12);
        }
        if chars > 400 {
            add("字符数超过 400", 6);
        }
        if refs > 0 {
            let counted = refs.min(5);
            add(
                &format!("引用 {counted} 项（最多计 5 项）"),
                3 * counted as u32,
            );
        }
        let hard: Vec<_> = HARD
            .into_iter()
            .filter(|word| prompt.contains(word))
            .collect();
        if !hard.is_empty() {
            let extra_classes = hard.len().saturating_sub(1).min(2) as u32;
            add(&format!("命中 {}", hard.join("/")), 21 + 4 * extra_classes);
        }
        if prompt.contains("/imagegen") {
            add("命中 /imagegen", 5);
        }
        (s, reasons)
    };
    let score_x10 = s.clamp(10, 100);
    if s != score_x10 {
        reasons.push("评分限制在 1.0 至 10.0".to_owned());
    }
    let (level, band) = config.classify(score_x10);
    Triage {
        rule_level: level,
        level,
        score_x10,
        reasons,
        band,
        llm_reviewed: false,
        llm_span_id: None,
    }
}

/// A failed review is advisory; the original rule level remains usable.
pub fn apply_review(
    mut triage: Triage,
    review: Result<TriageReview, &str>,
    span_id: Option<String>,
) -> Triage {
    if triage.band != TriageBand::Boundary || triage.llm_reviewed {
        return triage;
    }
    triage.llm_span_id = span_id;
    match review {
        Ok(review) => {
            triage.level = match (triage.rule_level, review.level) {
                (TriageLevel::L1, TriageLevel::L3) | (TriageLevel::L3, TriageLevel::L1) => {
                    triage.reasons.push(format!(
                        "边界复核建议 {:?}，跨两级，限制为 L2",
                        review.level
                    ));
                    TriageLevel::L2
                }
                (_, level) => level,
            };
            triage.llm_reviewed = true;
            triage
                .reasons
                .push(format!("边界复核 {:?}：{}", triage.level, review.reason));
        }
        Err(reason) => triage
            .reasons
            .push(format!("边界复核失败，保留规则分级：{reason}")),
    }
    triage
}
