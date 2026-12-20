//! Desktop fixtures only. Phone requests always go through the CCP router.
use anyhow::{ensure, Result};
use arr_kernel::{
    aliases::model::AliasConfig,
    companion::{devices, Clock},
    ids::new_id,
    ipc::dto::{
        DecisionChoiceKind, DecisionKind, DecisionOption, Effort, ExecutionMode, OrchDecideReq,
        OrchTriagePreviewReq, OrchestrationRunView, OrchestrationState, ParserCapabilities, Role,
        RouteMode, RunnerKind, SandboxMergePreviewReq, SandboxMergeReq, SpanState, TriageBand,
        TriageLevel, TriageView,
    },
    orchestrator::OrchestratorEngine,
    paths::AppPaths,
    projects::write_lock::ProjectWriteLock,
    sandbox::{FilesystemSandboxStore, HarvestCtx, SandboxSeed, SandboxStore},
    storage::repo::{
        decisions::{DecisionWrite, NewDecision},
        orchestration::{NewRun, RunPatch},
        spans::{NewSpan, SpanCompletion, SpanUsage},
    },
    storage::Storage,
};
use arr_kernel_api::{ActorContext, Envelope, EventBus, KernelEvent};
use companion_test_gateway::Gateway;
use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Value};
use std::fs;

#[cfg(test)]
#[path = "dispatch.rs"]
mod test_dispatch;

pub const TABLES: [&str; 5] = [
    "decisions",
    "sandbox_merges",
    "orchestration_runs",
    "companion_devices",
    "project_worktrees",
];

// Fixture-only triggers participate in the writer's actual transaction: updates
// count even when row counts are unchanged, and rolled-back writes disappear.
pub fn install_counters(path: &std::path::Path) -> Result<()> {
    let mut db = Connection::open(path)?;
    let tx = db.transaction()?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS fixture_writes(name TEXT PRIMARY KEY, n INTEGER NOT NULL)",
    )?;
    for table in TABLES {
        tx.execute("INSERT OR IGNORE INTO fixture_writes VALUES(?1,0)", [table])?;
        for op in ["INSERT", "UPDATE", "DELETE"] {
            tx.execute_batch(&format!(
                "CREATE TRIGGER IF NOT EXISTS fixture_{table}_{op}
                AFTER {op} ON {table} BEGIN
                UPDATE fixture_writes SET n=n+1 WHERE name='{table}'; END;"
            ))?;
        }
    }
    tx.commit()?;
    Ok(())
}

pub struct Desktop<'a> {
    db: &'a Storage,
    bus: &'a dyn EventBus,
    clock: &'a Clock,
    locks: &'a ProjectWriteLock,
    engine: &'a OrchestratorEngine,
    pub aliases_revision: &'a str,
    aliases_config: &'a AliasConfig,
    sandbox: &'a FilesystemSandboxStore,
}

impl<'a> From<&'a Gateway> for Desktop<'a> {
    fn from(g: &'a Gateway) -> Self {
        Self {
            db: &g.db,
            bus: &g.bus,
            clock: &g.clock,
            locks: &g.locks,
            engine: &g.engine,
            aliases_revision: &g.aliases_revision,
            aliases_config: &g.aliases_config,
            sandbox: &g.sandbox,
        }
    }
}

pub struct Project {
    pub id: String,
    root: tempfile::TempDir,
}

impl Project {
    pub async fn create(db: &Storage) -> Result<Self> {
        // Merge targets must never overlap application data or its key store.
        let root = tempfile::tempdir_in(dunce::canonicalize(std::env::temp_dir())?)?;
        let id = db
            .create_project(
                "Companion fixture".into(),
                root.path().to_string_lossy().into_owned(),
            )
            .await?
            .id;
        Ok(Self { id, root })
    }

    pub async fn provision(&self, g: &Gateway, id: &str) -> Result<()> {
        devices::update(
            &g.db,
            id,
            devices::Policy {
                scopes: vec![self.id.clone()],
                tier_max: arr_ccp::wire::DeviceTier::T3Guarded,
                grants: vec!["force_out_of_scope_merge".into(), "command_approval".into()],
                allow_task_dispatch: true,
                max_task_budget_tokens: 200_000,
                require_webauthn_t2: true,
            },
        )
        .await?;
        Ok(())
    }

    pub async fn dispatch(
        &self,
        g: &Gateway,
        paths: &AppPaths,
        target: Option<&str>,
        allowed: bool,
    ) -> Result<String> {
        let id: String = Connection::open_with_flags(&paths.db_path,OpenFlags::SQLITE_OPEN_READ_ONLY)?.query_row(
            "SELECT id FROM companion_devices WHERE revoked_at IS NULL AND scopes_json=json_array(?1)
             AND (?2 IS NULL OR id=?2) GROUP BY scopes_json HAVING count(*)=1",
            params![self.id,target], |r|r.get(0))?;
        devices::set_task_dispatch(&g.db, &id, allowed, (g.clock)()).await?;
        g.refresh_device(&id).await?;
        Ok(id)
    }

    pub async fn create_item(
        &self,
        g: &Desktop<'_>,
        paths: &AppPaths,
        kind: &str,
        outside: u64,
    ) -> Result<Value> {
        ensure!(
            matches!(
                kind,
                "decision"
                    | "pendingMerge"
                    | "merged"
                    | "worktree"
                    | "interruptedApplying"
                    | "interrupted_applying"
                    | "budgetWarn"
                    | "budgetExceeded"
            ) && outside <= 256
                && (kind == "pendingMerge" || outside == 0),
            "invalid fixture"
        );
        let session = g.db.create_session(&self.id, "Fixture".into()).await?;
        let route = if kind == "budgetExceeded" {
            let preview = g
                .engine
                .triage_preview(
                    g.aliases_config,
                    OrchTriagePreviewReq {
                        session_id: session.id.clone(),
                        prompt: "Fixture".into(),
                        refs: vec![],
                    },
                )
                .await?;
            if let Some(error) = preview.issues.into_iter().next() {
                return Err(error.into());
            }
            preview.route
        } else {
            vec![]
        };
        let run =
            g.db.create_run(NewRun {
                session_id: session.id,
                user_prompt: "Fixture".into(),
                refs: vec![],
                mode: RouteMode::Auto,
                execution: if matches!(kind, "decision" | "budgetWarn" | "budgetExceeded") {
                    ExecutionMode::PlanOnly
                } else {
                    ExecutionMode::Sandbox
                },
                pins: Default::default(),
                review: Default::default(),
                aliases_revision: g.aliases_revision.into(),
                triage: Some(TriageView {
                    level: TriageLevel::L1,
                    score_x10: 6,
                    band: TriageBand::Clear,
                    reasons: vec![],
                    llm_reviewed: false,
                    llm_span_id: None,
                }),
                route,
            })
            .await?
            .view;
        let mut response = json!({"ok":true,"runId":run.id,"projectId":self.id});
        if matches!(kind, "budgetWarn" | "budgetExceeded") {
            return budget(g, paths, &run, kind == "budgetExceeded", response).await;
        }
        if kind == "worktree" {
            g.db.apply_transition(
                &run.id,
                run.rev,
                RunPatch {
                    state: Some(OrchestrationState::Completed),
                    ..Default::default()
                },
                vec![],
                vec![],
                vec![],
                vec![],
            )
            .await?;
            self.worktree(paths, &run.id, (g.clock)())?;
            response["state"] = json!("worktree");
            response["worktreeId"] = json!(run.id);
            return Ok(response);
        }
        if kind == "decision" {
            // Shadow runs project decisions to the outbox in the storage transaction.
            let id = new_id();
            let options = [DecisionChoiceKind::Resume, DecisionChoiceKind::Stop]
                .into_iter()
                .map(|choice| DecisionOption {
                    choice,
                    label: if choice == DecisionChoiceKind::Resume {
                        "Resume"
                    } else {
                        "Stop"
                    }
                    .into(),
                    recommended: choice == DecisionChoiceKind::Stop,
                    requires_confirm: choice == DecisionChoiceKind::Resume,
                    disabled_reason: None,
                })
                .collect();
            g.db.apply_transition(
                &run.id,
                run.rev,
                RunPatch {
                    state: Some(OrchestrationState::AwaitingDecision),
                    resume_state: Some(Some(OrchestrationState::Planning)),
                    ..Default::default()
                },
                vec![],
                vec![],
                vec![DecisionWrite::Insert(NewDecision {
                    id: id.clone(),
                    kind: DecisionKind::AppRestarted,
                    title: "Restart".into(),
                    context: "Fixture".into(),
                    options,
                    step_id: None,
                    task_card_id: None,
                    anchor_span_id: None,
                })],
                vec![],
            )
            .await?;
            response["decisionId"] = json!(id);
            response["rev"] = json!(0);
            response["state"] = json!("pending");
        } else {
            let step = new_id();
            let card = new_id();
            let file = format!("{card}.txt");
            {
                let mut sql = Connection::open(&paths.db_path)?;
                sql.pragma_update(None, "foreign_keys", true)?;
                let tx = sql.transaction()?;
                tx.execute(
                    "INSERT INTO task_cards(id,run_id,card_key,seq,title,goal,write_scope_json,
                        acceptance_json,stage,r3_limit,created_at,updated_at)
                     VALUES(?1,?2,'TC-01',1,'Demo','Demo',json_array(?3),'[]','dispatched',2,?4,?4)",
                    params![card,run.id,file,(g.clock)()])?;
                tx.execute(
                    "INSERT INTO orchestration_steps(id,run_id,task_card_id,seq,phase,kind,role,attempt,state,created_at)
                     VALUES(?1,?2,?3,1,'execution','execution','codex',1,'done',?4)",
                    params![step,run.id,card,(g.clock)()])?;
                tx.commit()?;
            }
            g.db.apply_transition(
                &run.id,
                run.rev,
                RunPatch {
                    state: Some(OrchestrationState::Completed),
                    ..Default::default()
                },
                vec![],
                vec![],
                vec![],
                vec![],
            )
            .await?;
            let store = g.sandbox.clone();
            let work = paths.span_sandbox_dir(&new_id())?.join("work");
            fs::create_dir_all(&work)?;
            fs::write(self.root.path().join(&file), b"before")?;
            let seed = store.seed(
                &SandboxSeed {
                    base_head: None,
                    project_root: self.root.path().to_path_buf(),
                    run_id: run.id.clone(),
                    card_key: "TC-01".into(),
                    attempt: 1,
                    write_scope: vec![file.clone()],
                },
                &work,
            )?;
            fs::write(work.join(&file), b"after")?;
            for i in 0..outside {
                fs::write(work.join(format!("{card}-outside-{i:03}.txt")), b"outside")?;
            }
            let report = store.harvest(
                &HarvestCtx {
                    seed,
                    task_card_id: card.clone(),
                    step_id: step,
                },
                &work,
            )?;
            g.db.record_outputs(&report).await?;
            let preview = store
                .clone()
                .merge_preview(
                    g.db,
                    SandboxMergePreviewReq {
                        run_id: run.id.clone(),
                        task_card_id: card.clone(),
                        attempt: None,
                        target_worktree_id: None,
                    },
                )
                .await?;
            response["taskCardId"] = json!(card);
            response["state"] = json!(kind);
            if matches!(kind, "interruptedApplying" | "interrupted_applying") {
                let id = new_id();
                let sql = Connection::open(&paths.db_path)?;
                sql.pragma_update(None, "foreign_keys", true)?;
                sql.execute("INSERT INTO sandbox_merges(id,run_id,task_card_id,attempt,target_path,merged_files_json,
                    state,idempotency_key,payload_digest,expected_outputs_digest,expected_target_head,expected_target_state,created_at,updated_at)
                    SELECT ?1,?2,?3,1,root_path,'[]','applying',?4,?5,?5,?6,?7,?8,?8 FROM projects WHERE id=?9",
                    params![id,run.id,card,new_id(),preview.outputs_digest,preview.target_head,preview.target_state,(g.clock)(),self.id])?;
                response["mergeId"] = json!(id);
                response["interruptedMergeId"] = json!(id);
                response["state"] = json!("interrupted_applying");
            }
            if kind == "merged" {
                let merged = store
                    .merge_outputs(
                        g.db,
                        g.locks,
                        SandboxMergeReq {
                            run_id: run.id.clone(),
                            task_card_id: card,
                            attempt: None,
                            target_worktree_id: None,
                            expected_target_head: preview.target_head,
                            expected_target_state: preview.target_state,
                            expected_outputs_digest: preview.outputs_digest,
                            idempotency_key: new_id(),
                            confirm: preview.confirm,
                            approved_out_of_scope_paths: vec![],
                            allow_remerge: false,
                        },
                    )
                    .await?;
                response["mergeId"] = json!(merged.merge_id);
                emit(
                    g,
                    &run.id,
                    "kernel.sandbox.merged",
                    KernelEvent::SandboxMerged {
                        merge_id: merged.merge_id,
                    },
                )
                .await?;
            } else {
                emit(
                    g,
                    &run.id,
                    "mod.fixture.merge.ready",
                    KernelEvent::Extension {
                        module_id: "fixture".into(),
                        kind: "merge.ready".into(),
                        payload: json!({"runId":run.id}),
                    },
                )
                .await?;
            }
        }
        Ok(response)
    }

    fn worktree(&self, paths: &AppPaths, run: &str, now: i64) -> Result<()> {
        // This repository and its linked checkout are both disposable fixture directories.
        let git = |args: &[&str]| -> Result<String> {
            let mut command = std::process::Command::new("git");
            for (key, _) in std::env::vars_os()
                .filter(|(k, _)| k.to_string_lossy().to_ascii_uppercase().starts_with("GIT_"))
            {
                command.env_remove(key);
            }
            let output = command
                .current_dir(self.root.path())
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env(
                    "GIT_CONFIG_GLOBAL",
                    if cfg!(windows) { "NUL" } else { "/dev/null" },
                )
                .args([
                    "-c",
                    "core.hooksPath=disabled-hooks",
                    "-c",
                    "user.name=Fixture",
                    "-c",
                    "user.email=fixture@localhost",
                ])
                .args(args)
                .output()?;
            ensure!(output.status.success(), "fixture git operation failed");
            Ok(String::from_utf8(output.stdout)?.trim().to_owned())
        };
        if !self.root.path().join(".git").exists() {
            git(&["init"])?;
            git(&["commit", "--allow-empty", "-m", "Fixture"])?;
        }
        let base = git(&["rev-parse", "HEAD"])?;
        let branch = format!("arrangement/wt-{}", run[19..].replace('-', ""));
        let checkout = paths.data_dir.join("worktrees").join(run);
        git(&[
            "worktree",
            "add",
            "-b",
            &branch,
            checkout
                .to_str()
                .ok_or_else(|| anyhow::anyhow!("invalid fixture path"))?,
            &base,
        ])?;
        fs::write(checkout.join("fixture.txt"), b"snapshot")?;
        let sql = Connection::open(&paths.db_path)?;
        sql.pragma_update(None, "foreign_keys", true)?;
        sql.execute(
            "INSERT INTO project_worktrees(run_id,branch,base_sha,created_at) VALUES(?1,?2,?3,?4)",
            params![run, branch, base, now],
        )?;
        Ok(())
    }

    pub async fn resolve(
        &self,
        g: &Desktop<'_>,
        paths: &AppPaths,
        id: &str,
        rev: u64,
    ) -> Result<Value> {
        let run:String=Connection::open_with_flags(&paths.db_path,OpenFlags::SQLITE_OPEN_READ_ONLY)?.query_row(
            "SELECT d.run_id FROM decisions d JOIN orchestration_runs r ON d.run_id=r.id WHERE d.id=?1 AND r.project_id=?2",
            params![id,self.id],|r|r.get(0))?;
        let request = new_id();
        g.engine
            .decide_as(
                ActorContext::desktop(),
                None,
                OrchDecideReq {
                    run_id: run.clone(),
                    request_id: request.clone(),
                    decision_id: id.into(),
                    rev,
                    choice: DecisionChoiceKind::Stop,
                    confirm: None,
                    note: None,
                    options: None,
                },
            )
            .await?;
        Ok(json!({"ok":true,"decisionId":id,"requestId":request,"state":"resolved","runId":run}))
    }
}

async fn budget(
    g: &Desktop<'_>,
    paths: &AppPaths,
    view: &OrchestrationRunView,
    exceeded: bool,
    mut response: Value,
) -> Result<Value> {
    const MAX: u64 = 100_000;
    let run = &view.id;
    let config = json!({"v":1,"maxTokens":MAX,"warnRatio":0.8,"warnedAt":null,"exceededAt":null,"raised":[],"source":"desktop"});
    {
        let mut sql = Connection::open(&paths.db_path)?;
        let tx = sql.transaction()?;
        tx.execute(
            "UPDATE orchestration_runs SET state='planning',budget_json=?2 WHERE id=?1",
            params![run, config.to_string()],
        )?;
        if exceeded {
            // Takeover must replay a started run. Seed the first planning checkpoint
            // with both proposals pending; the budget gate will pause them before dispatch.
            let at = (g.clock)();
            let checkpoint = json!({"_runtime": {
                "version": 1, "initial": view.triage, "decision_ids": [],
                "events": [{"at": at, "max_allowed": false, "max_verified": null, "action": "Start"}]
            }});
            for (seq, role, slot) in [(1, "claude", "planner"), (2, "gemini", "reviewer")] {
                let output = (seq == 1).then(|| checkpoint.to_string());
                tx.execute(
                    "INSERT INTO orchestration_steps(id,run_id,seq,phase,kind,role,slot,round,
                        attempt,state,output_json,created_at)
                     VALUES(?1,?2,?3,'planning','proposal',?4,?5,0,1,'pending',?6,?7)",
                    params![new_id(), run, seq, role, slot, output, at],
                )?;
            }
        }
        tx.commit()?;
    }
    // Use real span completions so both thresholds and the decision are
    // committed by the production budget gate, never simulated notifications.
    for tokens in [80_000, 20_000]
        .into_iter()
        .take(if exceeded { 2 } else { 1 })
    {
        let span =
            g.db.create_span(NewSpan {
                turn_id: view.turn_id.clone(),
                parent_span_id: None,
                role: Role::Controller,
                slot: None,
                seat: None,
                provider: "fixture".into(),
                executable: "fixture".into(),
                model_alias: "fixture".into(),
                cli_model: "fixture".into(),
                effort: Effort::Low,
                exec_node: "local".into(),
                runner: RunnerKind::Local,
                aliases_revision: "fixture".into(),
                parser_caps: ParserCapabilities::default(),
            })
            .await?;
        g.db.complete_span(
            &span.view.id,
            SpanCompletion {
                state: SpanState::Done,
                exit_code: Some(0),
                error_code: None,
                external_approval_only: false,
                error_message: None,
                final_text: None,
            },
            [0; 32],
            Some(SpanUsage {
                input: None,
                output: Some(tokens),
                cached: None,
                source_seq: 1,
                occurred_at: (g.clock)(),
            }),
        )
        .await?;
    }
    response["maxTokens"] = json!(MAX);
    response["consumedTokens"] = json!(if exceeded { MAX } else { 80_000 });
    response["state"] = json!(if exceeded {
        "budgetExceeded"
    } else {
        "budgetWarn"
    });
    if exceeded {
        let (id, rev): (String,i64) = Connection::open_with_flags(&paths.db_path,OpenFlags::SQLITE_OPEN_READ_ONLY)?.query_row(
            "SELECT id,rev FROM decisions WHERE run_id=?1 AND kind='budget_exceeded' AND state='pending'",
            [run], |r|Ok((r.get(0)?, r.get(1)?)))?;
        response["decisionId"] = json!(id);
        response["rev"] = json!(rev);
    }
    Ok(response)
}

async fn emit(g: &Desktop<'_>, run: &str, topic: &str, payload: KernelEvent) -> Result<()> {
    g.bus
        .publish(Envelope {
            topic: topic.into(),
            schema: 1,
            run_id: Some(run.into()),
            seq: None,
            idempotency_key: None,
            actor: ActorContext::desktop(),
            occurred_at: (g.clock)(),
            payload,
        })
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::observe;
    use arr_kernel::{
        companion::outbox, error::ErrorCode, ipc::dto::OrchDecideOptions, kernel::InMemoryEventBus,
    };
    use arr_kernel_api::{ConfirmGate, ConfirmReason, Tier};
    use rusqlite::OptionalExtension;
    use std::{sync::Arc, time::Duration};

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn budget_exceeded_fixture_persists_confirmed_raise() -> Result<()> {
        let temp = tempfile::tempdir_in(std::env::current_exe()?.parent().unwrap())?;
        let paths = companion_test_gateway::paths(temp.path());
        let db = Storage::init(&paths)?;
        let services = test_dispatch::methods(&paths, &db)?;
        let clock: Clock = Arc::new(arr_kernel::clock::now_utc_ms);
        let desktop = Desktop {
            db: &db,
            bus: &InMemoryEventBus::default(),
            clock: &clock,
            locks: &services.locks,
            engine: &services.engine,
            aliases_revision: &services.config.revision,
            aliases_config: &services.config,
            sandbox: &FilesystemSandboxStore::new(&paths),
        };
        let project = Project::create(&db).await?;
        let exceeded = project
            .create_item(&desktop, &paths, "budgetExceeded", 0)
            .await?;
        let run_id = exceeded["runId"].as_str().unwrap();
        let decision_id = exceeded["decisionId"].as_str().unwrap();
        let new_max_tokens = 110_000_u32;
        let mut req = OrchDecideReq {
            run_id: run_id.into(),
            request_id: new_id(),
            decision_id: decision_id.into(),
            rev: exceeded["rev"].as_u64().unwrap(),
            choice: DecisionChoiceKind::RaiseBudget,
            confirm: None,
            note: None,
            options: Some(OrchDecideOptions {
                new_max_tokens: Some(u64::from(new_max_tokens)),
                effort_max: None,
                confirm: None,
                entry_id: None,
            }),
        };
        let Err(challenge) = desktop
            .engine
            .decide_as(
                ActorContext::desktop(),
                Some(services.config.clone()),
                req.clone(),
            )
            .await
        else {
            anyhow::bail!("budget override must require confirmation");
        };
        assert_eq!(challenge.code, ErrorCode::ConfirmationRequired);
        let detail = challenge.detail.unwrap();
        assert_eq!(detail["tier"], json!(Tier::T2));
        let gate: ConfirmGate = serde_json::from_value(detail)?;
        assert_eq!(gate.reason, ConfirmReason::BudgetOverride);

        let pending: (String, i64, u32, u32) =
            Connection::open_with_flags(&paths.db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?
                .query_row(
                    "SELECT d.state, d.rev, json_extract(r.budget_v2_json,'$.maxTokens'),
                            json_array_length(r.budget_v2_json,'$.raised')
                     FROM decisions d JOIN orchestration_runs r ON r.id=d.run_id
                     WHERE d.id=?1 AND r.id=?2",
                    params![decision_id, run_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )?;
        assert_eq!(pending, ("pending".into(), 0, 100_000, 0));

        req.request_id = new_id();
        req.confirm = Some(gate);
        desktop
            .engine
            .decide_as(ActorContext::desktop(), Some(services.config.clone()), req)
            .await?;

        // The raise changes the v2 authority, not the legacy budget seed.
        let committed: (String, u32, u32, u32, u32, u32) =
            Connection::open_with_flags(&paths.db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?
                .query_row(
                    "SELECT d.state, json_extract(r.budget_v2_json,'$.maxTokens'),
                            json_extract(r.budget_v2_json,'$.raised[0].to'),
                            json_array_length(r.budget_v2_json,'$.raised'),
                            json_extract(r.budget_json,'$.maxTokens'),
                            json_array_length(r.budget_json,'$.raised')
                     FROM decisions d JOIN orchestration_runs r ON r.id=d.run_id
                     WHERE d.id=?1 AND r.id=?2",
                    params![decision_id, run_id],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                        ))
                    },
                )?;
        assert_eq!(
            committed,
            (
                "resolved".into(),
                new_max_tokens,
                new_max_tokens,
                1,
                100_000,
                0
            )
        );
        services.engine.stop().await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn pending_merge_fixture_projects_harvest_target() -> Result<()> {
        let temp = tempfile::tempdir_in(std::env::current_exe()?.parent().unwrap())?;
        let paths = companion_test_gateway::paths(temp.path());
        let db = Storage::init(&paths)?;
        let bus = InMemoryEventBus::default();
        let clock: Clock = Arc::new(arr_kernel::clock::now_utc_ms);
        let projector = outbox::spawn_outbox_projector(&bus, db.clone(), clock.clone());
        let services = test_dispatch::methods(&paths, &db)?;
        let desktop = Desktop {
            db: &db,
            bus: &bus,
            clock: &clock,
            locks: &services.locks,
            engine: &services.engine,
            aliases_revision: &services.config.revision,
            aliases_config: &services.config,
            sandbox: &FilesystemSandboxStore::new(&paths)
                .with_exec(services.runners.exec().clone()),
        };
        let project = Project::create(&db).await?;
        let pending = project
            .create_item(&desktop, &paths, "pendingMerge", 0)
            .await?;
        let sql = Connection::open(&paths.db_path)?;
        let raw = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let raw = sql.query_row(
                    "SELECT summary_json FROM companion_outbox WHERE kind='merge.ready' AND run_id=?1",
                    [pending["runId"].as_str().unwrap()],
                    |r| r.get::<_, String>(0),
                ).optional()?;
                if let Some(raw) = raw {
                    break Ok::<_, rusqlite::Error>(raw);
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }).await??;
        projector.abort();
        ensure!(raw.len() <= 2048);
        assert_eq!(
            serde_json::from_str::<Value>(&raw)?,
            json!({
                "type":"merge.ready", "runId":pending["runId"],
                "taskCardId":pending["taskCardId"], "attempt":1,
            })
        );
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn desktop_transactions_and_projection_are_observable() -> Result<()> {
        let temp = tempfile::tempdir_in(std::env::current_exe()?.parent().unwrap())?;
        let paths = companion_test_gateway::paths(temp.path());
        let db = Storage::init(&paths)?;
        install_counters(&paths.db_path)?;
        let bus = InMemoryEventBus::default();
        let clock: Clock = Arc::new(arr_kernel::clock::now_utc_ms);
        let projector = outbox::spawn_outbox_projector(&bus, db.clone(), clock.clone());
        let services = test_dispatch::methods(&paths, &db)?;
        let exec = services.runners.exec().clone();
        let desktop = Desktop {
            db: &db,
            bus: &bus,
            clock: &clock,
            locks: &services.locks,
            engine: &services.engine,
            aliases_revision: &services.config.revision,
            aliases_config: &services.config,
            sandbox: &FilesystemSandboxStore::new(&paths).with_exec(exec.clone()),
        };
        let project = Project::create(&db).await?;
        let opened = project.create_item(&desktop, &paths, "decision", 0).await?;
        let id = opened["decisionId"].as_str().unwrap();
        let resolved = project.resolve(&desktop, &paths, id, 0).await?;
        let filter = format!("requestId={}", resolved["requestId"].as_str().unwrap());
        let audit = observe::audit(&paths.db_path, &filter)?;
        assert_eq!(audit["decisions"][0]["state"], "resolved");
        assert_eq!(audit["records"][0]["outcome"], "succeeded");
        assert_eq!(audit["businessWrites"], 1);
        assert!(project.resolve(&desktop, &paths, id, 0).await.is_err());
        let stale = observe::audit(&paths.db_path, "")?;
        assert_eq!(audit["committedWrites"], stale["committedWrites"]);
        assert_eq!(stale["businessWrites"], 1);
        // Insert, resolve and persist the guarded receipt. The stale CAS adds nothing.
        assert_eq!(stale["committedWrites"]["decisions"], 3);
        let pending_merge = project
            .create_item(&desktop, &paths, "pendingMerge", 51)
            .await?;
        let merged = project.create_item(&desktop, &paths, "merged", 0).await?;
        let sql = Connection::open(&paths.db_path)?;
        // Waiting for the last bus event also drains the earlier merge.ready event.
        tokio::time::timeout(Duration::from_secs(2), async {
            while !sql.query_row(
                "SELECT EXISTS(SELECT 1 FROM companion_outbox WHERE kind='merge.applied' AND run_id=?1)",
                [merged["runId"].as_str().unwrap()],
                |r| r.get::<_, bool>(0),
            )? {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Ok::<_, anyhow::Error>(())
        })
        .await??;
        let audit = observe::audit(&paths.db_path, "")?;
        // The unified host imports the shadow run before resolving Stop. Its
        // run.imported event projects to run.state as well as the three starts
        // and four state changes. The other rows are two decisions and two merges.
        assert_eq!(audit["counts"]["companion_outbox"], 12);
        assert_eq!(
            sql.query_row(
                "SELECT count(*) FROM run_events WHERE run_id=?1 AND kind='run.imported'",
                [opened["runId"].as_str().unwrap()],
                |r| r.get::<_, u32>(0),
            )?,
            1
        );
        assert_eq!(audit["sandbox_merges"][0]["id"], merged["mergeId"]);
        assert_eq!(audit["sandbox_merges"][0]["state"], "applied");
        assert_eq!(audit["businessWrites"], 2);
        let read = |kind: &str| -> Result<Value> {
            let raw: String = sql.query_row(
                "SELECT summary_json FROM companion_outbox WHERE kind=?1 ORDER BY seq DESC LIMIT 1",
                [kind],
                |r| r.get(0),
            )?;
            ensure!(raw.len() <= 2048);
            Ok(serde_json::from_str(&raw)?)
        };
        let pending = read("decision.pending")?;
        assert_eq!(pending["decisionId"], id);
        assert_eq!(pending["state"], "pending");
        let resolved = read("decision.resolved")?;
        assert_eq!(resolved["decisionId"], id);
        assert_eq!(resolved["state"], "resolved");
        assert_eq!(read("merge.ready")?["runId"], pending_merge["runId"]);
        assert_eq!(read("merge.applied")?["mergeId"], merged["mergeId"]);
        let warn = project
            .create_item(&desktop, &paths, "budgetWarn", 0)
            .await?;
        let warning = read("budget.warn")?;
        assert_eq!(warning["runId"], warn["runId"]);
        assert_eq!(warning["consumedTokens"], 80_000);
        assert!(warning.get("decisionId").is_none());
        let exceeded = project
            .create_item(&desktop, &paths, "budgetExceeded", 0)
            .await?;
        let card = read("budget.exceeded")?;
        assert_eq!(card["decisionId"], exceeded["decisionId"]);
        assert_eq!(card["rev"], 0);
        assert_eq!(card["opens"], "budget");
        assert_eq!(card["consumedTokens"], 100_000);
        assert!(card["options"]
            .as_array()
            .unwrap()
            .iter()
            .any(|o| o["id"] == "raise_budget"));
        assert_eq!(
            sql.query_row("SELECT count(*) FROM span_usage", [], |r| r
                .get::<_, i32>(0))?,
            3
        );
        let locked = project
            .create_item(&desktop, &paths, "interruptedApplying", 0)
            .await?;
        let preview = FilesystemSandboxStore::new(&paths)
            .merge_preview(
                &db,
                SandboxMergePreviewReq {
                    run_id: locked["runId"].as_str().unwrap().into(),
                    task_card_id: locked["taskCardId"].as_str().unwrap().into(),
                    attempt: None,
                    target_worktree_id: None,
                },
            )
            .await?;
        assert_eq!(json!(preview.interrupted_merge_id), locked["mergeId"]);
        let Err(blocked) = FilesystemSandboxStore::new(&paths)
            .merge_outputs(
                &db,
                desktop.locks,
                SandboxMergeReq {
                    run_id: locked["runId"].as_str().unwrap().into(),
                    task_card_id: locked["taskCardId"].as_str().unwrap().into(),
                    attempt: None,
                    target_worktree_id: None,
                    expected_target_head: preview.target_head,
                    expected_target_state: preview.target_state,
                    expected_outputs_digest: preview.outputs_digest,
                    idempotency_key: new_id(),
                    confirm: preview.confirm,
                    approved_out_of_scope_paths: vec![],
                    allow_remerge: false,
                },
            )
            .await
        else {
            anyhow::bail!("interrupted merge must block writes");
        };
        assert_eq!(blocked.detail.unwrap()["reason"], "interrupted_applying");
        let tree = project.create_item(&desktop, &paths, "worktree", 0).await?;
        let id = tree["worktreeId"].as_str().unwrap();
        let checkout = paths.data_dir.join("worktrees").join(id);
        assert!(checkout.join(".git").is_file());
        // Without mandatory writer exclusion, protected discard only accepts
        // an empty checkout. Remove the fixture's untracked file before confirmation.
        #[cfg(not(windows))]
        fs::remove_file(checkout.join("fixture.txt"))?;
        let manager =
            arr_kernel::sandbox::worktree::WorktreeManager::new(&paths.data_dir).with_exec(exec);
        let mut req = arr_kernel::ipc::dto::ProjectWorktreeDiscardReq {
            worktree_id: id.into(),
            confirm: None,
        };
        let challenge = manager
            .discard_with_snapshot_as(&db, ActorContext::desktop(), req.clone(), true)
            .await
            .expect_err("must confirm");
        let detail = challenge.detail.unwrap();
        req.confirm = Some(serde_json::from_value(
            json!({"reason":detail["reason"],"digest":detail["digest"]}),
        )?);
        manager
            .discard_with_snapshot_as(&db, ActorContext::desktop(), req, true)
            .await?;
        assert!(!checkout.exists());
        projector.abort();
        services.engine.stop().await;
        Ok(())
    }
}
