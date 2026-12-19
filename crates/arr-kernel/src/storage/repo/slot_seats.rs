//! Ordered routing preferences. Availability is live; it is never stored as a grant.
use arr_kernel_api::ActorContext;
use arr_types::{ExecutionSeat, WorkflowSlot as Slot};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::{encode_json, exe_caps::invocation_seat, read_json};
use crate::{
    aliases::model::AliasConfig,
    approval::service::{run_guarded, SlotSeatsChange},
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{
        RoutePins, SlotSeatIssue, SlotSeats, SlotSeatsEntryView, SlotSeatsSetReq, SlotSeatsView,
    },
    policy::{PlacementCheck, PolicyEngine},
    preflight::{check_cli_login, check_remote_device},
    runner::contract::{ResolvedInvocation, RunProfile, RunnerKind},
    storage::{
        db::{db_error, db_unavailable},
        lane, Storage,
    },
};

pub(crate) const KEY: &str = "routing.slot_seats.v1";
const SLOTS: [Slot; 6] = [
    Slot::Controller,
    Slot::Planner,
    Slot::Reviewer,
    Slot::Synthesizer,
    Slot::Executor,
    Slot::Verifier,
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SlotSeatPlan {
    pub revision: u32,
    pub slots: [SlotSeats; SLOTS.len()],
}

impl Default for SlotSeatPlan {
    fn default() -> Self {
        Self {
            revision: 0,
            slots: SLOTS.map(|slot| SlotSeats {
                slot,
                seats: vec![],
            }),
        }
    }
}

impl SlotSeatPlan {
    pub fn seats(&self, slot: Slot) -> &[ExecutionSeat] {
        self.slots
            .iter()
            .find(|entry| entry.slot == slot)
            .map_or(&[], |entry| &entry.seats)
    }

    pub(crate) fn load(conn: &Connection) -> Result<Self, AppError> {
        let plan = conn
            .query_row(
                "SELECT value_json FROM app_settings WHERE key=?1",
                [KEY],
                |row| read_json::<Self>(row, 0),
            )
            .optional()
            .map_err(db_error)?
            .unwrap_or_default();
        if !plan.slots.iter().map(|s| s.slot).eq(SLOTS) || validate(&plan.slots).is_err() {
            return Err(db_unavailable("Invalid stored slot seat plan"));
        }
        Ok(plan)
    }

    pub(crate) fn replacement(&self, req: &SlotSeatsSetReq) -> Result<Self, AppError> {
        validate(&req.slots)?;
        if req.expected_revision != self.revision {
            let mut error = AppError::new(
                ErrorCode::DecisionStale,
                "Slot seat plan revision changed; reload before saving",
            );
            error.detail = Some(json!({
                "reason": "slot_seats_revision_conflict",
                "expectedRevision": req.expected_revision, "actualRevision": self.revision,
            }));
            return Err(error);
        }
        let revision = self
            .revision
            .checked_add(1)
            .ok_or_else(|| db_unavailable("Slot seat revision exhausted"))?;
        // Set replaces the entire plan. An omitted slot resumes automatic routing.
        let slots = SLOTS.map(|slot| SlotSeats {
            slot,
            seats: req
                .slots
                .iter()
                .find(|s| s.slot == slot)
                .map(|s| s.seats.clone())
                .unwrap_or_default(),
        });
        Ok(Self { revision, slots })
    }

    async fn view(self, db: &Storage, config: &AliasConfig) -> SlotSeatsView {
        let mut slots = Vec::with_capacity(SLOTS.len());
        for SlotSeats { slot, seats } in self.slots {
            let mut issues = Vec::new();
            for seat in &seats {
                if let Err(error) =
                    resolve_seat(db, config, slot, seat, RunProfile::ReadOnlyChat).await
                {
                    issues.push(SlotSeatIssue {
                        seat: seat.reference(),
                        code: error.code,
                        message: error.message,
                    });
                }
            }
            slots.push(SlotSeatsEntryView {
                slot,
                seats,
                issues,
            });
        }
        SlotSeatsView {
            revision: self.revision,
            slots,
        }
    }
}

fn validate(slots: &[SlotSeats]) -> Result<(), AppError> {
    let invalid = |message| AppError::new(ErrorCode::InvalidArgument, message);
    for (i, entry) in slots.iter().enumerate() {
        if slots[..i].iter().any(|s| s.slot == entry.slot) {
            return Err(invalid("Duplicate workflow slot"));
        }
        if entry.seats.len() > 4 {
            return Err(invalid("At most four seats are allowed per slot"));
        }
        for (j, seat) in entry.seats.iter().enumerate() {
            if [&seat.alias_id, &seat.executable_id, &seat.device_id]
                .iter()
                .any(|id| id.trim().is_empty() || id.chars().any(char::is_control))
            {
                return Err(invalid("Invalid seat identifier"));
            }
            if entry.seats[..j]
                .iter()
                .any(|s| s.reference() == seat.reference())
            {
                return Err(invalid("Duplicate seat in workflow slot"));
            }
        }
    }
    Ok(())
}

pub(crate) async fn resolve_seat(
    db: &Storage,
    config: &AliasConfig,
    slot: Slot,
    seat: &ExecutionSeat,
    profile: RunProfile,
) -> Result<ResolvedInvocation, AppError> {
    let alias = config
        .aliases
        .get(&seat.alias_id)
        .ok_or_else(|| AppError::new(ErrorCode::AliasNotFound, "Alias is not configured"))?;
    if !alias.enabled {
        return Err(AppError::new(ErrorCode::AliasDisabled, "Alias is disabled"));
    }
    if alias.executable != seat.executable_id {
        return Err(AppError::new(
            ErrorCode::InvalidArgument,
            "Seat executable does not match the alias",
        ));
    }
    let (invocation, _) = config.resolve_with_placement(
        lane::role(slot),
        Some(&seat.alias_id),
        Some(seat.effort),
        Some(&seat.device_id),
        profile,
        PlacementCheck::Plan,
    )?;
    if invocation_seat(&invocation) != *seat {
        return Err(AppError::new(
            ErrorCode::NodeUnavailable,
            "Seat device does not match the resolved node",
        ));
    }
    crate::runner::local_cli::check_delivery(invocation.program_kind, &invocation.prompt_delivery)?;
    if invocation.runner == RunnerKind::Local {
        check_cli_login(db, &seat.executable_id).await?;
    } else {
        check_remote_device(db, config, &seat.executable_id, &seat.device_id).await?;
    }
    Ok(invocation)
}

impl Storage {
    pub async fn slot_seat_plan(&self) -> Result<SlotSeatPlan, AppError> {
        self.read(SlotSeatPlan::load).await
    }

    /// Attach defaults from this database without converting them to per-run pins.
    pub async fn planned_route_pins(&self, mut pins: RoutePins) -> Result<RoutePins, AppError> {
        pins.slot_seat_plan = Some(std::sync::Arc::new(self.slot_seat_plan().await?));
        Ok(pins)
    }

    pub async fn slot_seats_get(&self, base: &AliasConfig) -> Result<SlotSeatsView, AppError> {
        let plan = self.slot_seat_plan().await?;
        let config = PolicyEngine::runtime_config(self, base).await?;
        Ok(plan.view(self, &config).await)
    }

    pub async fn slot_seats_set(
        &self,
        actor: ActorContext,
        req: SlotSeatsSetReq,
        base: &AliasConfig,
    ) -> Result<SlotSeatsView, AppError> {
        let config = PolicyEngine::runtime_config(self, base).await?;
        // Guard::transaction holds BEGIN IMMEDIATE from the revision check through the audit.
        let plan = run_guarded(
            self,
            SlotSeatsChange(actor, req),
            |guard, tx, (permit, prev, next)| {
                save(tx, &next)?;
                guard.succeeded(
                    tx,
                    permit,
                    json!({"previous_value": prev, "new_value": next}),
                    "slot_seats_updated",
                    "app_setting",
                    json!({"revision": next.revision}),
                )?;
                Ok(next)
            },
        )
        .await?;
        Ok(plan.view(self, &config).await)
    }
}

fn save(tx: &Transaction<'_>, plan: &SlotSeatPlan) -> Result<(), AppError> {
    tx.execute(
        "INSERT INTO app_settings(key,value_json,updated_at) VALUES(?1,?2,?3)
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at",
        params![KEY, encode_json(plan)?, now_utc_ms()],
    ).map_err(db_error)?;
    Ok(())
}
