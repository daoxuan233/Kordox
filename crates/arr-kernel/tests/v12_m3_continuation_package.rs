#[allow(dead_code)]
#[path = "v12_m3_cross_node_switch.rs"]
mod cross_node;
use cross_node::support;

#[tokio::test]
async fn cross_scope_and_cross_node_never_reuse_session_or_deliver_credentials() -> support::Result
{
    use cross_node::harness::{run, Target};
    for target in [Target::Local, Target::Modern] {
        let lab = support::Lab::new()?;
        let (view, calls) = run(&lab, target).await?;
        assert_eq!(
            view.state,
            arr_kernel::ipc::dto::OrchestrationState::Completed
        );
        let calls = calls.0.lock().map_err(|_| "calls")?;
        let prompt = &calls[1].1;
        assert!(prompt.contains("Original task") && prompt.contains("Progress marker"));
        assert!(prompt
            .lines()
            .any(|line| line == "Add OAuth login with token refresh"));
        assert!(prompt.contains("Test using account [redacted]."));
        assert!(prompt.len() <= 65_536);
        for private in [
            "private-account",
            "other-account",
            "private-token",
            "peer-account",
            "prompt-credential-fixture",
        ] {
            assert!(!prompt.contains(private));
        }
        let reused: i64 = lab.sql.query_row(
            "SELECT count(*) FROM execution_spans WHERE turn_id=?1 AND resumed_from_span_id IS NOT NULL",
            [&view.turn_id], |r| r.get(0),
        )?;
        assert_eq!(reused, 0);
    }
    Ok(())
}

#[tokio::test]
async fn writer_package_names_the_retained_harvest_without_credentials() -> support::Result {
    use cross_node::harness::{run_writer, Target, Writer};
    let lab = support::Lab::new()?;
    let (view, calls, _) = run_writer(&lab, Target::Local, Writer::Dirty).await?;
    let rows = lab.db.card_worktrees(&view.id).await?;
    let source = rows.first().ok_or("first harvest")?;
    let calls = calls.0.lock().map_err(|_| "calls")?;
    let prompt = &calls.get(1).ok_or("second prompt")?.1;
    assert!(prompt.contains(source.harvest_sha.as_deref().ok_or("harvest SHA")?));
    assert!(prompt.contains(source.harvest_ref.as_deref().ok_or("harvest ref")?));
    assert!(prompt.contains("Worktree diff summary: 1 changed file(s)."));
    assert!(prompt.contains("Original task") && prompt.contains("Progress marker"));
    assert!(prompt.len() <= 65_536);
    for private in ["private-account", "other-account", "private-token"] {
        assert!(!prompt.contains(private));
    }
    let reused: i64 = lab.sql.query_row(
        "SELECT count(*) FROM execution_spans WHERE turn_id=?1 AND resumed_from_span_id IS NOT NULL",
        [&view.turn_id], |r| r.get(0),
    )?;
    assert_eq!(reused, 0);
    Ok(())
}
