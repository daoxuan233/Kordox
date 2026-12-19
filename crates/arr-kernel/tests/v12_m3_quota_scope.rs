#[allow(dead_code)]
#[path = "fixtures/v12_m2/engine.rs"]
mod engine;
#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[path = "fixtures/v12_m3/resume/mod.rs"]
mod resume;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;
use support::{Lab, Result};

use arr_kernel::{ipc::dto::OrchestrationState, storage::repo::spans::SessionBinding};
use std::{fs, sync::Arc};

#[tokio::test]
async fn interrupted_local_session_resumes_only_with_the_same_label() -> Result {
    for label in ["team", "different"] {
        let mut lab = Lab::new()?;
        let (mut first, stream) = resume::rig(&lab, Some(3))?;
        Arc::make_mut(&mut first.config)
            .aliases
            .get_mut("sol")
            .ok_or("alias")?
            .account = Some("team".into());
        let run = first.start(&lab, true, false, false).await?;
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            stream.reached.notified(),
        )
        .await?;
        first.engine.stop().await;
        let original = lab.db.get_run_view(&run).await?.steps[0]
            .span_id
            .clone()
            .ok_or("first")?;
        lab.db = arr_kernel::storage::Storage::init(&lab.paths)?;
        let (mut second, _) = resume::rig(&lab, None)?;
        Arc::make_mut(&mut second.config)
            .aliases
            .get_mut("sol")
            .ok_or("alias")?
            .account = Some(label.into());
        let pending = lab.db.get_run_view(&run).await?;
        second.decide(engine::decision(&pending, "resume")?).await?;
        let done = second.until(&run, |v| v.ended_at.is_some()).await?;
        second.engine.stop().await;
        assert_eq!(done.state, OrchestrationState::Completed);
        let fresh = done
            .steps
            .last()
            .and_then(|s| s.span_id.as_ref())
            .ok_or("fresh")?;
        let source: Option<String> = lab.sql.query_row(
            "SELECT resumed_from_span_id FROM execution_spans WHERE id=?1",
            [fresh],
            |r| r.get(0),
        )?;
        assert_eq!(source, (label == "team").then_some(original));
    }
    Ok(())
}

#[test]
fn per_install_domain_separated_scopes_do_not_persist_inputs() -> Result {
    let one = tempfile::tempdir()?;
    let two = tempfile::tempdir()?;
    let scope = |path: &std::path::Path, provider: &str, label: Option<&str>, key: Option<&str>| {
        SessionBinding::quota_scope(path, provider, label, key)
    };
    let value = "scope-fixture-value";
    assert_eq!(scope(one.path(), "demo", None, None)?, "unknown:demo");
    let first = scope(one.path(), "demo", Some(" team "), Some(value))?;
    assert_eq!(first, scope(one.path(), "demo", Some("team"), None)?);
    assert_ne!(first, scope(two.path(), "demo", Some("team"), None)?);
    assert_ne!(first, scope(one.path(), "other", Some("team"), None)?);
    let key = scope(one.path(), "demo", None, Some(value))?;
    assert!(key.starts_with("key:") && !key.contains(value));
    let files = fs::read_dir(one.path())?.collect::<std::io::Result<Vec<_>>>()?;
    assert_eq!(files.len(), 1);
    let bytes = fs::read(files[0].path())?;
    assert_eq!(bytes.len(), 32);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(files[0].metadata()?.permissions().mode() & 0o777, 0o600);
    }
    let signing_key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &bytes);
    let mac = ring::hmac::sign(&signing_key, b"quota-scope/v1\0demo\0team");
    assert_eq!(first, format!("label:{}", hex::encode(mac)));
    for bad in [" ", "bad\nlabel", &"a".repeat(65)] {
        assert!(scope(one.path(), "demo", Some(bad), None).is_err());
    }
    Ok(())
}

#[tokio::test]
async fn label_reaches_dispatch_and_not_the_event_stream() -> Result {
    let lab = Lab::new()?;
    let mut rig = engine::Rig::new(&lab, engine::Barrier::None)?;
    Arc::make_mut(&mut rig.config)
        .aliases
        .get_mut("sol")
        .ok_or("alias")?
        .account = Some("private-team".into());
    let run = rig.start(&lab, true, false, false).await?;
    let view = rig.until(&run, |v| v.ended_at.is_some()).await?;
    rig.engine.stop().await;
    assert_eq!(view.state, OrchestrationState::Completed);
    let scope: String = lab.sql.query_row(
        "SELECT quota_scope FROM execution_spans WHERE turn_id=?1",
        [&view.turn_id],
        |r| r.get(0),
    )?;
    assert_eq!(
        scope,
        SessionBinding::quota_scope(&lab.paths.data_dir, "openai", Some("private-team"), None)?
    );
    for event in lab.db.events_since(&run, 0, 1000).await? {
        let text = event.payload.to_string();
        assert!(!text.contains("private-team") && !text.contains("quota-scope.salt"));
    }
    Ok(())
}
