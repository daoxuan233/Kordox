//! Durable run budgets. Both admission points use the same writer as span completion.
use arr_kernel_api::{ActorContext, ConfirmReason, Tier};
use rusqlite::{params, Connection, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::events::{run_for_span, Kind, Writer};
use crate::{
    approval::confirm,
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ids::new_id,
    ipc::dto::{DecisionChoiceKind as Choice, DecisionKind, DecisionOption, OrchDecideReq},
    pricing,
    storage::{
        repo::{approval_audit::db_error, companion_outbox},
        Storage,
    },
};

pub(crate) const MAX_SAFE: u64 = 9_007_199_254_740_991;

pub(crate) const SCHEMA_VERSION: u8 = 2;
const MAX_RAISES: usize = 16;
const RATIO_SCALE: u64 = 1_000_000;

fn invalid_v2() -> AppError {
    AppError::new(ErrorCode::InvalidArgument, "Invalid budget state or limits")
}

/// Limits are selected as a unit. An explicit zero disables that dimension;
/// it never asks a lower layer to fill in a value.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct BudgetLimits {
    #[ts(type = "number")]
    pub max_tokens: u64,
    /// Millionths of a US dollar. Spend retains three more decimal places.
    #[ts(type = "number")]
    pub max_cost_micros: u64,
    /// Decimal in [0, 1] with up to six fractional digits.
    pub warn_ratio: f64,
}

impl BudgetLimits {
    pub fn new(max_tokens: u64, max_cost_micros: u64) -> Self {
        Self {
            max_tokens,
            max_cost_micros,
            warn_ratio: 0.8,
        }
    }

    // Keep the existing JSON decimal, but compare thresholds in integer ppm.
    fn warn_ppm(self) -> u64 {
        (self.warn_ratio * RATIO_SCALE as f64).round() as u64
    }

    pub(crate) fn validate(self) -> Result<(), AppError> {
        if self.max_tokens > MAX_SAFE
            || self.max_cost_micros > MAX_SAFE
            || !(0.0..=1.0).contains(&self.warn_ratio)
            || self.warn_ppm() as f64 / RATIO_SCALE as f64 != self.warn_ratio
        {
            return Err(invalid_v2());
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Layer {
    Run,
    ProjectDefault,
    GlobalDefault,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "snake_case")]
pub enum Dimension {
    Tokens,
    Cost,
}

const DIMS: [Dimension; 2] = [Dimension::Tokens, Dimension::Cost];

impl Dimension {
    fn scale(self, limit: u64) -> u128 {
        match self {
            Self::Tokens => u128::from(limit),
            Self::Cost => u128::from(limit) * u128::from(pricing::NANOS_PER_MICRO),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Timestamps {
    tokens: Option<i64>,
    cost: Option<i64>,
}

impl Timestamps {
    fn at(self, dim: Dimension) -> Option<i64> {
        match dim {
            Dimension::Tokens => self.tokens,
            Dimension::Cost => self.cost,
        }
    }

    fn set(&mut self, dim: Dimension, at: Option<i64>) {
        match dim {
            Dimension::Tokens => self.tokens = at,
            Dimension::Cost => self.cost = at,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Raise {
    by: String,
    to: u64,
    at: i64,
    audit_seq: i64,
    // A missing dimension is the original v1 token-only audit record.
    #[serde(skip_serializing_if = "Option::is_none")]
    dim: Option<Dimension>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Unlimited {
    dims: Vec<Dimension>,
    by: String,
    at: i64,
    audit_seq: i64,
}

/// Cumulative, not a delta. With unknown usage, cost_nanos is a lower bound.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct Spend {
    #[ts(type = "number")]
    pub tokens: u64,
    #[ts(type = "number")]
    pub cost_nanos: u64,
    pub cost_unknown: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct BudgetSummary {
    pub dims: Vec<Dimension>,
    pub used: Spend,
    pub limits: BudgetLimits,
    pub exceeded_dims: Vec<Dimension>,
    pub pricing_version: String,
}

impl Spend {
    /// Accumulate one distinct span. Missing input/output is not a zero quote.
    pub fn add_span(
        &mut self,
        version: &str,
        model: &str,
        input: Option<u64>,
        output: Option<u64>,
        cached: Option<u64>,
    ) -> Result<(), AppError> {
        let tokens = self
            .tokens
            .checked_add(input.unwrap_or_default())
            .and_then(|n| n.checked_add(output.unwrap_or_default()))
            .ok_or_else(invalid_v2)?;
        let cost = input.zip(output).and_then(|(i, o)| {
            pricing::cost_nanos(version, model, i, o, cached.unwrap_or_default())
        });
        match cost {
            Some(n) => {
                self.cost_nanos =
                    u64::try_from(n + u128::from(self.cost_nanos)).map_err(|_| invalid_v2())?;
            }
            None => self.cost_unknown = true,
        }
        self.tokens = tokens;
        Ok(())
    }
}

/// New notifications only. Persistent admission is independent of delivery.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Crossings {
    pub warned: Vec<Dimension>,
    pub exceeded: Vec<Dimension>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Admission {
    pub exceeded_dims: Vec<Dimension>,
    pub cost_unknown: bool,
}

impl Admission {
    pub fn allowed(&self) -> bool {
        self.exceeded_dims.is_empty()
    }

    pub fn reason(&self) -> Option<&'static str> {
        if self.allowed() {
            None
        } else if self.cost_unknown && self.exceeded_dims.contains(&Dimension::Cost) {
            Some("cost_unknown")
        } else {
            Some("budget_exceeded")
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetState {
    #[serde(rename = "v")]
    pub schema_version: u8,
    #[serde(flatten)]
    pub limits: BudgetLimits,
    pub pricing: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    pub layer: Layer,
    warned_at: Timestamps,
    exceeded_at: Timestamps,
    raised: Vec<Raise>,
    unlimited: Option<Unlimited>,
    #[serde(default)]
    pub used: Spend,
}

impl BudgetState {
    pub fn resolve(
        actor: &ActorContext,
        run: Option<BudgetLimits>,
        project: Option<BudgetLimits>,
        global: Option<BudgetLimits>,
    ) -> Result<Option<Self>, AppError> {
        let selected = run
            .map(|v| (Layer::Run, v))
            .or_else(|| project.map(|v| (Layer::ProjectDefault, v)))
            .or_else(|| global.map(|v| (Layer::GlobalDefault, v)));
        let Some((layer, limits)) = selected else {
            return Ok(None);
        };
        limits.validate()?;
        let device_id = actor.device_id().map(str::to_owned);
        Ok(Some(Self {
            schema_version: SCHEMA_VERSION,
            limits,
            pricing: pricing::CURRENT_VERSION.into(),
            source: if device_id.is_some() {
                "companion"
            } else {
                "desktop"
            }
            .into(),
            device_id,
            layer,
            warned_at: Timestamps::default(),
            exceeded_at: Timestamps::default(),
            raised: vec![],
            unlimited: None,
            used: Spend::default(),
        }))
    }

    fn validate(&self) -> Result<(), AppError> {
        self.limits.validate()?;
        if self.schema_version != SCHEMA_VERSION
            || self.pricing.is_empty()
            || self.raised.len() > MAX_RAISES
            || self
                .unlimited
                .as_ref()
                .is_some_and(|u| !self.valid_override(&u.dims))
        {
            return Err(invalid_v2());
        }
        Ok(())
    }

    fn validate_update(&self, mut prior: Self) -> Result<(), AppError> {
        if !self.raised.starts_with(&prior.raised) {
            return Err(invalid_v2());
        }
        // Reapply just the new audit entries. A stale snapshot or a direct
        // edit to a cap must not silently turn a capped run into a free one.
        for entry in &self.raised[prior.raised.len()..] {
            prior.apply_raise(
                entry.dim.unwrap_or(Dimension::Tokens),
                entry.to,
                &entry.by,
                entry.at,
                entry.audit_seq,
            )?;
        }
        if self.limits != prior.limits
            || self.pricing != prior.pricing
            || self.layer != prior.layer
            || self.source != prior.source
            || self.device_id != prior.device_id
            || self.used.tokens < prior.used.tokens
            || self.used.cost_nanos < prior.used.cost_nanos
            || (prior.used.cost_unknown && !self.used.cost_unknown)
            || DIMS.into_iter().any(|d| {
                (prior.unlimited(d) && !self.unlimited(d))
                    || (prior.warned_at.at(d).is_some()
                        && prior.warned_at.at(d) != self.warned_at.at(d))
                    || (prior.exceeded_at.at(d).is_some()
                        && prior.exceeded_at.at(d) != self.exceeded_at.at(d))
            })
        {
            return Err(invalid_v2());
        }
        Ok(())
    }

    /// One usage row per span. Include previous attempts even after a step
    /// rebinds to a new span; never add an already observed turn total twice.
    pub fn turn_spend(&self, c: &Connection, run: &str) -> Result<Spend, AppError> {
        let mut stmt = c
            .prepare(
                "SELECT e.cli_model,u.tokens_in,u.tokens_out,u.tokens_cached,u.span_id IS NOT NULL
             FROM orchestration_runs r JOIN execution_spans e ON e.turn_id=r.turn_id
             LEFT JOIN span_usage u ON u.span_id=e.id
             WHERE r.id=?1 AND (u.span_id IS NOT NULL OR e.dispatched_at IS NOT NULL)",
            )
            .map_err(db_error)?;
        let mut rows = stmt.query([run]).map_err(db_error)?;
        let mut total = Spend::default();
        while let Some(row) = rows.next().map_err(db_error)? {
            let model: String = row.get(0).map_err(db_error)?;
            if !row.get::<_, bool>(4).map_err(db_error)? {
                total.cost_unknown |= pricing::lookup(&self.pricing, &model).is_none();
                continue;
            }
            let count = |index: usize| {
                row.get::<_, Option<i64>>(index)
                    .map_err(db_error)?
                    .map(u64::try_from)
                    .transpose()
                    .map_err(|_| invalid_v2())
            };
            total.add_span(&self.pricing, &model, count(1)?, count(2)?, count(3)?)?;
        }
        Ok(total)
    }

    pub fn unlimited(&self, dim: Dimension) -> bool {
        self.unlimited
            .as_ref()
            .is_some_and(|u| u.dims.contains(&dim))
    }

    fn usage_and_cap(&self, dim: Dimension) -> (u128, u128) {
        let (used, limit) = match dim {
            Dimension::Tokens => (self.used.tokens, self.limits.max_tokens),
            Dimension::Cost => (self.used.cost_nanos, self.limits.max_cost_micros),
        };
        (u128::from(used), dim.scale(limit))
    }

    pub fn observe(&mut self, total: Spend, at: i64) -> Crossings {
        self.used.tokens = self.used.tokens.max(total.tokens);
        self.used.cost_nanos = self.used.cost_nanos.max(total.cost_nanos);
        self.used.cost_unknown |= total.cost_unknown;
        let mut crossed = Crossings::default();
        for dim in DIMS {
            let (used, cap) = self.usage_and_cap(dim);
            if cap == 0 || self.unlimited(dim) {
                continue;
            }
            if used * u128::from(RATIO_SCALE) >= cap * u128::from(self.limits.warn_ppm())
                && self.warned_at.at(dim).is_none()
            {
                self.warned_at.set(dim, Some(at));
                crossed.warned.push(dim);
            }
            if used >= cap && self.exceeded_at.at(dim).is_none() {
                self.exceeded_at.set(dim, Some(at));
                crossed.exceeded.push(dim);
            }
        }
        crossed
    }

    fn blocked_dims(&self, cost_unknown: bool) -> Vec<Dimension> {
        DIMS.into_iter()
            .filter(|&dim| {
                let (used, cap) = self.usage_and_cap(dim);
                cap > 0
                    && !self.unlimited(dim)
                    && (used >= cap
                        || self.exceeded_at.at(dim).is_some()
                        || (dim == Dimension::Cost && cost_unknown))
            })
            .collect()
    }

    pub fn exceeded_dims(&self) -> Vec<Dimension> {
        self.blocked_dims(self.used.cost_unknown)
    }

    /// A candidate price miss is not incurred spend. Switching seats can
    /// resolve it, but cannot erase unknown usage already recorded on the run.
    pub fn admission(&self, candidate_model: &str) -> Admission {
        let cost_unknown =
            self.used.cost_unknown || pricing::lookup(&self.pricing, candidate_model).is_none();
        Admission {
            exceeded_dims: self.blocked_dims(cost_unknown),
            cost_unknown,
        }
    }

    pub fn last_raise_audit_seq(&self) -> Option<i64> {
        self.raised.last().map(|entry| entry.audit_seq)
    }

    pub(crate) fn unlimited_audit_seq(&self) -> Option<i64> {
        self.unlimited.as_ref().map(|entry| entry.audit_seq)
    }

    pub fn raise(
        &mut self,
        dim: Dimension,
        to: u64,
        by: &str,
        at: i64,
        audit_seq: i64,
    ) -> Result<(), AppError> {
        if to == 0 {
            return Err(invalid_v2());
        }
        self.apply_raise(dim, to, by, at, audit_seq)
    }

    // M2's RaiseBudget(0) remains a token-only compatibility operation.
    fn apply_raise(
        &mut self,
        dim: Dimension,
        to: u64,
        by: &str,
        at: i64,
        audit_seq: i64,
    ) -> Result<(), AppError> {
        let (used, cap) = self.usage_and_cap(dim);
        if cap == 0
            || self.unlimited(dim)
            || to > MAX_SAFE
            || (to == 0 && dim != Dimension::Tokens)
            || (to != 0 && dim.scale(to) <= cap.max(used))
            || self.raised.len() >= MAX_RAISES
        {
            return Err(invalid_v2());
        }
        self.raised.push(Raise {
            by: by.into(),
            to,
            at,
            audit_seq,
            dim: (dim == Dimension::Cost).then_some(dim),
        });
        match dim {
            Dimension::Tokens => self.limits.max_tokens = to,
            Dimension::Cost => self.limits.max_cost_micros = to,
        }
        self.exceeded_at.set(dim, None);
        Ok(())
    }

    fn valid_override(&self, dims: &[Dimension]) -> bool {
        matches!(
            dims,
            [_] | [Dimension::Tokens, Dimension::Cost] | [Dimension::Cost, Dimension::Tokens]
        ) && dims.iter().all(|&dim| self.usage_and_cap(dim).1 != 0)
    }

    /// After the caller's guard and audit, use only the dimensions frozen on
    /// the decision, not a fresh evaluation or a client-supplied dimension list.
    pub fn unlimited_this_run(
        &mut self,
        frozen_dims: &[Dimension],
        by: &str,
        at: i64,
        audit_seq: i64,
    ) -> Result<(), AppError> {
        if !self.valid_override(frozen_dims) {
            return Err(invalid_v2());
        }
        if frozen_dims.iter().all(|&dim| self.unlimited(dim)) {
            return Ok(());
        }
        let dims = DIMS
            .into_iter()
            .filter(|&dim| self.unlimited(dim) || frozen_dims.contains(&dim))
            .collect();
        self.unlimited = Some(Unlimited {
            dims,
            by: by.into(),
            at,
            audit_seq,
        });
        Ok(())
    }

    pub(crate) fn check_unlimited(&self, dims: &[Dimension]) -> Result<(), AppError> {
        if !self.valid_override(dims) || dims.iter().all(|&d| self.unlimited(d)) {
            return Err(invalid_v2());
        }
        Ok(())
    }

    pub(crate) fn summary(&self) -> BudgetSummary {
        BudgetSummary {
            dims: DIMS.to_vec(),
            used: self.used,
            limits: self.limits,
            exceeded_dims: self.exceeded_dims(),
            pricing_version: self.pricing.clone(),
        }
    }
}

/// Migration is entirely in memory. In particular, ignore any cost fields
/// smuggled into a v1 payload: v1 never represented a cost limit.
pub fn upcast_v1(raw: &str) -> Result<BudgetState, AppError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct V1 {
        v: u8,
        max_tokens: u64,
        warn_ratio: Option<f64>,
        source: Option<String>,
        device_id: Option<String>,
        warned_at: Option<i64>,
        exceeded_at: Option<i64>,
        #[serde(default)]
        raised: Vec<Raise>,
    }
    let old: V1 = serde_json::from_str(raw).map_err(|_| invalid_v2())?;
    if old.v != 1 {
        return Err(invalid_v2());
    }
    let budget = BudgetState {
        schema_version: SCHEMA_VERSION,
        limits: BudgetLimits {
            max_tokens: old.max_tokens,
            max_cost_micros: 0,
            warn_ratio: old.warn_ratio.unwrap_or(0.8),
        },
        pricing: pricing::CURRENT_VERSION.into(),
        source: old.source.unwrap_or_else(|| "desktop".into()),
        device_id: old.device_id,
        layer: Layer::Run,
        warned_at: Timestamps {
            tokens: old.warned_at,
            cost: None,
        },
        exceeded_at: Timestamps {
            tokens: old.exceeded_at,
            cost: None,
        },
        raised: old.raised,
        unlimited: None,
        used: Spend::default(),
    };
    budget.validate()?;
    Ok(budget)
}

/// The v2 authority boundary. A corrupt v2 must never fall back to v1.
pub fn load(c: &Connection, run: &str) -> Result<Option<BudgetState>, AppError> {
    let (v2, v1): (Option<String>, Option<String>) = c
        .query_row(
            "SELECT budget_v2_json,budget_json FROM orchestration_runs WHERE id=?1",
            [run],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(db_error)?;
    if let Some(raw) = v2 {
        let state: BudgetState = serde_json::from_str(&raw).map_err(|_| invalid_v2())?;
        state.validate()?;
        return Ok(Some(state));
    }
    v1.as_deref().map(upcast_v1).transpose()
}

/// Call in the same transaction as load, audit and event writes. Reject stale
/// state rather than losing charges, overrides or the run's frozen rate card.
pub fn store(tx: &Transaction<'_>, run: &str, state: &BudgetState) -> Result<(), AppError> {
    state.validate()?;
    if let Some(old) = load(tx, run)? {
        state.validate_update(old)?;
    }
    let raw = serde_json::to_string(state).map_err(|_| invalid_v2())?;
    if raw.len() > 4096 {
        return Err(invalid_v2());
    }
    tx.execute(
        "UPDATE orchestration_runs SET budget_v2_json=?2 WHERE id=?1 AND budget_v2_json IS NOT ?2",
        params![run, raw],
    )
    .map_err(db_error)?;
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum LaunchAdmission {
    Admitted,
    AwaitingBudget,
}

pub(crate) fn invalid() -> AppError {
    let mut error = AppError::new(
        ErrorCode::InvalidArgument,
        "Invalid run budget or newMaxTokens",
    );
    error.detail = Some(json!({"field":"newMaxTokens","reason":"invalid_budget"}));
    error
}

pub(crate) fn amount(req: &OrchDecideReq) -> Result<Option<u64>, AppError> {
    let n = req.options.as_ref().and_then(|o| o.new_max_tokens);
    if (req.choice == Choice::RaiseBudget) != n.is_some() || n.is_some_and(|n| n > MAX_SAFE) {
        return Err(invalid());
    }
    Ok(n)
}

pub(crate) fn payload(req: &OrchDecideReq, n: u64) -> Value {
    json!({"runId":req.run_id, "decisionId":req.decision_id, "rev":req.rev.to_string(),
        "choice":req.choice, "newMaxTokens":n, "note":req.note})
}

pub(crate) fn frozen_dims(context: &str) -> Result<Vec<Dimension>, AppError> {
    let value: Value = serde_json::from_str(context).map_err(|_| invalid_v2())?;
    serde_json::from_value(value["exceededDims"].clone()).map_err(|_| invalid_v2())
}

pub(crate) fn unlimited_payload(req: &OrchDecideReq, dims: &[Dimension]) -> Value {
    json!({"runId":req.run_id, "decisionId":req.decision_id, "rev":req.rev.to_string(),
        "choice":req.choice, "dims":dims, "note":req.note})
}

pub(crate) fn confirm_raise(req: &OrchDecideReq) -> Result<(), AppError> {
    let n = amount(req)?.ok_or_else(invalid)?;
    confirm::require(
        ConfirmReason::BudgetOverride,
        Tier::T2,
        "Raise run budget",
        &payload(req, n),
        req.supplied_gate()?,
    )
}

pub(crate) struct Initial {
    pub origin: Value,
    pub actor: ActorContext,
    pub limits: Option<BudgetLimits>,
}

pub(super) fn initial(actor: &ActorContext, max: u64) -> Initial {
    let origin = json!({"channel":actor.channel(),"deviceId":actor.device_id(),
        "path":actor.session().map(|s| match s.path {
            arr_kernel_api::companion::PathTag::Lan => "lan",
            arr_kernel_api::companion::PathTag::Tailnet => "tailnet",
            arr_kernel_api::companion::PathTag::Relay => "relay",
        }),"requestId":actor.request_id()});
    Initial {
        origin,
        actor: actor.clone(),
        limits: (max != 0).then(|| BudgetLimits::new(max, 0)),
    }
}

pub(crate) fn consumed(c: &Connection, run: &str) -> Result<u64, AppError> {
    c.query_row(
        "SELECT COALESCE(SUM(COALESCE(u.tokens_in,0)+COALESCE(u.tokens_out,0)),0)
        FROM span_usage u JOIN execution_spans e ON e.id=u.span_id
        JOIN orchestration_runs r ON r.turn_id=e.turn_id WHERE r.id=?1",
        [run],
        |r| r.get::<_, i64>(0),
    )
    .map_err(db_error)?
    .try_into()
    .map_err(|_| invalid())
}

pub(crate) fn after_usage(c: &Transaction<'_>, span: &str) -> Result<(), AppError> {
    if let Some(run) = run_for_span(c, span)? {
        evaluate(c, &run, None)?;
    }
    Ok(())
}

pub(crate) fn event_payload(state: &BudgetState, dims: &[Dimension]) -> Value {
    let mut payload = json!(state.summary());
    payload["dims"] = json!(dims);
    payload["consumed"] = json!(state.used.tokens);
    payload["consumedTokens"] = json!(state.used.tokens);
    payload["maxTokens"] = json!(state.limits.max_tokens);
    payload
}

fn options(graph: bool, dims: &[Dimension], switchable: bool) -> Vec<DecisionOption> {
    let mut options =
        super::core::rules::decision_options(DecisionKind::BudgetExceeded, Default::default())
            .choices
            .into_iter()
            .map(DecisionOption::from)
            .collect::<Vec<_>>();
    if graph {
        if !dims.contains(&Dimension::Tokens) {
            options.retain(|o| o.choice == Choice::Stop);
        }
        if switchable {
            options.insert(0, option(Choice::SwitchSeat, "Switch seat", false));
        }
        options.insert(
            options.len().saturating_sub(1),
            option(Choice::UnlimitedThisRun, "Unlimited this run", true),
        );
    }
    options
}

fn option(choice: Choice, label: &str, requires_confirm: bool) -> DecisionOption {
    DecisionOption {
        choice,
        label: label.into(),
        recommended: false,
        requires_confirm,
        disabled_reason: None,
    }
}

/// Run inside the usage or W5 transaction. Candidate price misses are parked
/// without charging them to spend or rewriting the scope of an open decision.
fn evaluate(
    tx: &Transaction<'_>,
    run: &str,
    candidate: Option<(&str, &str)>,
) -> Result<Option<&'static str>, AppError> {
    let Some(mut state) = load(tx, run)? else {
        return Ok(None);
    };
    let now = now_utc_ms();
    let before = state.clone();
    let crossed = state.observe(state.turn_spend(tx, run)?, now);
    let mut dims = state.exceeded_dims();
    let mut reason = (!dims.is_empty()).then_some("budget");
    let mut anchor = None;
    let mut candidate_unknown = false;
    if let Some((span, model)) = candidate {
        let admission = state.admission(model);
        candidate_unknown = admission.cost_unknown;
        if reason.is_none() && !admission.allowed() {
            dims = admission.exceeded_dims;
            reason = Some("cost_unknown");
            anchor = Some(span);
        }
    }
    if reason.is_some()
        && dims == [Dimension::Cost]
        && state.used.cost_unknown
        && crossed.exceeded.is_empty()
        && state.usage_and_cap(Dimension::Cost).0 < state.usage_and_cap(Dimension::Cost).1
    {
        reason = Some("cost_unknown");
    }
    if state != before {
        store(tx, run, &state)?;
    }
    if crossed.warned.is_empty() && crossed.exceeded.is_empty() && reason.is_none() {
        return Ok(None);
    }
    let (project, graph): (String, bool) = tx
        .query_row(
            "SELECT project_id, COALESCE(json_type(pins_json,'$.workflowProgress')='object',0)
         FROM orchestration_runs WHERE id=?1",
            [run],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(db_error)?;
    let writer = Writer::new(tx, run, now)?;
    let previous = writer.as_ref().map(Writer::state).transpose()?;
    let notify = |event, kind, changed: &[Dimension], cost_unknown: bool| {
        let mut payload = event_payload(&state, changed);
        payload["exceededDims"] = json!(dims);
        if cost_unknown {
            payload["used"]["costUnknown"] = json!(true);
            payload["reason"] = json!("cost_unknown");
        }
        if let Some(writer) = &writer {
            writer.append(event, payload, None)?;
        } else {
            let summary = crate::companion::outbox::budget_summary(tx, run, kind, &payload)?;
            companion_outbox::append(tx, &project, Some(run), kind, &summary, now)?;
        }
        Ok::<_, AppError>(())
    };
    let mut opened = None;
    if let Some(reason) = reason {
        let mut context = event_payload(&state, &DIMS);
        context["reason"] = json!(reason);
        context["exceededDims"] = json!(dims);
        context["used"]["costUnknown"] = json!(candidate_unknown || state.used.cost_unknown);
        let decision = new_id();
        let inserted = tx.execute(
            "INSERT INTO decisions(id,run_id,kind,state,queued,title,context_json,options_json,created_at,anchor_span_id)
             SELECT ?2,?1,'budget_exceeded',CASE WHEN busy THEN 'superseded' ELSE 'pending' END,
                    busy,'Budget exceeded',?3,?4,?5,?6
             FROM (SELECT EXISTS(SELECT 1 FROM decisions WHERE run_id=?1 AND state='pending') AS busy)
             WHERE NOT EXISTS(SELECT 1 FROM decisions WHERE run_id=?1 AND kind='budget_exceeded'
                     AND (queued=1 OR state='pending'))
               AND EXISTS(SELECT 1 FROM orchestration_runs WHERE id=?1 AND ended_at IS NULL)",
            params![run,decision,context.to_string(),json!(options(graph, &dims, anchor.is_some())).to_string(),now,anchor],
        ).map_err(db_error)?;
        if inserted != 0 {
            opened = Some(decision);
        }
        // Do not invalidate an actor's run revision mid-completion.
        tx.execute(
            "UPDATE orchestration_runs SET resume_state=state,state='awaiting_decision'
             WHERE id=?1 AND state IN ('planning','assign_tasks','execution','reporting')",
            [run],
        )
        .map_err(db_error)?;
    }
    if let Some((writer, previous)) = writer.as_ref().zip(previous) {
        writer.state_change(previous)?;
    }
    for dim in crossed.warned {
        notify(Kind::BudgetWarned, "budget.warn", &[dim], false)?;
    }
    if let Some((writer, id)) = writer.as_ref().zip(opened.as_deref()) {
        crate::storage::repo::decisions::record_opened(tx, writer, id)?;
    }
    for &dim in &crossed.exceeded {
        notify(Kind::BudgetExceeded, "budget.exceeded", &[dim], false)?;
    }
    if opened.is_some() && crossed.exceeded.is_empty() && reason == Some("cost_unknown") {
        notify(Kind::BudgetExceeded, "budget.exceeded", &dims, true)?;
    }
    if let Some(writer) = writer {
        writer.checkpoint(false)?;
    }
    Ok(reason)
}

pub(crate) fn gate(
    tx: &Transaction<'_>,
    run: &str,
    span: &str,
    model: &str,
) -> Result<Option<&'static str>, AppError> {
    evaluate(tx, run, Some((span, model)))
}

pub(crate) async fn launch_gate(db: &Storage, span: &str) -> Result<LaunchAdmission, AppError> {
    db.admit_span(span, true).await
}

impl Storage {
    #[doc(hidden)]
    pub async fn submit_budget_for_test(
        &self,
        _: arr_kernel_api::TestOnly,
        req: OrchDecideReq,
        patch_amount: u64,
    ) -> Result<bool, AppError> {
        use crate::storage::repo::{
            decisions::{
                DecisionActor, DecisionBatch, DecisionResolution, DecisionSubmission, DecisionWrite,
            },
            orchestration::RunPatch,
        };
        let attempt = DecisionSubmission::new(ActorContext::desktop(), req);
        if self.inspect_decision(attempt.clone()).await?.is_some() {
            return Ok(false);
        }
        let req = &attempt.req;
        let view = self.get_run_view(&req.run_id).await?;
        let batch = DecisionBatch {
            run_rev: view.rev,
            patch: RunPatch {
                budget: Some(patch_amount),
                state: view.resume_state,
                ..Default::default()
            },
            steps: vec![],
            cards: vec![],
            reviews: vec![],
            decisions: vec![DecisionWrite::Resolve {
                id: req.decision_id.clone(),
                expected_rev: req.rev,
                resolution: DecisionResolution {
                    choice: req.choice,
                    note: req.note.clone(),
                    actor: DecisionActor::User,
                    choice_json: Some(
                        json!({"confirm":req.supplied_gate()?,"newMaxTokens":amount(req)?}),
                    ),
                },
            }],
        };
        Ok(self.submit_decision(&attempt, batch).await?.1)
    }

    #[doc(hidden)]
    pub async fn budget_admission_for_test(
        &self,
        _: arr_kernel_api::TestOnly,
        span: &str,
        final_check: bool,
    ) -> Result<bool, AppError> {
        Ok(self.admit_span(span, final_check).await? == LaunchAdmission::Admitted)
    }
}

pub(crate) async fn markers(db: &Storage, run: &str) -> Result<Value, AppError> {
    let run = run.to_owned();
    db.read(move |c| {
        let raw: String = c
            .query_row(
                "SELECT COALESCE(json_extract(pins_json,'$.awaiting_budget'),'{}')
            FROM orchestration_runs WHERE id=?1",
                [run],
                |r| r.get(0),
            )
            .map_err(db_error)?;
        serde_json::from_str(&raw).map_err(|_| invalid())
    })
    .await
}

pub(crate) fn raised(
    tx: &Transaction<'_>,
    run: &str,
    to: u64,
    actor: &ActorContext,
    seq: i64,
) -> Result<(), AppError> {
    let mut state = load(tx, run)?.ok_or_else(invalid)?;
    state
        .apply_raise(
            Dimension::Tokens,
            to,
            actor.device_id().unwrap_or("desktop"),
            now_utc_ms(),
            seq,
        )
        .map_err(|_| invalid())?;
    store(tx, run, &state)
}

#[cfg(test)]
mod tests {
    use super::{Dimension::*, *};

    fn budget(tokens: u64, micros: u64) -> Result<BudgetState, AppError> {
        BudgetState::resolve(
            &ActorContext::desktop(),
            Some(BudgetLimits::new(tokens, micros)),
            None,
            None,
        )?
        .ok_or_else(invalid_v2)
    }

    #[test]
    fn warnings_use_exact_integer_thresholds_even_near_the_wire_limit() -> Result<(), AppError> {
        let mut s = budget(MAX_SAFE, MAX_SAFE)?;
        let mut total = Spend {
            tokens: MAX_SAFE * 4 / 5,
            cost_nanos: MAX_SAFE * 800 - 1,
            cost_unknown: false,
        };
        assert_eq!(s.observe(total, 1), Crossings::default());
        total.tokens += 1;
        total.cost_nanos += 1;
        let crossed = s.observe(total, 2);
        assert_eq!(crossed.warned, [Tokens, Cost]);
        assert!(crossed.exceeded.is_empty());
        assert_eq!(s.observe(total, 3), Crossings::default());
        Ok(())
    }

    #[test]
    fn raises_must_cover_spend_and_rearm_only_the_exceeded_dimension() -> Result<(), AppError> {
        let mut s = budget(10, 10)?;
        let mut usage = Spend {
            tokens: 12,
            cost_nanos: 11_001,
            cost_unknown: false,
        };
        let first = s.observe(usage, 1);
        assert_eq!(first.warned, [Tokens, Cost]);
        assert_eq!(first.exceeded, [Tokens, Cost]);
        assert!(s.raise(Cost, 11, "desktop", 2, 10).is_err());
        assert!(s.raise(Tokens, 12, "desktop", 2, 10).is_err());
        assert!(s.raise(Tokens, 0, "desktop", 2, 10).is_err());
        s.raise(Cost, 12, "desktop", 2, 10)?;
        assert_eq!(s.last_raise_audit_seq(), Some(10));
        assert_eq!(s.exceeded_dims(), [Tokens]);
        usage.cost_nanos = 12_000;
        let second = s.observe(usage, 3);
        assert!(second.warned.is_empty());
        assert_eq!(second.exceeded, [Cost]);
        assert_eq!(
            s.exceeded_at,
            Timestamps {
                tokens: Some(1),
                cost: Some(3)
            }
        );
        Ok(())
    }

    #[test]
    fn raise_history_is_bounded_without_truncation_or_partial_mutation() -> Result<(), AppError> {
        let mut s = budget(1, 0)?;
        for n in 2..=17 {
            s.raise(Tokens, n, "desktop", n as i64, n as i64)?;
        }
        let before = s.clone();
        assert!(s.raise(Tokens, 18, "desktop", 18, 18).is_err());
        assert_eq!(s, before);
        assert_eq!(s.raised.len(), 16);
        Ok(())
    }

    #[test]
    fn invalid_limits_and_ambiguous_override_dimensions_are_rejected() -> Result<(), AppError> {
        assert!(budget(MAX_SAFE + 1, 0).is_err());
        assert!(budget(0, MAX_SAFE + 1).is_err());
        for warn_ratio in [f64::NAN, -0.01, 1.01] {
            assert!(BudgetLimits {
                warn_ratio,
                ..BudgetLimits::new(1, 1)
            }
            .validate()
            .is_err());
        }
        let mut s = budget(0, 10)?;
        for dims in [&[][..], &[Tokens], &[Cost, Cost], &[Tokens, Cost]] {
            assert!(s.unlimited_this_run(dims, "desktop", 1, 5).is_err());
        }
        assert!(s.unlimited.is_none());
        s.unlimited_this_run(&[Cost], "desktop", 1, 5)?;
        let original = s.clone();
        s.unlimited_this_run(&[Cost], "desktop", 2, 5)?;
        assert_eq!(s, original);
        Ok(())
    }

    #[test]
    fn missing_counts_or_rate_card_never_erase_known_spend() -> Result<(), AppError> {
        let mut s = budget(0, 10)?;
        let model = "gpt-6.2-sol";
        let mut total = Spend::default();
        total.add_span(&s.pricing, model, Some(1), Some(0), None)?;
        let known = total.cost_nanos;
        assert!(known > 0);
        total.add_span(&s.pricing, model, None, Some(1), None)?;
        assert!(total.cost_unknown);
        assert_eq!(total.tokens, 2);
        assert_eq!(total.cost_nanos, known);
        s.observe(total, 1);
        s.observe(Spend::default(), 2);
        assert_eq!(s.used, total);
        assert_eq!(s.admission(model).reason(), Some("cost_unknown"));
        let mut unknown = budget(0, 10)?;
        unknown.pricing = "unsupported".into();
        assert_eq!(unknown.admission(model).reason(), Some("cost_unknown"));
        Ok(())
    }

    #[test]
    fn overflow_is_an_error_not_a_partial_or_wrapped_charge() {
        let mut total = Spend::default();
        for (input, output) in [(u64::MAX, 1), (0, u64::MAX)] {
            assert!(total
                .add_span(
                    pricing::CURRENT_VERSION,
                    "gpt-6.2-sol",
                    Some(input),
                    Some(output),
                    None,
                )
                .is_err());
            assert_eq!(total, Spend::default());
        }
    }

    #[test]
    fn previously_exceeded_v1_remains_blocked_before_recount() -> Result<(), AppError> {
        let s = upcast_v1(r#"{"v":1,"maxTokens":100,"exceededAt":50}"#)?;
        assert_eq!(s.exceeded_dims(), [Tokens]);
        assert!(upcast_v1(r#"{"v":2,"maxTokens":100}"#).is_err());
        Ok(())
    }
}
