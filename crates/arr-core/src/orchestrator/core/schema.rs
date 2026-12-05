//! Wire contracts for model output. The runtime keeps the original transcript.

use std::collections::BTreeSet;

use serde::{de::DeserializeOwned, Deserialize, Deserializer, Serialize};

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{Effort, ReviewPoint, ReviewSeverity, ReviewVerdict, TriageLevel},
};

pub const PLAN_INFO: &str = "json arrangement-plan/v1";
pub const REVIEW_INFO: &str = "json arrangement-review/v1";
pub const MAX_BLOCK_BYTES: usize = 64 * 1024;
pub const MAX_TASK_CARDS: usize = 6;
pub const MAX_WRITE_SCOPE: usize = 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanKind {
    Proposal,
    Synthesis,
    CardRevision,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanOutput {
    pub summary: String,
    pub approach: Vec<String>,
    pub risks: Vec<String>,
    pub open_questions: Vec<String>,
    #[serde(
        default,
        deserialize_with = "present_list",
        skip_serializing_if = "Option::is_none"
    )]
    pub task_cards: Option<Vec<TaskCardDraft>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskCardDraft {
    pub key: String,
    pub title: String,
    pub goal: String,
    pub write_scope: Vec<String>,
    pub acceptance: Vec<String>,
    pub depends_on: Vec<String>,
    pub effort_hint: Option<Effort>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewOutput {
    pub verdict: ReviewVerdict,
    pub points: Vec<ReviewFinding>,
    pub revised_position: Option<String>,
    #[serde(
        default,
        deserialize_with = "present_list",
        skip_serializing_if = "Option::is_none"
    )]
    pub cards: Option<Vec<CardReview>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewFinding {
    pub severity: ReviewSeverity,
    pub text: String,
    pub r#ref: Option<String>,
}

impl From<ReviewFinding> for ReviewPoint {
    fn from(point: ReviewFinding) -> Self {
        Self {
            severity: point.severity,
            text: point.text,
            r#ref: point.r#ref,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CardVerdict {
    Pass,
    Returned,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CardReview {
    pub key: String,
    pub verdict: CardVerdict,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriageReview {
    pub level: TriageLevel,
    pub reason: String,
}

// Missing and explicitly null arrays have different meanings in the contract.
fn present_list<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<Vec<T>>, D::Error> {
    Vec::deserialize(deserializer).map(Some)
}

pub(crate) fn invalid_output(message: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::PlanOutputInvalid, message)
}

struct Fence {
    marker: u8,
    width: usize,
    matching: bool,
    body_start: usize,
}

fn fence_line(line: &str) -> Option<(u8, usize, &str)> {
    let trimmed = line.trim_start_matches(' ');
    if line.len() - trimmed.len() > 3 {
        return None;
    }
    let marker = *trimmed.as_bytes().first()?;
    if !matches!(marker, b'`' | b'~') {
        return None;
    }
    let width = trimmed.bytes().take_while(|byte| *byte == marker).count();
    (width >= 3).then(|| (marker, width, &trimmed[width..]))
}

fn last_block<'a>(text: &'a str, info: &str) -> Result<&'a str, AppError> {
    let mut open: Option<Fence> = None;
    let mut last = None;
    let mut offset = 0;
    for raw_line in text.split_inclusive('\n') {
        let line = raw_line.trim_end_matches(['\n', '\r']);
        if let Some((marker, width, tail)) = fence_line(line) {
            if let Some(fence) = &open {
                if marker == fence.marker && width >= fence.width && tail.trim().is_empty() {
                    if fence.matching {
                        last = Some(
                            text[fence.body_start..offset]
                                .strip_suffix('\n')
                                .map_or(&text[fence.body_start..offset], |body| {
                                    body.strip_suffix('\r').unwrap_or(body)
                                }),
                        );
                    }
                    open = None;
                }
            } else if marker != b'`' || !tail.contains('`') {
                open = Some(Fence {
                    marker,
                    width,
                    matching: marker == b'`' && width == 3 && tail == info,
                    body_start: offset + raw_line.len(),
                });
            }
        }
        offset += raw_line.len();
    }
    if open.is_some_and(|fence| fence.matching) {
        return Err(invalid_output(format!("Unclosed {info} fence")));
    }
    last.ok_or_else(|| invalid_output(format!("Missing {info} fence")))
}

fn parse_json<T: DeserializeOwned>(body: &str, contract: &str) -> Result<T, AppError> {
    if body.len() > MAX_BLOCK_BYTES {
        return Err(invalid_output(format!("{contract} exceeds 64 KiB")));
    }
    serde_json::from_str(body).map_err(|error| invalid_output(format!("{contract}: {error}")))
}

pub fn parse_plan(text: &str, kind: PlanKind) -> Result<PlanOutput, AppError> {
    let plan: PlanOutput = parse_json(last_block(text, PLAN_INFO)?, PLAN_INFO)?;
    if plan.summary.chars().count() > 600 {
        return Err(invalid_output("Plan summary exceeds 600 characters"));
    }
    match &plan.task_cards {
        Some(cards) => validate_dag(cards, kind == PlanKind::CardRevision)?,
        None if kind != PlanKind::Proposal => return Err(invalid_output("Missing taskCards")),
        None => {}
    }
    Ok(plan)
}

pub fn parse_review(text: &str) -> Result<ReviewOutput, AppError> {
    let review: ReviewOutput = parse_json(last_block(text, REVIEW_INFO)?, REVIEW_INFO)?;
    if review.verdict == ReviewVerdict::Unparsed {
        return Err(invalid_output("unparsed is not a model verdict"));
    }
    if let Some(cards) = &review.cards {
        let keys: BTreeSet<_> = cards.iter().map(|card| card.key.as_str()).collect();
        if cards.len() > MAX_TASK_CARDS
            || cards.len() != keys.len()
            || !keys.into_iter().all(valid_card_key)
        {
            return Err(invalid_output("Invalid review cards"));
        }
    }
    Ok(review)
}

pub fn parse_triage_review(text: &str) -> Result<TriageReview, AppError> {
    parse_json(text, "triage_review")
}

fn valid_card_key(key: &str) -> bool {
    matches!(key.as_bytes(), [b'T', b'C', b'-', a, b] if a.is_ascii_digit() && b.is_ascii_digit())
}

pub fn validate_task_cards(cards: &[TaskCardDraft]) -> Result<(), AppError> {
    validate_dag(cards, false)
}

fn validate_dag(cards: &[TaskCardDraft], allow_external_edges: bool) -> Result<(), AppError> {
    if cards.len() > MAX_TASK_CARDS {
        return Err(invalid_output("taskCards exceeds six cards"));
    }
    let mut keys = BTreeSet::new();
    for card in cards {
        if !valid_card_key(&card.key) || !keys.insert(card.key.as_str()) {
            return Err(invalid_output(format!(
                "Invalid or duplicate card key {}",
                card.key
            )));
        }
        if card.write_scope.len() > MAX_WRITE_SCOPE
            || card.write_scope.iter().any(|path| {
                path.is_empty()
                    || path.starts_with('/')
                    || path.contains([':', '\\'])
                    || path.contains("..")
                    || path.chars().any(char::is_control)
            })
        {
            return Err(invalid_output(format!(
                "Invalid writeScope for {}",
                card.key
            )));
        }
        if !card.depends_on.iter().all(|key| valid_card_key(key)) {
            return Err(invalid_output(format!(
                "Invalid dependsOn for {}",
                card.key
            )));
        }
    }
    if !allow_external_edges {
        for card in cards {
            if let Some(key) = card
                .depends_on
                .iter()
                .find(|key| !keys.contains(key.as_str()))
            {
                return Err(invalid_output(format!(
                    "{} depends on unknown card {key}",
                    card.key
                )));
            }
        }
    }

    let mut resolved = BTreeSet::new();
    while resolved.len() < cards.len() {
        let before = resolved.len();
        for card in cards {
            if card.depends_on.iter().all(|key| {
                resolved.contains(key.as_str())
                    || (allow_external_edges && !keys.contains(key.as_str()))
            }) {
                resolved.insert(card.key.as_str());
            }
        }
        if resolved.len() == before {
            return Err(invalid_output("Cyclic dependsOn in taskCards"));
        }
    }
    Ok(())
}
