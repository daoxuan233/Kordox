#![cfg(feature = "mod-memory")]

use arr_kernel::{kernel::KernelBuilder, paths::AppPaths, storage::Storage};
use arr_kernel_api::{
    memory::{DecisionFacts, MemoryRules, CAP_MEMORY_RULES},
    ActorKind, API_REQ,
};
use std::sync::Arc;

#[test]
fn production_assembly_accepts_memory_and_exposes_its_rules(
) -> Result<(), Box<dyn std::error::Error>> {
    let root = tempfile::tempdir()?;
    let dir = root.path();
    let paths = AppPaths {
        data_dir: dir.into(),
        db_path: dir.join("test.db"),
        log_dir: dir.join("log"),
        config_dir: dir.join("config"),
        aliases_path: dir.join("aliases"),
        temp_dir: dir.join("tmp"),
        sandbox_work_dir: dir.join("sandbox"),
    };
    let builder = KernelBuilder::new(Storage::init(&paths)?);
    #[cfg(feature = "mod-drivers")]
    let builder = builder.with_module(Arc::new(arr_drivers::DriversModule));
    #[cfg(feature = "mod-isolation")]
    let builder = builder.with_module(Arc::new(arr_mod_isolation::IsolationModule));
    #[cfg(feature = "mod-gates")]
    let builder = builder.with_module(Arc::new(arr_mod_gates::GatesModule(
        arr_kernel::sandbox::harvest_gate::with_scan_input,
    )));
    #[cfg(feature = "mod-context")]
    let builder = builder.with_module(Arc::new(arr_mod_context::ContextModule::new(
        &paths.data_dir,
    )));
    #[cfg(feature = "mod-smdp")]
    let builder = builder.with_module(Arc::new(arr_mod_smdp::SmdpModule));
    #[cfg(feature = "mod-contracts")]
    let builder = builder.with_module(Arc::new(arr_mod_contracts::ContractsModule));
    let kernel = builder
        .with_module(Arc::new(arr_mod_memory::MemoryModule))
        .build()?;
    assert!(kernel.disabled_modules().is_empty());
    let manifest = kernel
        .active_modules()
        .find(|m| m.id == "memory")
        .ok_or("missing memory module")?;
    assert_eq!(manifest.api, API_REQ);
    assert_eq!(manifest.provides, [CAP_MEMORY_RULES]);
    let service = kernel
        .capabilities()
        .get(CAP_MEMORY_RULES)
        .ok_or("missing memory.rules")?;
    let rules = service
        .downcast_ref::<Arc<dyn MemoryRules>>()
        .ok_or("incorrect capability type")?;
    let facts = DecisionFacts {
        project_id: "p".into(),
        run_id: "r".into(),
        decision_id: "d".into(),
        kind: "merge_conflict".into(),
        actor: ActorKind::User,
        task_card_id: None,
        choice: "stop".into(),
        note: Some("Review retry logic".into()),
    };
    assert!(rules.should_capture(&facts));
    assert!(!rules.should_capture(&DecisionFacts {
        actor: ActorKind::System,
        ..facts
    }));
    Ok(())
}

#[test]
fn memory_is_in_the_feature_inventory_and_composition_root() {
    let modules = arrangement_studio::enabled_modules();
    assert_eq!(modules.iter().filter(|s| s.as_str() == "memory").count(), 1);
    let host = include_str!("../src/lib.rs");
    let registration = host
        .split_once("let mut kernel = builder.build()")
        .expect("kernel assembly")
        .0;
    assert!(registration.contains("with_module(std::sync::Arc::new(arr_mod_memory::MemoryModule))"));
    let binding = host.find("kernel.bind_memory()").expect("memory binding");
    assert!(binding < host.find("OrchestratorEngine::new(").expect("orchestrator"));
}
