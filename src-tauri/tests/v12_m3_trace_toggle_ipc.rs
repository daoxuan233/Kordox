use std::{collections::BTreeMap, fs, path::Path, time::SystemTime};

use arr_kernel::{
    error::{AppError, ErrorCode},
    ipc::dto::{ExecutionMode, OrchestrationState, RouteMode},
    paths::AppPaths,
    storage::{
        repo::orchestration::{NewRun, RunPatch},
        Storage,
    },
};
use arrangement_studio::{
    ipc::commands::settings::{trace_inspect, trace_record_enabled_get, trace_record_enabled_set},
    trace_recorder::TraceRecorder,
};

type Test<T = ()> = Result<T, Box<dyn std::error::Error>>;

// Type-check the IPC boundary, not just the service behind managed state.
#[allow(dead_code)]
async fn primitive_contract(
    state: tauri::State<'_, TraceRecorder>,
    id: String,
    run: String,
) -> Result<String, AppError> {
    let enabled: bool = trace_record_enabled_get(id.clone(), state.clone()).await?;
    let _: bool = trace_record_enabled_set(id.clone(), enabled, state.clone()).await?;
    trace_inspect(id, run, state).await
}

fn snapshot(root: &Path) -> Test<BTreeMap<String, (SystemTime, Vec<u8>)>> {
    let mut files = BTreeMap::new();
    let mut dirs = vec![root.to_owned()];
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(dir)? {
            let path = entry?.path();
            let bytes = if path.is_dir() {
                dirs.push(path.clone());
                vec![]
            } else {
                fs::read(&path)?
            };
            files.insert(
                path.to_string_lossy().into_owned(),
                (path.metadata()?.modified()?, bytes),
            );
        }
    }
    Ok(files)
}

#[tokio::test]
async fn project_scoped_toggle_and_inspection_are_read_only() -> Test {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let paths = AppPaths {
        data_dir: root.join("data"),
        db_path: root.join("db.sqlite"),
        log_dir: root.join("log"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.json"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("work"),
    };
    fs::create_dir(&paths.data_dir)?;
    let db = Storage::init(&paths)?;
    let a = db.create_project("a".into(), "a".into()).await?.id;
    let b = db.create_project("b".into(), "b".into()).await?.id;
    let recorder = TraceRecorder::new(db.clone(), paths.data_dir.clone());
    let traces = paths.data_dir.join("traces");
    // The storage unit test checks total_changes on the actual writer. The WAL
    // here detects commits by *any* connection across the whole IPC read path.
    let before = || -> Test<_> {
        Ok((
            snapshot(&paths.data_dir)?,
            fs::read(root.join("db.sqlite-wal"))?,
        ))
    };
    for enabled in [false, true] {
        if enabled {
            assert!(recorder.set_enabled(&a, true).await?);
        }
        let unchanged = before()?;
        assert_eq!(recorder.enabled(&a).await?, enabled);
        assert!(!recorder.enabled(&b).await?);
        assert_eq!(
            recorder
                .inspect(&a, &arr_kernel::ids::new_id())
                .await
                .unwrap_err()
                .code,
            ErrorCode::NotFound
        );
        assert_eq!(unchanged, before()?);
        assert!(!traces.exists());
    }
    let session = db.create_session(&a, "toggle".into()).await?;
    let run = db
        .create_run(NewRun {
            session_id: session.id,
            user_prompt: "fixture".into(),
            refs: vec![],
            mode: RouteMode::Auto,
            execution: ExecutionMode::PlanOnly,
            pins: Default::default(),
            review: Default::default(),
            aliases_revision: "fixture".into(),
            triage: None,
            route: vec![],
        })
        .await?
        .view;
    db.apply_transition(
        &run.id,
        run.rev,
        RunPatch {
            state: Some(OrchestrationState::Cancelled),
            ..Default::default()
        },
        vec![],
        vec![],
        vec![],
        vec![],
    )
    .await?;
    let id = &run.id;
    assert_eq!(
        recorder.inspect(&a, id).await.unwrap_err().code,
        ErrorCode::NotFound
    );
    recorder.record_run(&a, id).await?;
    let path = traces.join(format!("{id}.jsonl"));
    let published = fs::read_to_string(&path)?;
    assert!(recorder.set_enabled(&b, true).await?);
    let unchanged = before()?;
    assert_eq!(recorder.inspect(&a, id).await?, published);
    assert_eq!(
        recorder.inspect(&b, id).await.unwrap_err().code,
        ErrorCode::NotFound
    );
    for bad in [
        format!("../{id}"),
        format!("..\\{id}"),
        format!("{id}.jsonl"),
        id.replace('-', ""),
        path.display().to_string(),
    ] {
        assert!(recorder.inspect(&a, &bad).await.is_err());
    }
    assert_eq!(unchanged, before()?);
    assert!(!recorder.set_enabled(&a, false).await?);
    assert_eq!(
        recorder.inspect(&a, id).await.unwrap_err().code,
        ErrorCode::NotFound
    );
    assert_eq!(fs::read_to_string(&path)?, published);
    recorder.set_enabled(&a, true).await?;
    let injected = ["sk-", "123456789abcdef01"].concat();
    for tampered in [
        published.replace("run.started", &injected),
        published.replace("run.started", &injected.replace('-', r"\u002d")),
        published.replace(id, &arr_kernel::ids::new_id()),
        published.replace(
            r#""kind":"run.started""#,
            r#""kind":"run.started","deviceId":"raw""#,
        ),
        published.replace(
            r#""kind":"run.started""#,
            r#""kind":"run.started","accountLabel":"raw""#,
        ),
        format!("{published}{{"),
    ] {
        assert_ne!(tampered, published);
        fs::write(&path, &tampered)?;
        let unchanged = before()?;
        let err = recorder.inspect(&a, id).await.unwrap_err();
        assert!(!err.message.contains(&injected));
        assert_eq!(before()?, unchanged);
    }
    fs::remove_file(&path)?;
    let outside = root.join("outside.jsonl");
    fs::write(&outside, published)?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &path)?;
    #[cfg(windows)]
    if let Err(err) = std::os::windows::fs::symlink_file(&outside, &path) {
        if err.raw_os_error() != Some(1314) {
            return Err(err.into());
        }
        // Windows without developer mode: a junction needs no symlink privilege.
        fs::remove_dir(&traces)?;
        let target = root.join("other");
        fs::create_dir(&target)?;
        fs::rename(&outside, target.join(path.file_name().unwrap()))?;
        assert!(std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(&traces)
            .arg(target)
            .output()?
            .status
            .success());
    }
    assert!(path.is_file());
    assert!(recorder.inspect(&a, id).await.is_err());
    Ok(())
}
