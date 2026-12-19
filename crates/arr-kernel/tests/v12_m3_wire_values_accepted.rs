use arr_kernel::{
    ipc::dto::{DecisionChoiceKind, DecisionKind},
    paths::AppPaths,
    storage::Storage,
};
use rusqlite::{ffi, params, Connection};

#[test]
fn accepts_serde_wire_values_through_m4_but_not_unknown_tags(
) -> Result<(), Box<dyn std::error::Error>> {
    use DecisionChoiceKind::*;
    use DecisionKind::*;

    let dir = tempfile::tempdir()?;
    let paths = AppPaths {
        data_dir: dir.path().into(),
        db_path: dir.path().join("db"),
        log_dir: dir.path().join("log"),
        config_dir: dir.path().join("config"),
        aliases_path: dir.path().join("aliases.json"),
        temp_dir: dir.path().join("temp"),
        sandbox_work_dir: dir.path().join("work"),
    };
    let _storage = Storage::init(&paths)?;
    let db = Connection::open(&paths.db_path)?;
    db.pragma_update(None, "foreign_keys", true)?;
    db.execute_batch(
        "INSERT INTO projects (id, name, root_path, created_at) VALUES ('p', 'project', 'root', 1);
         INSERT INTO sessions (id, project_id, title, status, created_at, updated_at)
            VALUES ('s', 'p', 'session', 'done', 1, 2);
         INSERT INTO turns (id, session_id, seq, user_prompt, created_at) VALUES ('t', 's', 1, 'test', 1);
         INSERT INTO orchestration_runs (id, project_id, session_id, turn_id, state, route_mode,
            execution_mode, review_json, aliases_revision, created_at, updated_at, ended_at)
            VALUES ('r', 'p', 's', 't', 'completed', 'auto', 'sandbox', '{}', 'fixture', 1, 2, 2);",
    )?;
    db.execute_batch(
        "INSERT INTO task_cards (id, run_id, card_key, seq, title, goal, write_scope_json,
            acceptance_json, stage, r3_limit, created_at, updated_at)
         VALUES ('card', 'r', 'TC-01', 1, 'test', 'test', '[]', '[]', 'issued', 2, 1, 2);",
    )?;
    let insert_kind = |kind: &str, card: Option<&str>| {
        db.execute(
            "INSERT INTO decisions (id, run_id, kind, state, task_card_id, title, context_json,
                options_json, created_at)
             VALUES (?1, 'r', ?1, 'superseded', ?2, 'test', '{}', '[]', 1)",
            params![kind, card],
        )
    };
    for kind in [
        D4PlanDispute,
        D4TaskcardDispute,
        R3Fuse,
        StepFailure,
        PlanInvalid,
        AppRestarted,
        VerifyFailed,
        VerifyUntrusted,
        HarvestFindings,
        SeatConfirm,
        BudgetExceeded,
        CapacityExhausted,
        RecoveryDiverged,
        SandboxUnavailable,
        MergeConflict,
        ContractDrift,
        RaceInconclusive,
    ] {
        let wire = serde_json::to_value(kind)?;
        let card = matches!(
            kind,
            R3Fuse | VerifyFailed | HarvestFindings | MergeConflict | ContractDrift
        )
        .then_some("card");
        assert_eq!(
            insert_kind(
                wire.as_str().ok_or("kind must serialize as a string")?,
                card
            )?,
            1
        );
    }
    assert_check(insert_kind("unknown_kind", None));

    let insert_choice = |choice: &str| {
        db.execute(
            "INSERT INTO decisions (id, run_id, kind, state, title, context_json, options_json,
                created_at, resolved_at, choice)
             VALUES (?1, 'r', 'plan_invalid', 'resolved', 'test', '{}', '[]', 1, 2, ?1)",
            [choice],
        )
    };
    for choice in [
        SynthesizeWithDispute,
        AdoptClaude,
        AdoptGemini,
        ForceDispatch,
        ReviseOnce,
        AuthorizeExtraRound,
        AcceptCurrent,
        Replan,
        RetryStep,
        Resume,
        Stop,
        AuthorizeExtraHeal,
        AcceptUnverified,
        SkipVerify,
        TrustAndRun,
        AcceptFindings,
        SwitchSeat,
        ConfirmSeat,
        RaiseBudget,
        WaitAndResume,
        RunWeakIsolation,
        UnlimitedThisRun,
        Mediate,
        EjectCard,
        RequeueWithNotice,
        AcceptDrift,
        PickWinner,
    ] {
        let wire = serde_json::to_value(choice)?;
        assert_eq!(
            insert_choice(wire.as_str().ok_or("choice must serialize as a string")?)?,
            1
        );
    }
    assert_check(insert_choice("unknown_choice"));
    Ok(())
}

fn assert_check(result: rusqlite::Result<usize>) {
    assert!(matches!(
        result,
        Err(error) if error.sqlite_error().is_some_and(|e| e.extended_code == ffi::SQLITE_CONSTRAINT_CHECK)
    ));
}
