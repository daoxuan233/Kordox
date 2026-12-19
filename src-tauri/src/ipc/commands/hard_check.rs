use crate::{
    error::{AppError, ErrorCode},
    hard_check::AstGrepProbeView,
    AppState,
};
use tauri::State;

#[tauri::command]
pub async fn ast_grep_probe(state: State<'_, AppState>) -> Result<AstGrepProbeView, AppError> {
    let runner = state.runs.hard_check_runner();
    tokio::task::spawn_blocking(move || {
        #[cfg(feature = "mod-sandbox")]
        if let Some(runner) = runner {
            return AstGrepProbeView::probe(runner.as_ref());
        }
        #[cfg(not(feature = "mod-sandbox"))]
        let _ = runner;
        AstGrepProbeView::default()
    })
    .await
    .map_err(|_| AppError::new(ErrorCode::ProcessSpawnFailed, "ast-grep probe interrupted"))
}
