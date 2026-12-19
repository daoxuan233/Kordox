#[path = "../../../tools/test_support/fake_exec.rs"]
mod fake_exec;
#[path = "../../../tools/test_support/fixture_sandbox.rs"]
mod fixture_sandbox;
#[allow(dead_code)]
#[path = "../src/companion/test_support.rs"]
mod support;

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    time::Duration,
};

use arr_kernel::{
    error::{AppError, ErrorCode},
    ipc::dto::*,
    orchestrator::{
        core::{
            transition, triage::Triage, DecisionInput, Event, RulesConfig, RunSnapshot,
            SandboxPlacement, SpanBinding, Step, StepFailure,
        },
        events::{fold, FoldError, UpcastError},
        OrchestratorEngine,
    },
    runner::contract::{
        AbortReason, AgentEvent, AgentEventStream, AgentInvokeRequest, ExecutionHandle, ExitInfo,
        RawLine, RunnerEvent, RunnerKind, RunnerSet, Transport,
    },
    runs::RunService,
    storage::repo::{run_event_blobs, run_events, run_events::RunEvent, spans::SpanUsage},
};
use async_trait::async_trait;
use rusqlite::params;
use serde_json::{json, Value};
use support::{Lab, Result as Test};
use tokio::{sync::mpsc, time::timeout};

struct SplitMix64(u64);

impl SplitMix64 {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
}

fn row(kind: &str, seq: i64, payload: Value) -> RunEvent {
    RunEvent {
        run_id: "fold-fixture".into(),
        seq,
        kind: kind.into(),
        schema_version: 1,
        payload,
        idempotency_key: None,
        created_at: seq,
    }
}

fn output(step: &Step, level: TriageLevel, random: u64) -> String {
    use StepKind::*;
    let verdict = ["pass", "changes_requested", "blocking"][(random % 3) as usize];
    let block = |kind, value| format!("```json arrangement-{kind}/v1\n{value}\n```");
    match step.spawn.spec.kind {
        TriageReview => json!({"level":level,"reason":"fixture"}).to_string(),
        Proposal | Synthesis | CardRevision => block(
            "plan",
            json!({
                "summary":"One item","approach":["test"],"risks":[],"openQuestions":[],
                "taskCards":[{"key":"A","title":"Card","goal":"fixture","writeScope":["a.txt"],
                    "acceptance":["check"],"dependsOn":[],"effortHint":null}]
            }),
        ),
        R1Review | R3Review => block("review", json!({"verdict":verdict,"points":[]})),
        R2Review => block(
            "review",
            json!({"verdict":verdict,"points":[],
                "cards":step.spawn.spec.batch_keys.iter().map(|key| json!({
                    "key": key, "verdict": if verdict == "pass" {"pass"} else {"returned"}, "note":""
                })).collect::<Vec<_>>()
            }),
        ),
        Execution | Summary => "fixture summary".into(),
    }
}

fn trial(seed: u64) {
    use OrchestrationState::{Cancelled, Completed, Failed};
    let mut rng = SplitMix64(seed);
    let level = [TriageLevel::L1, TriageLevel::L2, TriageLevel::L3][(rng.next() % 3) as usize];
    let triage = Triage {
        rule_level: level,
        level,
        band: if seed.is_multiple_of(2) {
            TriageBand::Boundary
        } else {
            TriageBand::Clear
        },
        score_x10: 50,
        reasons: vec!["fixture".into()],
        llm_reviewed: false,
        llm_span_id: None,
    };
    let execution = if seed.is_multiple_of(3) {
        ExecutionMode::Sandbox
    } else {
        ExecutionMode::PlanOnly
    };
    let initial: TriageView = triage.clone().into();
    let config = RulesConfig::default();
    let mut expected = RunSnapshot::new(execution, triage);
    let mut events = vec![row(
        "run.started",
        1,
        json!({
            "state":"planning","engine":"standard","initial":initial,"review":config.review,"execution":execution
        }),
    )];
    let mut decision_ids = Vec::new();
    for at in 1i64..=90 {
        if matches!(expected.state, Cancelled | Completed | Failed) {
            break;
        }
        let roll = rng.next();
        let mut text = None;
        let (event, action) = if at == 1 {
            (Event::Start { at }, json!("Start"))
        } else if roll.is_multiple_of(27) || at == 90 {
            (
                Event::Cancel { at, reason: None },
                json!({"Cancel":{"reason":null,"observed":[]}}),
            )
        } else if let Some(decision) = expected.pending_decision() {
            let choices: Vec<_> = decision
                .options
                .choices
                .iter()
                .filter(|option| !option.requires_confirm && option.disabled_reason.is_none())
                .collect();
            let choice = choices[(roll as usize) % choices.len()].choice;
            let id = decision.id;
            let rev = decision.rev;
            (
                Event::Decide {
                    decision: id,
                    rev,
                    choice,
                    at,
                    options: DecisionInput::default(),
                    note: None,
                },
                json!({"Decide":{"id":id.0,"rev":rev,"choice":choice,"effort_max":false,"note":null}}),
            )
        } else {
            let step = expected
                .steps
                .iter()
                .find(|step| matches!(step.state, StepState::Pending | StepState::Running))
                .expect("nonterminal plan must have pending work");
            let token = step.spawn.token;
            let key = (token.id.0, token.dispatch);
            if step.state == StepState::Pending {
                let span_id = format!("span-{}-{}", key.0, key.1);
                let work = (step.spawn.spec.kind == StepKind::Execution).then(|| {
                    std::path::PathBuf::from(if cfg!(windows) {
                        "C:/fixture"
                    } else {
                        "/fixture"
                    })
                    .join("sandbox-work")
                    .join(&span_id)
                    .join("work")
                });
                let span = SpanBinding {
                    span_id: span_id.clone(),
                    runner: RunnerKind::Local,
                    sandbox: work
                        .as_ref()
                        .map(|dir: &std::path::PathBuf| SandboxPlacement {
                            cwd: dir.clone(),
                            span_work_dir: dir.clone(),
                        }),
                    started_at: None,
                    remote_job_id: None,
                };
                expected.assign_transport(token, RunnerKind::Local);
                (
                    Event::StepStarted {
                        step: token,
                        at,
                        span,
                    },
                    json!({"Bind":{"step":key,"span_id":span_id,"runner":"local","work":work}}),
                )
            } else {
                let observed = json!({"step":key,"span_id":step.current_span().unwrap().span_id,
                    "started_at":null,"remote_job":null});
                if roll.is_multiple_of(13) {
                    let error =
                        AppError::new(ErrorCode::ProcessSpawnFailed, "fixture process failure");
                    (
                        Event::StepFailed {
                            step: token,
                            at,
                            failure: StepFailure {
                                code: error.code,
                                message: error.message.clone(),
                                remote_job_id: None,
                                external_approval_only: false,
                            },
                        },
                        json!({"Finish":{"step":key,"observed":observed,"failure":error}}),
                    )
                } else {
                    let body = if roll.is_multiple_of(17) {
                        "invalid structured output".into()
                    } else {
                        output(step, level, roll)
                    };
                    text = Some(body.clone());
                    (
                        Event::StepDone {
                            step: token,
                            at,
                            output: body,
                        },
                        json!({"Finish":{"step":key,"observed":observed,"failure":null}}),
                    )
                }
            }
        };
        expected = transition(&expected, event, &config)
            .unwrap_or_else(|err| panic!("seed={seed}, action={action}: {err}"))
            .next;
        decision_ids
            .extend((decision_ids.len()..expected.decisions.len()).map(|i| format!("d{}", i + 1)));
        events.push(row("plan.event", at + 1, json!({
            "index":at,"at":at,"prereg":false,"assessed":null,"max_allowed":false,"max_verified":null,
            "action":action,"final_text":text,"projection":{"decision_ids":decision_ids,"diffs":{}}
        })));
    }
    assert!(
        matches!(expected.state, Cancelled | Completed | Failed),
        "seed={seed}"
    );
    let pivot = 1 + (rng.next() as usize % events.len());
    let prefix = fold(None, &events[..pivot]).unwrap_or_else(|err| panic!("seed={seed}: {err:?}"));
    let mut serialized = serde_json::to_value(prefix).unwrap();
    assert_eq!(serialized["standard"]["next_index"], pivot);
    assert!(serialized["standard"].get("replay").is_none());
    if seed == 1 {
        let mut invalid = serialized.clone();
        invalid["standard"]["next_index"] = json!(pivot + 1);
        let invalid = row("snapshot", pivot as i64 + 1, invalid);
        assert!(matches!(
            fold(None, &[invalid]),
            Err(FoldError::InvalidPayload { .. })
        ));

        let mut gap = events[..2].to_vec();
        gap[1].seq = 3;
        assert!(matches!(
            fold(None, &gap),
            Err(FoldError::OutOfOrder {
                expected: 2,
                actual: 3
            })
        ));
        gap[1].seq = 2;
        gap[1].payload["index"] = json!(2);
        assert!(matches!(
            fold(None, &gap),
            Err(FoldError::InvalidPayload { seq: 2 })
        ));
    }
    if seed.is_multiple_of(2) {
        serialized["standard"] = json!({"replay": {
            "initial": initial, "review": config.review, "execution": execution,
            "entries": events[1..pivot].iter().map(|event| &event.payload).collect::<Vec<_>>()
        }});
    }
    let checkpoint = row("snapshot", pivot as i64 + 1, serialized);
    let loaded = fold(None, &[checkpoint]).unwrap();
    let mut tail = events[pivot..].to_vec();
    for event in &mut tail {
        event.seq += 1;
    }
    let rebuilt = fold(Some(loaded), &tail).unwrap();
    let direct = fold(None, &events).unwrap();
    for state in [rebuilt.standard.unwrap(), direct.standard.unwrap()] {
        assert_eq!(state.snapshot(), &expected, "seed={seed}");
        assert_eq!(state.decision_ids(), decision_ids, "seed={seed}");
        assert_eq!(state.review(), &config.review);
    }
    events.last_mut().unwrap().schema_version += 1;
    assert!(matches!(
        fold(None, &events),
        Err(FoldError::Upcast(UpcastError::UnsupportedVersion(2)))
    ));
}

#[test]
fn standard_fold_matches_core_across_random_checkpoints() {
    for seed in 0..1024 {
        trial(seed);
    }
}

type RunnerFeed = mpsc::Sender<Result<RunnerEvent, AppError>>;

struct HeldRunner(mpsc::UnboundedSender<(String, RunnerFeed)>);

#[async_trait]
impl Transport for HeldRunner {
    fn id(&self) -> &str {
        "local"
    }

    async fn health_check(&self) -> Result<Vec<NodeStatus>, AppError> {
        Ok(vec![])
    }

    async fn abort(&self, _: &ExecutionHandle, _: AbortReason) -> Result<(), AppError> {
        Ok(())
    }

    async fn invoke(&self, req: AgentInvokeRequest) -> Result<AgentEventStream, AppError> {
        let (tx, events) = mpsc::channel(2);
        self.0.send((req.span_id.clone(), tx)).unwrap();
        Ok(AgentEventStream {
            cleanup: None,
            handle: ExecutionHandle {
                span_id: req.span_id,
            },
            events,
        })
    }
}

const WAIT: Duration = Duration::from_secs(15);

async fn next_step(
    lab: &Lab,
    calls: &mut mpsc::UnboundedReceiver<(String, RunnerFeed)>,
    kind: &str,
) -> Test<(u32, String, RunnerFeed)> {
    let (span, feed) = timeout(WAIT, calls.recv())
        .await
        .map_err(|_| format!("runner did not receive {kind}"))?
        .ok_or("runner closed")?;
    let (seq, actual): (u32, String) = lab.sql.query_row(
        "SELECT seq,kind FROM orchestration_steps WHERE span_id=?1",
        [&span],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    assert_eq!(actual, kind);
    Ok((seq, span, feed))
}

fn finish(feed: RunnerFeed, text: String) -> Test {
    feed.try_send(Ok(RunnerEvent::Parsed {
        raw: RawLine {
            stream: TranscriptStream::Stdout,
            bytes: b"fixture\n".to_vec(),
            received_at: arr_kernel::clock::now_utc_ms(),
        },
        events: vec![AgentEvent::Result {
            final_text: Some(text),
            is_error: false,
            duration_ms: None,
        }],
    }))?;
    feed.try_send(Ok(RunnerEvent::Exited(ExitInfo { code: Some(0) })))?;
    Ok(())
}

fn harvest_diff(lab: &Lab, run: &str, seq: u32, diff: &str) -> Test {
    // Inject the Git harvest payload at the same boundary the writer reads.
    assert_eq!(lab.sql.execute(
        "UPDATE orchestration_steps SET output_json=json_set(COALESCE(output_json,'{}'),'$.diff',?3)
         WHERE run_id=?1 AND seq=?2",
        params![run, seq, diff],
    )?, 1);
    Ok(())
}

fn resolved_events(lab: &Lab, run: &str) -> Test<Vec<RunEvent>> {
    let mut events = run_events::events_since(&lab.sql, run, 0, usize::MAX)?;
    for event in &mut events {
        if let Some(blob) = event.payload["blob"].as_str() {
            let body = run_event_blobs::get(&lab.sql, run, blob)?.ok_or("missing blob")?;
            assert_eq!(event.payload["bytes"], body.len());
            event.payload = serde_json::from_slice(&body)?;
        }
    }
    Ok(events)
}

fn proposal_worker_events(events: &[RunEvent], proposals: [(u32, &str); 2]) -> Test<BTreeSet<i64>> {
    // The host queues and binds both proposals while their workers write span
    // events independently. Compare only those worker writes by causal order.
    let mut worker_seqs = BTreeSet::new();
    let (mut previous_span_done, mut previous_step_done) = (0, 0);
    for (step, span) in proposals {
        let bound = events
            .windows(3)
            .find(|batch| {
                batch[0].kind == "step.queued"
                    && batch[0].payload["seq"] == step
                    && batch[0].payload["span"] == span
                    && batch[1].kind == "plan.event"
                    && batch[2].kind == "transition.recorded"
            })
            .ok_or("missing proposal bind commit")?[2]
            .seq;
        let step_done = events
            .iter()
            .find(|e| {
                e.kind == "step.completed" && e.payload["seq"] == step && e.payload["span"] == span
            })
            .ok_or("missing logical proposal completion")?
            .seq;
        let lifecycle: Vec<_> = events
            .iter()
            .filter(|e| {
                e.payload["span"] == span
                    && e.payload.get("seq").is_none()
                    && matches!(
                        e.kind.as_str(),
                        "step.dispatched" | "step.changed" | "step.completed"
                    )
            })
            .collect();
        assert_eq!(
            lifecycle
                .iter()
                .map(|e| e.kind.as_str())
                .collect::<Vec<_>>(),
            ["step.dispatched", "step.changed", "step.completed"],
            "proposal {step} worker lifecycle"
        );
        let (dispatch, running, done) = (lifecycle[0], lifecycle[1], lifecycle[2]);
        assert_eq!(running.payload["state"], "running");
        assert_eq!(done.payload["state"], "done");
        assert!(bound < dispatch.seq && done.seq < step_done);
        // One slot serializes the workers; the fixture releases the second
        // result only after the host commits the first logical completion.
        assert!(previous_span_done < dispatch.seq && previous_step_done < done.seq);
        (previous_span_done, previous_step_done) = (done.seq, step_done);
        worker_seqs.extend(lifecycle.iter().map(|e| e.seq));
    }
    Ok(worker_seqs)
}

async fn usage_through(lab: &Lab, run: &str, span: &str, target: i64) -> Test {
    let seq: i64 = lab.sql.query_row(
        "SELECT MAX(seq) FROM run_events WHERE run_id=?1",
        [run],
        |row| row.get(0),
    )?;
    for at in seq + 1..=target {
        lab.db
            .upsert_usage(
                span,
                SpanUsage {
                    input: Some(at as u64),
                    output: None,
                    cached: None,
                    source_seq: at as u64,
                    occurred_at: arr_kernel::clock::now_utc_ms(),
                },
            )
            .await?;
    }
    Ok(())
}

#[tokio::test]
async fn unified_commits_and_cancel_match_legacy_with_oversized_checkpoints() -> Test {
    const LIMIT: usize = 8 * 1024 * 1024;
    let lab = Lab::new()?;
    fixture_sandbox::seed_codex(&lab.sql).map_err(|e| e.to_string())?;
    let (tx, mut calls) = mpsc::unbounded_channel();
    let engine = OrchestratorEngine::new(
        lab.db.clone(),
        RunService::new(&lab.paths, |_| {}),
        RunnerSet::with_local(Arc::new(HeldRunner(tx))).with_exec(fake_exec::fake()),
    );
    let mut aliases: Value =
        serde_json::from_str(include_str!("../../../config/model-aliases.e2e.json"))?;
    let codex = &mut aliases["executables"]["codex"];
    codex["command"] = json!(std::env::current_exe()?);
    codex["maxConcurrent"] = json!(1);
    aliases["routing"]["tiers"] = json!({});
    aliases["routing"]["triage"]["llmReviewBands"] = json!([[6.1, 6.3]]);
    for role in ["controller", "claude", "gemini"] {
        aliases["roles"][role] = aliases["roles"]["codex"].clone();
    }
    let aliases: Arc<arr_kernel::aliases::model::AliasConfig> =
        Arc::new(serde_json::from_value(aliases)?);
    let review = ReviewConfig {
        master: false,
        ..Default::default()
    };
    let run = engine
        .start(
            aliases.clone(),
            OrchStartReq {
                session_id: "p1".into(),
                workflow_id: None,
                prompt: "Review.".into(),
                refs: vec![],
                mode: RouteMode::Auto,
                pins: Default::default(),
                review: Some(review.clone()),
                budget: None,
                confirm: None,
                execution: ExecutionMode::PlanOnly,
                write_isolation: None,
                isolation: None,
            },
        )
        .await?
        .run_id;

    // Triage owns the journal row, which the host rewrites on every transition.
    let (_, _, triage) = next_step(&lab, &mut calls, "triage_review").await?;
    finish(
        triage,
        json!({"level":TriageLevel::L2,"reason":"fixture"}).to_string(),
    )?;
    let plan = "```json arrangement-plan/v1\n{\"summary\":\"fixture\",\"approach\":[],\"risks\":[],\"openQuestions\":[]}\n```";
    let (one, first_span, first) = next_step(&lab, &mut calls, "proposal").await?;
    // The first checkpoint must fit even though the complete historical
    // final_text plus the first projected diff would already exceed 8 MiB.
    finish(first, format!("{plan}\n{}", "x".repeat(LIMIT / 2)))?;
    let (two, second_span, second) = next_step(&lab, &mut calls, "proposal").await?;
    timeout(WAIT, async {
        loop {
            let view = lab.db.get_run_view(&run).await?;
            if view
                .steps
                .iter()
                .any(|step| step.seq == one && step.state == StepState::Done)
            {
                return Ok::<_, AppError>(());
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .map_err(|_| "first proposal did not commit")??;
    let first_diff = "+line\n".repeat(750_000);
    harvest_diff(&lab, &run, one, &first_diff)?;
    finish(second, plan.into())?;
    let (three, span, synthesis) = next_step(&lab, &mut calls, "synthesis").await?;
    usage_through(&lab, &run, &span, 200).await?;
    let checkpoint =
        run_events::latest_snapshot(&lab.sql, &run)?.ok_or("missing fitting checkpoint")?;
    assert_eq!(checkpoint.seq, 201);

    let second_diff = "-line\n".repeat(750_000);
    assert!(first_diff.len() + second_diff.len() > LIMIT);
    harvest_diff(&lab, &run, two, &second_diff)?;
    finish(synthesis, "invalid synthesis".into())?;
    let pending = timeout(WAIT, async {
        loop {
            let view = lab.db.get_run_view(&run).await?;
            if let Some(decision) = view
                .decisions
                .into_iter()
                .find(|d| d.state == DecisionState::Pending)
            {
                return Ok::<_, AppError>(decision);
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .map_err(|_| "synthesis did not open a decision")??;

    usage_through(&lab, &run, &span, checkpoint.seq + 203).await?;
    assert_eq!(
        run_events::latest_snapshot(&lab.sql, &run)?.unwrap().seq,
        checkpoint.seq
    );
    let usage = lab.db.usage_for(std::slice::from_ref(&span)).await?;
    assert_eq!(usage[&span].tokens_in, Some((checkpoint.seq + 203) as u64));

    // This fits in raw bytes, but not after JSON escaping. The retry must
    // still resolve the decision and dispatch the next step in the real host.
    harvest_diff(&lab, &run, three, &"\n".repeat(LIMIT / 2))?;
    engine
        .decide_as(
            arr_kernel_api::ActorContext::desktop(),
            Some(aliases),
            OrchDecideReq {
                request_id: arr_kernel::ids::new_id(),
                confirm: None,
                run_id: run.clone(),
                decision_id: pending.id,
                rev: pending.rev,
                choice: DecisionChoiceKind::RetryStep,
                options: None,
                note: None,
            },
        )
        .await?;
    let (_, _, retried) = next_step(&lab, &mut calls, "synthesis").await?;

    let changed = "+edit\n".repeat(750_000);
    harvest_diff(&lab, &run, one, &changed)?;
    harvest_diff(&lab, &run, three, "small replacement")?;
    timeout(WAIT, async {
        tokio::try_join!(
            engine.cancel(OrchCancelReq {
                run_id: run.clone(),
                reason: None,
            }),
            async {
                // The fake runner closes its stream only once cancellation is durable.
                while lab.db.get_run_view(&run).await?.state != OrchestrationState::Cancelled {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                drop(retried);
                Ok(())
            }
        )
    })
    .await
    .map_err(|_| "cancel did not complete")??;
    let view = lab.db.get_run_view(&run).await?;
    assert_eq!(view.state, OrchestrationState::Cancelled);
    assert_eq!(
        run_events::latest_snapshot(&lab.sql, &run)?.unwrap().seq,
        checkpoint.seq
    );

    let events = resolved_events(&lab, &run)?;
    assert_eq!(events[0].payload["host"], "unified");
    let checkpoints: Vec<_> = events
        .iter()
        .filter(|event| event.kind == "snapshot")
        .collect();
    assert_eq!(checkpoints.len(), 1);
    assert!(checkpoints[0].payload["standard"].get("replay").is_none());
    let plans: Vec<_> = events
        .iter()
        .filter(|event| event.kind == "plan.event")
        .collect();
    let mut sent = BTreeMap::<u32, Vec<&str>>::new();
    for event in &plans {
        if let Some(diffs) = event.payload["projection"]["diffs"].as_object() {
            for (step, diff) in diffs {
                sent.entry(step.parse()?)
                    .or_default()
                    .push(diff.as_str().ok_or("invalid diff")?);
            }
        }
    }
    assert!(sent[&one] == [first_diff.as_str(), changed.as_str()]);
    assert!(sent[&two] == [second_diff.as_str()]);
    assert!(sent[&three] == ["small replacement"]);

    let journal: String = lab.sql.query_row(
        "SELECT json_extract(output_json,'$._runtime') FROM orchestration_steps WHERE run_id=?1 AND seq=1",
        [&run], |row| row.get(0),
    )?;
    let journal: Value = serde_json::from_str(&journal)?;
    assert_eq!(journal["version"], 1);
    let entries = journal["events"]
        .as_array()
        .ok_or("missing journal entries")?;
    assert_eq!(plans.len(), entries.len());
    let mut journal_events = vec![events[0].clone()];
    for (index, (entry, event)) in entries.iter().zip(plans).enumerate() {
        let mut recorded = event.payload.clone();
        let fields = recorded.as_object_mut().ok_or("invalid plan event")?;
        let final_text = fields.remove("final_text").unwrap_or(Value::Null);
        let span_text = entry["action"]["Finish"]["observed"]["span_id"]
            .as_str()
            .map(|span_id| {
                lab.sql.query_row(
                    "SELECT final_text FROM execution_spans WHERE id=?1",
                    [span_id],
                    |row| row.get::<_, Option<String>>(0),
                )
            })
            .transpose()?
            .flatten();
        assert_eq!(final_text, json!(span_text));
        fields.remove("projection");
        assert_eq!(fields.remove("index"), Some(json!(index + 1)));
        if entry.get("assessed").is_none() {
            assert_eq!(fields.remove("assessed"), Some(Value::Null));
        }
        assert_eq!(&recorded, entry);
        let mut payload = entry.clone();
        payload["index"] = json!(index + 1);
        payload["final_text"] = json!(span_text);
        journal_events.push(RunEvent {
            seq: index as i64 + 2,
            payload,
            ..event.clone()
        });
    }
    let journal_state = fold(None, &journal_events).unwrap().standard.unwrap();
    let folded = fold(None, &events).unwrap();
    assert_eq!(folded.state, OrchestrationState::Cancelled);
    let standard = folded.standard.unwrap();
    assert_eq!(standard.snapshot(), journal_state.snapshot());
    assert_eq!(json!(standard.initial()), journal["initial"]);
    assert_eq!(json!(standard.decision_ids()), journal["decision_ids"]);
    assert_eq!(standard.review(), &review);

    let mut stmt = lab.sql.prepare(
        "SELECT seq,json_extract(output_json,'$.diff') FROM orchestration_steps
         WHERE run_id=?1 AND json_type(output_json,'$.diff')='text'",
    )?;
    let stored = stmt
        .query_map([&run], |row| {
            Ok((row.get::<_, u32>(0)? as usize, row.get(1)?))
        })?
        .collect::<rusqlite::Result<BTreeMap<usize, String>>>()?;
    assert!(standard.diffs() == &stored);
    let legacy: Value =
        serde_json::from_str(include_str!("fixtures/legacy/golden/standard-fold.json"))?;
    let worker_seqs = proposal_worker_events(&events, [(one, &first_span), (two, &second_span)])?;
    assert_eq!(
        legacy,
        json!({
            "state":folded.state, "review":standard.review(),
            "steps":standard.snapshot().steps.iter().map(|s|(s.spawn.spec.kind,s.state)).collect::<Vec<_>>(),
            "events":events.iter().filter(|e| e.kind!="span.usage" && !worker_seqs.contains(&e.seq)).map(|e| &e.kind).collect::<Vec<_>>(),
            "diffs":stored.iter().map(|(k,v)|(k,v.len())).collect::<Vec<_>>()
        })
    );
    engine.shutdown().await;
    Ok(())
}
