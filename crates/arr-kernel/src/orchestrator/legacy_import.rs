//! Read-only v1 decoders. Keep the old wire formats out of the schedulers.
use super::{
    dag_runtime::Progress,
    events::{GraphState, StandardState, UnifiedRunState, SCHEMA_VERSION},
    mailbox::{recovery_error, restore_triage, Journal},
    plan_driver::Engine,
    workflow::WorkflowTemplateSpec,
};
use crate::{error::AppError, ipc::dto::OrchestrationRunView, storage::Storage};
use std::collections::HashMap;

pub(super) struct LegacyImporter;

fn decode_journal_v1(raw: &str) -> Result<Journal, AppError> {
    serde_json::from_str::<Journal>(raw)
        .ok()
        .filter(|j| j.version == 1)
        .ok_or_else(recovery_error)
}

pub(super) fn decode_progress_v1(
    value: serde_json::Value,
    template: &WorkflowTemplateSpec,
) -> Option<Progress> {
    serde_json::from_value::<Progress>(value).ok().filter(|p| {
        p.version == 1
            && p.latest.len() == template.nodes.len()
            && p.verdicts.len() == template.nodes.len()
            && p.rounds.len() == template.gates.len()
    })
}

impl LegacyImporter {
    async fn decode(
        db: &Storage,
        view: &OrchestrationRunView,
    ) -> Result<UnifiedRunState, AppError> {
        let mut state = UnifiedRunState {
            run_id: view.id.clone(),
            seq: 0,
            engine: Engine::Standard.as_str().into(),
            state: view.state,
            graph: None,
            standard: None,
        };
        if super::is_custom(view.workflow_id.as_deref()) {
            let checkpoint = db.run_workflow(&view.id).await?;
            let template = checkpoint.template.ok_or_else(recovery_error)?.graph;
            let progress = match checkpoint.progress {
                Some(value) => decode_progress_v1(value, &template).ok_or_else(recovery_error)?,
                None => Progress::new(&template),
            };
            state.engine = Engine::Graph.as_str().into();
            state.graph = Some(GraphState {
                progress: serde_json::from_value(serde_json::json!(progress))
                    .map_err(|_| recovery_error())?,
            });
        } else {
            let outputs = db.legacy_run_outputs(&view.id).await?;
            let journal = match outputs.journal {
                Some(raw) => decode_journal_v1(&raw)?,
                None if view.steps.is_empty() => Journal::new(restore_triage(
                    view.triage.clone().ok_or_else(recovery_error)?,
                )),
                None => return Err(recovery_error()),
            };
            let spans: HashMap<_, _> = db
                .list_spans(&view.session_id)
                .await?
                .into_iter()
                .filter(|s| s.view.turn_id == view.turn_id)
                .map(|s| (s.view.id, s.view.final_text))
                .collect();
            state.standard = Some(StandardState::import(journal, view, &spans, outputs.diffs)?);
        }
        Ok(state)
    }
}

// Decode outside the writer; the rev and authority CAS decides which contender commits.
pub(super) async fn take_over(
    db: &Storage,
    view: &OrchestrationRunView,
) -> Result<Engine, AppError> {
    let (authority, _, _) = db.run_authority(&view.id).await?;
    if matches!(authority.as_str(), "none" | "shadow") {
        let state = LegacyImporter::decode(db, view).await?;
        db.import_legacy_run(view.rev, state).await?;
    }
    let (authority, engine, schema) = db.run_authority(&view.id).await?;
    match (authority.as_str(), engine.as_deref(), schema) {
        ("primary", Some("standard"), SCHEMA_VERSION) => Ok(Engine::Standard),
        ("primary", Some("graph"), SCHEMA_VERSION) => Ok(Engine::Graph),
        _ => Err(recovery_error()),
    }
}

#[test]
fn legacy_importer_requires_a_complete_v1_journal() {
    use serde_json::json;
    let mut doc = json!({"version":1,"initial":{"level":"L1","scoreX10":1,"band":"clear","reasons":[],"llmReviewed":false,"llmSpanId":null},"decision_ids":[],"events":[]});
    assert!(decode_journal_v1(&doc.to_string()).is_ok());
    doc["version"] = json!(2);
    assert!(decode_journal_v1(&doc.to_string()).is_err());
    let missing = json!({"version":1,"decision_ids":[],"events":[]});
    assert!(decode_journal_v1(&missing.to_string()).is_err());
    assert!(decode_journal_v1("{").is_err());
}
