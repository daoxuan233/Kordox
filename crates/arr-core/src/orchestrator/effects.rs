//! The only adapter from core effects to runner work.

use std::{collections::HashMap, path::PathBuf, sync::Arc};

use serde_json::json;
use tokio::task::JoinSet;

use crate::{
    aliases::model::AliasConfig,
    error::{AppError, ErrorCode},
    ipc::dto::{
        Effort, FileKind, OrchestrationRunView, ProjectFilesReq, R2Result, Role, RouteEntryView,
        RouteMode, RoutePins, RouteSource, RunTarget, StepKind, TriageLevel, VerifiedLevel,
    },
    projects::ProjectService,
    runner::contract::{AbortReason, RunProfile, RunnerKind},
    runs::{QueuedStep, RunService, StepSpawn},
    sandbox::SandboxSeed,
    storage::repo::turns::TurnRecord,
};

use super::{
    core::{
        prompts::{self, PromptInput, PromptLimits},
        rules::EffortMax,
        schema::TaskCardDraft,
        triage::{self, Triage, TriageConfig},
        RunSnapshot, SpawnStep, Step, StepId, StepOutput, SynthesisMode,
    },
    report,
    runtime::invalid,
    workflow::{NodeBinding, WorkflowNode, WorkflowNodeKind, WriteScope},
    Services,
};

pub(super) fn score(config: &AliasConfig, prompt: &str, refs: usize) -> Triage {
    let triage = &config.routing.triage;
    let x10 = |n: f64| (n * 10.0).round() as u32;
    triage::score(
        prompt,
        refs,
        &TriageConfig {
            l1_max_x10: x10(triage.l1_max),
            l3_min_x10: x10(triage.l3_min),
            review_bands_x10: triage
                .llm_review_bands
                .iter()
                .map(|[l, h]| (x10(*l), x10(*h)))
                .collect(),
        },
    )
}

pub(super) fn routes(
    config: &AliasConfig,
    level: TriageLevel,
    mode: RouteMode,
    pins: &RoutePins,
    sandbox: bool,
) -> (Vec<RouteEntryView>, Vec<AppError>) {
    let tier = config.routing.tiers.get(match level {
        TriageLevel::L1 => "L1",
        TriageLevel::L2 => "L2",
        TriageLevel::L3 => "L3",
    });
    let mut entries = Vec::new();
    let mut issues = Vec::new();
    for (role, key, pin) in [
        (Role::Controller, "controller", &pins.controller),
        (Role::Claude, "claude", &pins.claude),
        (Role::Gemini, "gemini", &pins.gemini),
        (Role::Codex, "codex", &pins.codex),
    ] {
        let profile = if role == Role::Codex && sandbox {
            RunProfile::SandboxWrite
        } else {
            RunProfile::ReadOnlyChat
        };
        let resolve = |alias, effort, node, source, adjustment: Option<String>| {
            let (r, warnings) = config.resolve_with_profile(role, alias, effort, node, profile)?;
            let notes = adjustment.into_iter().chain(warnings).collect::<Vec<_>>();
            Ok(RouteEntryView {
                workflow_node_id: None,
                role,
                alias: r.alias,
                effort: r.effort,
                node: r.node,
                runner: r.runner,
                source,
                adjustment: (!notes.is_empty()).then(|| notes.join("; ")),
            })
        };
        let result = if let Some(pin) = pin {
            resolve(
                pin.alias.as_deref(),
                pin.effort,
                pin.node.as_deref(),
                RouteSource::Pin,
                None,
            )
        } else if let Some(tier) = tier
            .and_then(|t| t.get(key))
            .filter(|_| mode == RouteMode::Auto && role != Role::Controller)
        {
            let effort = serde_json::from_value(serde_json::Value::String(tier.effort.clone()));
            let selected = effort
                .map_err(|_| {
                    AppError::new(
                        ErrorCode::EffortUnsupported,
                        "Tier effort is not recognized",
                    )
                })
                .and_then(|effort| {
                    resolve(
                        Some(tier.alias.as_str()),
                        Some(effort),
                        None,
                        RouteSource::Tier,
                        None,
                    )
                });
            match selected {
                Err(err)
                    if matches!(
                        err.code,
                        ErrorCode::ModelUnverified | ErrorCode::EffortUnsupported
                    ) && config.routing.fallback.auto
                        && config.routing.fallback.policy == "same-provider-only" =>
                {
                    resolve(
                        None,
                        None,
                        None,
                        RouteSource::Default,
                        Some(format!("{} / {}: {}", tier.alias, tier.effort, err.message)),
                    )
                    .and_then(|entry| {
                        let identity = |alias: &str| {
                            config
                                .aliases
                                .get(alias)
                                .map(|a| (&a.provider, &a.executable))
                        };
                        if identity(&entry.alias) != identity(&tier.alias) {
                            Err(AppError::new(
                                ErrorCode::CrossProviderForbidden,
                                "Tier fallback cannot change provider or agent",
                            ))
                        } else {
                            Ok(entry)
                        }
                    })
                }
                result => result,
            }
        } else {
            resolve(None, None, None, RouteSource::Default, None)
        };
        match result {
            Ok(entry) => entries.push(entry),
            Err(error) => issues.push(error),
        }
    }
    (entries, issues)
}

pub(super) fn effort_max(config: &AliasConfig, route: &[RouteEntryView]) -> EffortMax {
    let selected = route.iter().find(|r| r.role == Role::Codex);
    let proof = selected
        .and_then(|r| config.aliases.get(&r.alias))
        .and_then(|alias| alias.efforts.get("max"))
        .map(|proof| proof.verified);
    if let Some(route) = selected.filter(|_| proof == Some(VerifiedLevel::Live)) {
        if config
            .resolve_with_profile(
                Role::Codex,
                Some(&route.alias),
                Some(Effort::Max),
                Some(&route.node),
                RunProfile::SandboxWrite,
            )
            .is_err()
        {
            return EffortMax::default();
        }
    }
    EffortMax {
        allowed: proof.is_some()
            && config
                .roles
                .get("codex")
                .is_some_and(|r| r.efforts.iter().any(|e| e == "max")),
        verified: proof,
    }
}

pub(super) struct StepContext<'a> {
    pub view: &'a OrchestrationRunView,
    pub turn: &'a TurnRecord,
    pub run: &'a RunSnapshot,
    pub diffs: &'a HashMap<usize, String>,
    pub pins: &'a RoutePins,
}

pub(super) async fn spawn(
    services: &Services,
    config: Arc<AliasConfig>,
    step: &SpawnStep,
    StepContext {
        view,
        turn,
        run,
        diffs,
        pins,
    }: StepContext<'_>,
) -> Result<QueuedStep, AppError> {
    let spec = &step.spec;
    let route = view
        .route
        .iter()
        .find(|r| r.role == spec.role)
        .ok_or_else(|| invalid("No route for orchestration step"))?;
    let subject = spec.subject.and_then(|id| run.step(id));
    let card = spec.card_key.as_deref().and_then(|key| run.card(key));
    let require_card = || card.ok_or_else(|| invalid("Step is missing its task card"));
    let refs = match spec.kind {
        StepKind::Proposal | StepKind::TriageReview => turn.refs.clone(),
        StepKind::Execution => require_card()?.draft.write_scope.clone(),
        _ => Vec::new(),
    };
    let limits = limits(&config, route, &refs);
    let mut seed = None;
    let prompt = match spec.kind {
        StepKind::TriageReview => prompts::build_prompt(
            PromptInput::TriageReview {
                request: &turn.user_prompt,
                triage: &run.triage,
            },
            &limits,
        )?,
        StepKind::Proposal => {
            let paths = if spec.role == Role::Gemini {
                project_paths(services, view).await?
            } else {
                String::new()
            };
            prompts::build_prompt(
                PromptInput::Proposal {
                    role: spec.role,
                    request: &turn.user_prompt,
                    project_paths: &paths,
                },
                &limits,
            )?
        }
        StepKind::R1Review => {
            let author = if spec.role == Role::Claude {
                Role::Gemini
            } else {
                Role::Claude
            };
            let prior = review_texts(run, spec.round.checked_sub(1), Some(author))?;
            prompts::build_prompt(
                PromptInput::R1Review {
                    role: spec.role,
                    other_proposal: &position(run, author, spec.round)?,
                    own_proposal: &position(run, spec.role, spec.round)?,
                    previous_round: &prior.iter().map(String::as_str).collect::<Vec<_>>(),
                },
                &limits,
            )?
        }
        StepKind::Synthesis => {
            let mode = spec.synthesis.unwrap_or(SynthesisMode::Combine);
            let dispute = match mode {
                SynthesisMode::Combine => String::new(),
                SynthesisMode::WithDispute(id)
                | SynthesisMode::Replan(id)
                | SynthesisMode::Adopt { decision: id, .. } => run
                    .decisions
                    .iter()
                    .find(|decision| decision.id == id)
                    .map(|d| report::decision_context(d, run))
                    .unwrap_or_default(),
            };
            let reviews = review_texts(run, None, None)?;
            prompts::build_prompt(
                PromptInput::Synthesis {
                    mode,
                    request: &turn.user_prompt,
                    claude_proposal: &output(proposal(run, Role::Claude))?,
                    gemini_proposal: &output(proposal(run, Role::Gemini))?,
                    reviews: &reviews.iter().map(String::as_str).collect::<Vec<_>>(),
                    dispute: &dispute,
                },
                &limits,
            )?
        }
        StepKind::R2Review => prompts::build_prompt(
            PromptInput::R2Review {
                cards: &drafts(run, &spec.batch_keys)?,
            },
            &limits,
        )?,
        StepKind::CardRevision => prompts::build_prompt(
            PromptInput::CardRevision {
                returned: &drafts(run, &spec.batch_keys)?,
                feedback: &output(subject)?,
            },
            &limits,
        )?,
        StepKind::Execution => {
            let card = require_card()?;
            let project = services
                .db
                .get_project(&view.project_id)
                .await?
                .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Project not found"))?;
            let attempt = view
                .steps
                .iter()
                .find(|entry| entry.seq as usize == step.token.id.0)
                .ok_or_else(|| invalid("Execution step was not persisted"))?
                .attempt;
            seed = Some(SandboxSeed {
                project_root: PathBuf::from(project.project.root_path),
                run_id: view.id.clone(),
                card_key: card.draft.key.clone(),
                attempt,
                write_scope: refs.clone(),
            });
            let r3 = card.last_r3_review.and_then(|id| run.step(id));
            let r2 = card
                .r2_note
                .as_deref()
                .filter(|_| card.r2_result == Some(R2Result::Returned));
            let feedback = match r2 {
                Some(note) => format!("R2: {note}\n{}", output(r3)?),
                None => output(r3)?,
            };
            prompts::build_prompt(
                PromptInput::Execution {
                    card: &card.draft,
                    feedback: &feedback,
                },
                &limits,
            )?
        }
        StepKind::R3Review => {
            let card = require_card()?;
            let execution = spec
                .subject
                .ok_or_else(|| invalid("R3 has no execution subject"))?;
            let attempt = view
                .steps
                .iter()
                .find(|entry| entry.seq as usize == execution.0)
                .ok_or_else(|| invalid("R3 subject was not persisted"))?
                .attempt;
            let diff = diffs
                .get(&execution.0)
                .ok_or_else(|| invalid("R3 subject has no harvest diff"))?;
            let outputs = view
                .task_cards
                .iter()
                .find(|c| c.card_key == card.draft.key)
                .ok_or_else(|| invalid("R3 card was not persisted"))?;
            let outputs = encode(
                &outputs
                    .outputs
                    .iter()
                    .filter(|entry| entry.attempt == attempt)
                    .collect::<Vec<_>>(),
            )?;
            prompts::build_prompt(
                PromptInput::R3Review {
                    card: &card.draft,
                    diff,
                    outputs: &outputs,
                },
                &limits,
            )?
        }
        StepKind::Summary => prompts::build_prompt(
            PromptInput::Summary {
                facts: &report::facts(view)?,
            },
            &limits,
        )?,
    };
    let parent_span_id = match spec.kind {
        StepKind::R1Review
        | StepKind::R2Review
        | StepKind::CardRevision
        | StepKind::Execution
        | StepKind::R3Review => Some(
            subject
                .and_then(Step::current_span)
                .ok_or_else(|| invalid("Step has no parent span"))?
                .span_id
                .clone(),
        ),
        _ => None,
    };
    let node = if route.runner != RunnerKind::Local {
        // A health read can move an unpinned step. Once queued, the selected
        // node is fixed and the runner must never replay a possibly sent create.
        let statuses = services.runners.get(&route.runner)?.health_check().await?;
        let node_pinned = pins.claude.as_ref().is_some_and(|pin| pin.node.is_some());
        let node = config.live_bridge_node(route, node_pinned, &statuses)?;
        if node != route.node {
            tracing::info!(from = %route.node, to = %node, alias = %route.alias, "Selected healthy same-provider Bridge node");
        }
        node
    } else {
        route.node.clone()
    };
    services
        .runs
        .queue_step(
            &services.db,
            config,
            &services.runners,
            StepSpawn {
                turn_id: turn.id.clone(),
                parent_span_id,
                target: RunTarget {
                    role: spec.role,
                    alias: Some(route.alias.clone()),
                    node: Some(node),
                    effort: Some(spec.effort_override.unwrap_or(route.effort)),
                },
                prompt,
                refs,
                profile: spec.profile(),
                seed,
            },
        )
        .await
}

fn limits(config: &AliasConfig, route: &RouteEntryView, refs: &[String]) -> PromptLimits {
    let arg_budget = config
        .aliases
        .get(&route.alias)
        .and_then(|a| config.executables.get(&a.executable))
        .and_then(|exe| exe.invoke.as_ref())
        .and_then(|invoke| invoke.prompt.max_bytes)
        .unwrap_or(prompts::AGY_ARG_MAX_BYTES)
        .min(prompts::AGY_ARG_MAX_BYTES);
    let suffix = (route.runner != RunnerKind::Local)
        .then(|| {
            config
                .runners
                .get(route.runner.as_str())
                .and_then(crate::aliases::model::Runner::prompt_suffix)
        })
        .flatten();
    let overhead = RunService::step_prompt_overhead(refs, suffix);
    PromptLimits {
        agy_max_bytes: arg_budget.saturating_sub(overhead),
        global_max_bytes: (config.limits.max_prompt_bytes as usize)
            .min(prompts::PROMPT_MAX_BYTES)
            .saturating_sub(overhead),
    }
}

async fn project_paths(
    services: &Services,
    view: &OrchestrationRunView,
) -> Result<String, AppError> {
    let page = ProjectService::default()
        .files(
            &services.db,
            ProjectFilesReq {
                project_id: view.project_id.clone(),
                query: None,
                cursor: None,
                limit: 200,
            },
        )
        .await?;
    let paths = page
        .items
        .into_iter()
        .filter(|file| file.kind == FileKind::File)
        .map(|file| file.rel_path)
        .collect::<Vec<_>>();
    Ok(paths.join("\n"))
}

fn proposal(run: &RunSnapshot, role: Role) -> Option<&Step> {
    run.steps
        .iter()
        .find(|step| step.spawn.spec.kind == StepKind::Proposal && step.spawn.spec.role == role)
}

fn position(run: &RunSnapshot, role: Role, round: u32) -> Result<String, AppError> {
    let mut text = output(proposal(run, role))?;
    let revised = run
        .steps
        .iter()
        .rev()
        .filter(|step| {
            let spec = &step.spawn.spec;
            spec.kind == StepKind::R1Review && spec.role == role && spec.round < round
        })
        .find_map(|step| {
            if let Some(StepOutput::Review(review)) = &step.output {
                review.revised_position.as_deref()
            } else {
                None
            }
        });
    if let Some(revised) = revised {
        text.push_str("\nrevisedPosition: ");
        text.push_str(revised);
    }
    Ok(text)
}

fn review_texts(
    run: &RunSnapshot,
    round: Option<u32>,
    role: Option<Role>,
) -> Result<Vec<String>, AppError> {
    run.steps
        .iter()
        .filter(|step| {
            let spec = &step.spawn.spec;
            spec.kind == StepKind::R1Review
                && step.output.is_some()
                && round.is_none_or(|r| r == spec.round)
                && role.is_none_or(|r| r == spec.role)
        })
        .map(|step| output(Some(step)))
        .collect()
}

fn drafts(run: &RunSnapshot, keys: &[String]) -> Result<Vec<TaskCardDraft>, AppError> {
    keys.iter()
        .map(|key| {
            run.card(key)
                .map(|card| card.draft.clone())
                .ok_or_else(|| invalid("Task card batch references an unknown card"))
        })
        .collect()
}

fn output(step: Option<&Step>) -> Result<String, AppError> {
    match step.and_then(|s| s.output.as_ref()) {
        Some(StepOutput::Plan(plan)) => encode(plan),
        Some(StepOutput::Review(review)) => encode(review),
        Some(StepOutput::Text(text)) => Ok(text.clone()),
        _ => Ok(String::new()),
    }
}

fn encode(value: &impl serde::Serialize) -> Result<String, AppError> {
    serde_json::to_string(value).map_err(|_| invalid("Could not encode prompt input"))
}

pub(super) async fn stop(
    runs: &RunService,
    spans: impl IntoIterator<Item = String>,
    reason: AbortReason,
) -> Result<(), AppError> {
    let mut jobs = JoinSet::new();
    for id in spans {
        let runs = runs.clone();
        jobs.spawn(async move { runs.stop_step(&id, reason).await });
    }
    let mut first_error = None;
    while let Some(result) = jobs.join_next().await {
        if let Err(err) = result
            .map_err(|_| invalid("Span cleanup task stopped"))
            .and_then(|result| result)
        {
            first_error.get_or_insert(err);
        }
    }
    first_error.map_or(Ok(()), Err)
}

pub(super) fn span_id(step: StepId, run: &RunSnapshot) -> Option<&str> {
    run.step(step)
        .and_then(Step::current_span)
        .map(|binding| binding.span_id.as_str())
}

pub(crate) struct SlotResolver<'a> {
    pub db: &'a crate::storage::Storage,
    pub config: &'a AliasConfig,
}

impl SlotResolver<'_> {
    pub async fn routes(
        &self,
        template: &super::workflow::WorkflowTemplateSpec,
        execution: crate::ipc::dto::ExecutionMode,
    ) -> Result<Vec<RouteEntryView>, AppError> {
        let mut routes = Vec::new();
        let mut tools = Vec::new();
        for node in &template.nodes {
            if node.write_permission == WriteScope::SandboxWrite
                && execution == crate::ipc::dto::ExecutionMode::PlanOnly
            {
                continue;
            }
            let (route, tool) = self.resolve(template, node).await?;
            routes.push(route);
            tools.push(tool);
        }
        for (index, route) in routes.iter_mut().enumerate() {
            if tools.iter().filter(|tool| **tool == tools[index]).count() > 1 {
                const REUSE: &str = "同工具复用（独立审查建议改选不同模型）";
                if route
                    .adjustment
                    .as_deref()
                    .is_none_or(|value| !value.contains(REUSE))
                {
                    append_adjustment(&mut route.adjustment, REUSE);
                }
            }
        }
        Ok(routes)
    }

    pub async fn resolve(
        &self,
        template: &super::workflow::WorkflowTemplateSpec,
        node: &WorkflowNode,
    ) -> Result<(RouteEntryView, String), AppError> {
        use crate::aliases::model::{effort_id, role_id};
        let profile = workflow_profile(node);
        let preferred = workflow_role(node);
        let default_binding = NodeBinding::default();
        let binding = node.binding.as_ref().unwrap_or(&default_binding);
        let model = binding.model_id.as_deref().or_else(|| {
            (node.kind == WorkflowNodeKind::Summarize && template.dispatcher.enabled)
                .then_some(template.dispatcher.summary_model.as_deref())
                .flatten()
        });
        let effort = binding.effort.or(
            if node.kind == WorkflowNodeKind::Summarize && template.dispatcher.enabled {
                template.dispatcher.effort
            } else {
                None
            },
        );
        let driver = binding.driver_id.as_deref();
        let vendor = driver
            .and_then(|id| self.config.executables.get(id))
            .and_then(|exe| exe.supports_providers.first())
            .filter(|provider| provider.as_str() != "custom");
        let mut candidates = Vec::new();
        let mut policy_failure = None;
        for role in [
            preferred,
            Role::Codex,
            Role::Gemini,
            Role::Claude,
            Role::Controller,
        ] {
            if profile == RunProfile::SandboxWrite && role != Role::Codex {
                continue;
            }
            let Some(settings) = self.config.roles.get(role_id(role)) else {
                continue;
            };
            for alias_id in &settings.aliases {
                let Some(alias) = self.config.aliases.get(alias_id) else {
                    continue;
                };
                let driver_exact = driver.is_none_or(|id| id == alias.executable);
                let same_vendor = driver_exact || vendor.is_some_and(|p| p == &alias.provider);
                if !same_vendor && !binding.allow_cross_vendor_fallback {
                    continue;
                }
                for name in &settings.efforts {
                    let Ok(level) = serde_json::from_value::<Effort>(json!(name)) else {
                        continue;
                    };
                    let Some(proof) = alias.efforts.get(effort_id(level)) else {
                        continue;
                    };
                    let cli_model = proof.cli_model.as_deref().or(alias.cli_model.as_deref());
                    let model_exact =
                        model.is_none_or(|id| cli_model == Some(id) || alias_id == id);
                    if driver.is_none() && !model_exact && !binding.allow_cross_vendor_fallback {
                        continue;
                    }
                    for node_id in &settings.nodes {
                        let Some(device) = self.config.nodes.get(node_id) else {
                            continue;
                        };
                        let local = device.runner == "local";
                        let device_id = device.bridge_node.as_deref().unwrap_or("local");
                        if binding
                            .device_id
                            .as_deref()
                            .is_some_and(|id| id != device_id && id != node_id)
                        {
                            continue;
                        }
                        let rank = (
                            !same_vendor,
                            !driver_exact,
                            !model_exact,
                            effort.map_or(name != &settings.default.effort, |e| e != level),
                            role != preferred,
                            alias_id != &settings.default.alias,
                            !local && binding.device_id.is_none(),
                            node_id != &settings.default.node,
                            alias_id != &alias.executable,
                        );
                        candidates.push((
                            rank, role, alias_id, level, node_id, alias, cli_model, device_id,
                        ));
                    }
                }
            }
        }
        candidates.sort_by_key(|c| c.0);
        let mut first_error = None;
        let mut attempted = std::collections::HashSet::new();
        let mut availability = HashMap::new();
        for (rank, role, alias_id, level, node_id, alias, model, device_id) in candidates {
            if !attempted.insert((role_id(role), alias_id, effort_id(level), node_id)) {
                continue;
            }
            let result = self
                .config
                .resolve_with_profile(role, Some(alias_id), Some(level), Some(node_id), profile)
                .and_then(|(invocation, warnings)| {
                    crate::runner::local_cli::check_delivery(
                        invocation.program_kind,
                        &invocation.prompt_delivery,
                    )?;
                    Ok((invocation, warnings))
                });
            let (invocation, warnings) = match result {
                Ok(result) => result,
                Err(error) => {
                    if error.code == ErrorCode::LocalAnthropicForbidden {
                        if driver == Some(alias.executable.as_str())
                            && binding.device_id.as_deref() == Some("local")
                        {
                            return Err(error);
                        }
                        policy_failure.get_or_insert(error.clone());
                    }
                    first_error.get_or_insert(error);
                    continue;
                }
            };
            let key = (&alias.executable, device_id);
            let available = match availability.get(&key) {
                Some(result) => result,
                None => {
                    let result = if invocation.runner == RunnerKind::Local {
                        crate::preflight::check_cli_login(self.db, &alias.executable).await
                    } else if let Some(policy) = &self.config.runtime_policy {
                        crate::preflight::check_target(
                            self.db,
                            self.config,
                            policy,
                            &crate::ipc::dto::PreflightTarget {
                                driver_id: alias.executable.clone(),
                                model_id: None,
                                device_id: Some(device_id.into()),
                            },
                        )
                        .await
                    } else {
                        Ok(())
                    };
                    availability.entry(key).or_insert(result)
                }
            };
            if let Err(error) = available {
                if error.code == ErrorCode::LocalAnthropicForbidden {
                    policy_failure.get_or_insert(error.clone());
                }
                first_error.get_or_insert(error.clone());
                continue;
            }
            let mut adjustment = (!warnings.is_empty()).then(|| warnings.join("; "));
            if rank.0 || (driver.is_none() && rank.2) {
                append_adjustment(
                    &mut adjustment,
                    &format!(
                        "已按用户确认回落到 {} / {}",
                        alias.executable,
                        model.unwrap_or("default")
                    ),
                );
            } else if rank.1 || rank.2 || role != preferred {
                append_adjustment(&mut adjustment, "同工具复用（独立审查建议改选不同模型）");
            }
            if effort.is_some_and(|requested| requested != level) {
                append_adjustment(
                    &mut adjustment,
                    &format!("已调整为 {} 推理强度", effort_id(level)),
                );
            }
            return Ok((
                RouteEntryView {
                    workflow_node_id: Some(node.id.clone()),
                    role,
                    alias: invocation.alias,
                    effort: invocation.effort,
                    node: invocation.node,
                    runner: invocation.runner,
                    source: if node.binding.is_some() {
                        RouteSource::Pin
                    } else {
                        RouteSource::Default
                    },
                    adjustment,
                },
                alias.executable.clone(),
            ));
        }
        let error = policy_failure.or(first_error).unwrap_or_else(|| {
            AppError::new(
                if profile == RunProfile::SandboxWrite {
                    ErrorCode::ExecutionModeForbidden
                } else {
                    ErrorCode::NodeUnavailable
                },
                "No eligible executor is available",
            )
        });
        Err(AppError::new(
            error.code,
            format!("{}: {}", node.label, error.message),
        ))
    }
}

pub(super) fn workflow_profile(node: &WorkflowNode) -> RunProfile {
    match node.write_permission {
        WriteScope::ReadOnly => RunProfile::ReadOnlyChat,
        WriteScope::SandboxWrite => RunProfile::SandboxWrite,
    }
}

pub(super) fn workflow_role(node: &WorkflowNode) -> Role {
    match node.role_slot.as_deref() {
        Some("controller" | "dispatcher" | "triage" | "summarize") => Role::Controller,
        Some("claude" | "lead" | "synthesis") => Role::Claude,
        Some("gemini" | "collaborator" | "review" | "reviewer") => Role::Gemini,
        Some("codex" | "execute" | "executor") => Role::Codex,
        _ => match node.kind {
            WorkflowNodeKind::Triage | WorkflowNodeKind::Summarize => Role::Controller,
            WorkflowNodeKind::Proposal | WorkflowNodeKind::Synthesis => Role::Claude,
            WorkflowNodeKind::Review => Role::Gemini,
            WorkflowNodeKind::Execute => Role::Codex,
        },
    }
}

fn append_adjustment(adjustment: &mut Option<String>, note: &str) {
    if let Some(value) = adjustment {
        value.push_str("; ");
        value.push_str(note);
    } else {
        *adjustment = Some(note.into());
    }
}
