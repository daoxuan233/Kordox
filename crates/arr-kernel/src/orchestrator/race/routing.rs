use super::OrchestratorEngine;
use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{RouteEntryView, RoutePins, RoutingSuggestionAcceptReq, RoutingSuggestionAccepted},
    storage::{
        lane,
        repo::{
            approval_audit::{self, db_error, AuditEntry},
            race,
        },
    },
};
use arr_kernel_api::{ActorContext, Channel};
use arr_types::{DataDrivenMode, RouteAdjustment, SeatRef, WorkflowSlot};
use rusqlite::{params, OptionalExtension};
use serde_json::json;

impl OrchestratorEngine {
    pub async fn routing_suggestion_accept(
        &self,
        req: RoutingSuggestionAcceptReq,
    ) -> Result<RoutingSuggestionAccepted, AppError> {
        self.accept_suggestion(ActorContext::desktop(), req.run_id, req.slot, req.seat)
            .await
    }

    pub(crate) async fn accept_suggestion(
        &self,
        actor: ActorContext,
        run_id: String,
        slot: WorkflowSlot,
        seat: SeatRef,
    ) -> Result<RoutingSuggestionAccepted, AppError> {
        if actor.channel() != Channel::Desktop {
            return Err(AppError::new(
                ErrorCode::GuardForbidden,
                "Desktop approval required",
            ));
        }
        race::write(&self.services.db, move |tx| {
            let invalid =
                || AppError::new(ErrorCode::InvalidArgument, "No matching route suggestion");
            if slot != WorkflowSlot::Executor {
                return Err(invalid());
            }
            let (routes, pins): (String, String) = tx
                .query_row(
                    "SELECT route_json,pins_json FROM orchestration_runs WHERE id=?1",
                    [&run_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(db_error)?
                .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Run not found"))?;
            let routes: Vec<RouteEntryView> =
                serde_json::from_str(&routes).map_err(|_| invalid())?;
            let pins: RoutePins = serde_json::from_str(&pins).map_err(|_| invalid())?;
            let from = routes
                .iter()
                .filter(|r| r.slot == Some(slot))
                .flat_map(|r| &r.adjustments)
                .find_map(|item| match item {
                    RouteAdjustment::DataDriven {
                        slot: suggested,
                        from,
                        to,
                        mode: DataDrivenMode::Suggested,
                        ..
                    } if *suggested == slot && *to == seat => Some(from),
                    _ => None,
                })
                .ok_or_else(invalid)?;

            // Don't advance the host's optimistic revision or rewrite a dispatched step.
            // The lane key is merged alongside workflow progress and capacity markers.
            if let Some(pin) = lane::pin(&pins, slot) {
                if pin.alias.as_ref() != Some(&seat.alias_id)
                    || pin.node.as_ref() != Some(&seat.device_id)
                {
                    return Err(invalid());
                }
            } else {
                let patch =
                    json!({(lane::lane_code(slot)): {"alias":seat.alias_id,"node":seat.device_id}});
                tx.execute(
                    "UPDATE orchestration_runs SET pins_json=json_patch(pins_json,?2) WHERE id=?1",
                    params![run_id, patch.to_string()],
                )
                .map_err(db_error)?;
                approval_audit::append(
                    tx,
                    &AuditEntry {
                        action: "routing.suggestion_accepted".into(),
                        target_id: run_id.clone(),
                        tier: "t1".into(),
                        actor_kind: "user".into(),
                        channel: "desktop".into(),
                        actor_device_id: None,
                        request_id: None,
                        webauthn_used: false,
                        outcome: "succeeded".into(),
                        detail: json!({"runId":run_id,"slot":slot,"from":from,"to":seat}),
                        occurred_at: now_utc_ms(),
                    },
                )?;
            }
            let mut stmt = tx
                .prepare(
                    "SELECT id FROM orchestration_steps WHERE run_id=?1 AND kind='execution'
                 AND state='pending' AND span_id IS NULL ORDER BY seq",
                )
                .map_err(db_error)?;
            let applies_to_steps = stmt
                .query_map([&run_id], |row| row.get(0))
                .map_err(db_error)?
                .collect::<rusqlite::Result<_>>()
                .map_err(db_error)?;
            Ok(RoutingSuggestionAccepted {
                run_id,
                slot,
                seat,
                applies_to_steps,
            })
        })
        .await
    }
}
