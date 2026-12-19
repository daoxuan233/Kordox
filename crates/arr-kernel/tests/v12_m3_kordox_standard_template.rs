use arr_kernel::orchestrator::workflow::{
    builtin_kordox_standard_template, validate_workflow_template, WorkflowNodeKind, WriteScope,
    BUILTIN_KORDOX_STANDARD,
};

#[test]
fn standard_template_is_read_only_and_valid() {
    use WorkflowNodeKind::*;
    let template = builtin_kordox_standard_template();
    assert_eq!(template.id, BUILTIN_KORDOX_STANDARD);
    assert!(template.builtin);
    validate_workflow_template(&template).unwrap();
    assert_eq!(
        template
            .nodes
            .iter()
            .map(|node| (node.id.as_str(), node.kind))
            .collect::<Vec<_>>(),
        [
            ("triage", Triage),
            ("proposal", Proposal),
            ("r1", Review),
            ("synthesis", Synthesis),
            ("r2", Review),
            ("card_revision", Synthesis),
            ("execution", Execute),
            ("r3", Review),
            ("summary", Summarize),
        ]
    );
    assert_eq!(
        template
            .nodes
            .iter()
            .filter(|node| node.write_permission == WriteScope::SandboxWrite)
            .map(|node| node.id.as_str())
            .collect::<Vec<_>>(),
        ["execution"]
    );
}
