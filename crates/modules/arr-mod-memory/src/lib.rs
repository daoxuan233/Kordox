// SPDX-License-Identifier: Apache-2.0
#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

mod compile;
mod validate;

use std::sync::Arc;

use arr_kernel_api::{
    memory::{
        CandidateDraft, CompiledBlock, DecisionFacts, InvalidReason, MemoryRules, SoftRule,
        CAP_MEMORY_RULES,
    },
    ActorKind, AppError, KernelModule, ModuleManifest, Registrar,
};

pub struct MemoryModule;

impl KernelModule for MemoryModule {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "memory",
            version: env!("CARGO_PKG_VERSION"),
            api: arr_kernel_api::API_REQ,
            provides: &[CAP_MEMORY_RULES],
            requires: &[],
        }
    }

    fn register(&self, registrar: &mut dyn Registrar) -> Result<(), AppError> {
        let rules: Arc<dyn MemoryRules> = Arc::new(Self);
        registrar.provide_typed(CAP_MEMORY_RULES, Arc::new(rules))
    }
}

impl MemoryRules for MemoryModule {
    fn should_capture(&self, facts: &DecisionFacts) -> bool {
        facts.actor == ActorKind::User
            && facts
                .note
                .as_deref()
                .is_some_and(|s| s.trim().chars().count() >= 4)
            && matches!(
                facts.choice.as_str(),
                "stop"
                    | "replan"
                    | "revise_once"
                    | "retry_step"
                    | "eject_card"
                    | "requeue_with_notice"
            )
            && matches!(
                facts.kind.as_str(),
                "verify_failed"
                    | "harvest_findings"
                    | "d4_plan_dispute"
                    | "d4_taskcard_dispute"
                    | "r3_fuse"
                    | "step_failure"
                    | "merge_conflict"
                    | "contract_drift"
            )
    }

    fn validate_static(&self, draft: &CandidateDraft) -> Result<(), InvalidReason> {
        validate::check(draft)
    }

    fn compile(&self, rules: &[SoftRule]) -> CompiledBlock {
        compile::block(rules)
    }
}

#[cfg(test)]
mod tests;
