//! Wire contracts for model output. The runtime keeps the original transcript.

use std::collections::BTreeSet;

use schemars::{gen::SchemaGenerator, schema::Schema, JsonSchema};
use serde::{de::DeserializeOwned, Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{Effort, ReviewPoint, ReviewSeverity, ReviewVerdict, TriageLevel},
};

pub const PLAN_INFO: &str = "json arrangement-plan/v1";
pub const REVIEW_INFO: &str = "json arrangement-review/v1";
pub const MAX_BLOCK_BYTES: usize = 64 * 1024;
pub const MAX_TASK_CARDS: usize = 6;
pub const MAX_WRITE_SCOPE: usize = 20;
const MAX_SUMMARY_CHARS: usize = 600;
const CARD_KEY_PATTERN: &str = "^TC-[0-9]{2}$";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanKind {
    Proposal,
    Synthesis,
    CardRevision,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PlanOutput {
    #[schemars(length(max = "MAX_SUMMARY_CHARS"))]
    pub summary: String,
    pub approach: Vec<String>,
    pub risks: Vec<String>,
    pub open_questions: Vec<String>,
    #[serde(
        default,
        deserialize_with = "present_list",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Vec<TaskCardDraft>", length(max = "MAX_TASK_CARDS"))]
    pub task_cards: Option<Vec<TaskCardDraft>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TaskCardDraft {
    #[schemars(regex = "CARD_KEY_PATTERN")]
    pub key: String,
    pub title: String,
    pub goal: String,
    #[schemars(schema_with = "write_scope_schema", length(max = "MAX_WRITE_SCOPE"))]
    pub write_scope: Vec<String>,
    pub acceptance: Vec<String>,
    #[schemars(schema_with = "dependencies_schema")]
    pub depends_on: Vec<String>,
    #[schemars(default, schema_with = "effort_schema")]
    pub effort_hint: Option<Effort>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReviewOutput {
    #[schemars(schema_with = "verdict_schema")]
    pub verdict: ReviewVerdict,
    pub points: Vec<ReviewFinding>,
    pub revised_position: Option<String>,
    #[serde(
        default,
        deserialize_with = "present_list",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Vec<CardReview>", length(max = "MAX_TASK_CARDS"))]
    pub cards: Option<Vec<CardReview>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ReviewFinding {
    #[schemars(schema_with = "severity_schema")]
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CardVerdict {
    Pass,
    Returned,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CardReview {
    #[schemars(regex = "CARD_KEY_PATTERN")]
    pub key: String,
    pub verdict: CardVerdict,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct TriageReview {
    #[schemars(schema_with = "level_schema")]
    pub level: TriageLevel,
    pub reason: String,
}

fn wire_enum(generator: &mut SchemaGenerator, names: &[&str], nullable: bool) -> Schema {
    let mut values: Vec<_> = names.iter().copied().map(Value::from).collect();
    let mut schema = if nullable {
        values.push(Value::Null);
        Option::<String>::json_schema(generator)
    } else {
        String::json_schema(generator)
    }
    .into_object();
    schema.enum_values = Some(values);
    schema.into()
}

fn effort_schema(generator: &mut SchemaGenerator) -> Schema {
    wire_enum(generator, &["low", "medium", "high", "xhigh", "max"], true)
}

fn verdict_schema(generator: &mut SchemaGenerator) -> Schema {
    wire_enum(generator, &["pass", "changes_requested", "blocking"], false)
}

fn severity_schema(generator: &mut SchemaGenerator) -> Schema {
    wire_enum(generator, &["blocking", "major", "minor"], false)
}

fn level_schema(generator: &mut SchemaGenerator) -> Schema {
    wire_enum(generator, &["L1", "L2", "L3"], false)
}

fn matching_strings(generator: &mut SchemaGenerator, pattern: &str) -> Schema {
    let mut item = String::json_schema(generator).into_object();
    item.string().pattern = Some(pattern.to_owned());
    let mut list = Vec::<String>::json_schema(generator).into_object();
    list.array().items = Some(Schema::from(item).into());
    list.into()
}

fn dependencies_schema(generator: &mut SchemaGenerator) -> Schema {
    matching_strings(generator, CARD_KEY_PATTERN)
}

fn write_scope_schema(generator: &mut SchemaGenerator) -> Schema {
    // No leading slash, colon, backslash or controls. Pair dots with a preceding
    // non-dot (except an initial dot) to forbid ".." without regex lookahead.
    matching_strings(
        generator,
        r"^(?:[^./:\\\u0000-\u001f\u007f-\u009f]\.?|\.)(?:[^.:\\\u0000-\u001f\u007f-\u009f]\.?)*$",
    )
}

// Structured Outputs excludes these composition keywords. Also omit draft
// and annotation metadata that is not needed to constrain the response.
const STRIP_KEYWORDS: &[&str] = &[
    "allOf",
    "oneOf",
    "not",
    "dependentRequired",
    "dependentSchemas",
    "if",
    "then",
    "else",
    "$schema",
    "title",
    "default",
    "examples",
];

/// Close an already cropped wire schema. Nullability comes from the field
/// schemas, not from absence in `required`: present_list arrays never allow null.
pub fn strictify(mut schema: Value) -> Value {
    fn visit(node: &mut Value) {
        let Some(object) = node.as_object_mut() else {
            return;
        };
        for &keyword in STRIP_KEYWORDS {
            object.remove(keyword);
        }
        // Only descend into schema positions: property names can be keywords.
        for key in ["properties", "definitions", "$defs"] {
            if let Some(fields) = object.get_mut(key).and_then(Value::as_object_mut) {
                for field in fields.values_mut() {
                    visit(field);
                }
            }
        }
        if let Some(items) = object.get_mut("items") {
            visit(items);
        }
        if let Some(branches) = object.get_mut("anyOf").and_then(Value::as_array_mut) {
            for branch in branches {
                visit(branch);
            }
        }
        if object.get("type").and_then(Value::as_str) == Some("object") {
            let mut required: Vec<_> = object
                .get("properties")
                .and_then(Value::as_object)
                .into_iter()
                .flat_map(|fields| fields.keys().cloned())
                .collect();
            required.sort();
            object.insert("required".into(), Value::from(required));
            object.insert("additionalProperties".into(), Value::Bool(false));
        }
    }
    visit(&mut schema);
    schema.sort_all_objects();
    schema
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

fn parse_message<T: DeserializeOwned>(text: &str, info: &str) -> Result<T, AppError> {
    // Any fence commits the whole transcript to the existing block grammar.
    let body = if text.lines().any(|line| fence_line(line).is_some()) {
        last_block(text, info)?
    } else {
        text.trim()
    };
    parse_json(body, info)
}

pub fn parse_plan(text: &str, kind: PlanKind) -> Result<PlanOutput, AppError> {
    let plan: PlanOutput = parse_message(text, PLAN_INFO)?;
    if plan.summary.chars().count() > MAX_SUMMARY_CHARS {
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
    let review: ReviewOutput = parse_message(text, REVIEW_INFO)?;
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
