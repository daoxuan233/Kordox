use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{ExecutionMode, WriteIsolationMode},
    orchestrator::workflow::*,
};
use arr_ccp::wire::RaceSeat;

fn invalid() -> AppError {
    AppError::new(ErrorCode::InvalidArgument, "Invalid Companion input")
}

pub(crate) fn workflow_id(seats: &[RaceSeat]) -> Result<String, AppError> {
    use sha2::{Digest, Sha256};
    let bytes = serde_json::to_vec(seats).map_err(|_| invalid())?;
    Ok(hex::encode(
        Sha256::new()
            .chain_update(b"kordox.race.v1\x1f")
            .chain_update(bytes)
            .finalize(),
    ))
}

pub(super) fn template(seats: &[RaceSeat]) -> Result<WorkflowTemplateSpec, AppError> {
    let nodes = seats
        .iter()
        .enumerate()
        .map(|(i, s)| WorkflowNode {
            id: format!("seat-{i}"),
            label: s.seat_id.clone(),
            kind: WorkflowNodeKind::Execute,
            role_slot: Some("executor".into()),
            write_permission: WriteScope::SandboxWrite,
            prompt_template: "Complete the requested change independently.".into(),
            binding: Some(NodeBinding {
                model_id: Some(s.model.trim().to_owned()),
                ..NodeBinding::default()
            }),
            x: 0.,
            y: 100. * i as f64,
        })
        .collect();
    Ok(WorkflowTemplateSpec {
        id: workflow_id(seats)?,
        name: "Companion race".into(),
        description: String::new(),
        builtin: false,
        dispatcher: DispatcherPolicy {
            enabled: false,
            summary_model: None,
            effort: None,
        },
        nodes,
        edges: vec![],
        gates: vec![],
        updated_at: 0,
        isolation: IsolationDefaults {
            execution: ExecutionMode::Sandbox,
            write_isolation: WriteIsolationMode::GitWorktree,
        },
    })
}
