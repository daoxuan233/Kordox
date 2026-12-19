use std::collections::HashSet;

use serde_json::json;
use sha2::{Digest, Sha256};

use super::{invalid, template, AppError, RaceSpec, WorkflowTemplateSpec};
use crate::{sandbox::VerificationSource, verification::valid_check_id};

pub(crate) fn template_v2(spec: &RaceSpec) -> Result<WorkflowTemplateSpec, AppError> {
    let protocol = &spec.adversarial;
    let Some(check) = protocol.check_id.as_deref() else {
        let mut error = invalid("spec.adversarial.checkId");
        error.detail = Some(json!({"reason":"adversarial_unavailable"}));
        return Err(error);
    };
    if !valid_check_id(check) {
        return Err(invalid("spec.adversarial.checkId"));
    }

    let mut graph = template::template(&spec.seats)?;
    let bytes = serde_json::to_vec(&spec.seats).map_err(|_| invalid("spec.seats"))?;
    graph.id = hex::encode(
        Sha256::new()
            .chain_update(b"kordox.race.v2\x1f")
            .chain_update(bytes)
            .finalize(),
    );
    let mut directories = HashSet::new();
    for node in &mut graph.nodes {
        let dir = VerificationSource::test_directory(&protocol.tests_dir, &node.label)?;
        if !directories.insert(dir.to_lowercase()) {
            return Err(invalid("spec.seats.seatId"));
        }
        node.prompt_template.push_str(&format!(
            "\n\nImplement the specification and write boundary tests under {dir}/. \
             Do not write to any other test directory. Writes outside your own test directory \
             and the card's write scope will be flagged by the harvest gate."
        ));
    }
    Ok(graph)
}
