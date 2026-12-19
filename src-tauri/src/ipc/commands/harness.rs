use tauri::State;

use crate::{error::AppError, ipc::dto::*, AppState};

#[tauri::command]
pub async fn verify_profile_get(
    req: VerifyProfileGetReq,
    state: State<'_, AppState>,
) -> Result<Option<VerifyProfileView>, AppError> {
    state.storage.verify_profile_get(req, &state.runs).await
}

// The decision mailbox runs the same guarded inspection, transactional
// revalidation and durable replay as orch_decide. Never resolve out of band.
#[tauri::command]
pub async fn verify_profile_trust(
    req: HarnessDecisionReq,
    state: State<'_, AppState>,
) -> Result<OrchestrationRunView, AppError> {
    state
        .orchestrator
        .decide_as(
            super::desktop_owner(),
            state.aliases.config().ok(),
            req.decision(DecisionChoiceKind::TrustAndRun),
        )
        .await
}

#[tauri::command]
pub async fn card_verifications_list(
    req: CardVerificationsListReq,
    state: State<'_, AppState>,
) -> Result<Vec<CardVerificationView>, AppError> {
    state.storage.card_verifications_list(req).await
}

#[tauri::command]
pub async fn card_verify_override(
    req: CardVerifyOverrideReq,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state
        .storage
        .card_verify_override(super::desktop_owner(), req)
        .await
}

#[tauri::command]
pub async fn harvest_findings_list(
    req: HarvestFindingsListReq,
    state: State<'_, AppState>,
) -> Result<Vec<HarvestFindingView>, AppError> {
    state.storage.harvest_findings_list(req).await
}

#[tauri::command]
pub async fn harvest_findings_accept(
    req: HarnessDecisionReq,
    state: State<'_, AppState>,
) -> Result<OrchestrationRunView, AppError> {
    state
        .orchestrator
        .decide_as(
            super::desktop_owner(),
            state.aliases.config().ok(),
            req.decision(DecisionChoiceKind::AcceptFindings),
        )
        .await
}

#[tauri::command]
pub async fn card_worktrees_list(
    req: CardWorktreesListReq,
    state: State<'_, AppState>,
) -> Result<Vec<CardWorktreeView>, AppError> {
    state.storage.card_worktrees_list(req).await
}
