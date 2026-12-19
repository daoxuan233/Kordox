#![cfg(all(
    feature = "mod-drivers",
    feature = "mod-isolation",
    feature = "mod-gates",
    feature = "mod-context",
    feature = "mod-smdp",
    feature = "mod-contracts"
))]

use std::sync::Arc;

use arr_kernel::{
    kernel::KernelBuilder, paths::AppPaths, sandbox::harvest_gate::with_scan_input,
    storage::Storage,
};
use arr_kernel_api::contracts::{
    ContractIndexer, ContractInput, ContractLanguage, Coverage, FileStatus, SymbolChange,
    CAP_CONTRACTS_INDEX,
};

#[test]
fn production_modules_assemble_with_a_callable_contracts_index(
) -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let paths = AppPaths {
        data_dir: root.to_owned(),
        db_path: root.join("test.sqlite"),
        log_dir: root.join("logs"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.toml"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("work"),
    };
    let storage = Storage::init(&paths)?;
    let kernel = KernelBuilder::new(storage)
        .with_module(Arc::new(arr_drivers::DriversModule))
        .with_module(Arc::new(arr_mod_isolation::IsolationModule))
        .with_module(Arc::new(arr_mod_gates::GatesModule(with_scan_input)))
        .with_module(Arc::new(arr_mod_context::ContextModule::new(
            &paths.data_dir,
        )))
        .with_module(Arc::new(arr_mod_smdp::SmdpModule))
        .with_module(Arc::new(arr_mod_contracts::ContractsModule))
        .build()?;
    assert!(kernel.disabled_modules().is_empty());
    assert!(kernel.active_modules().map(|manifest| manifest.id).eq([
        "drivers",
        "isolation",
        "gates",
        "context",
        "smdp",
        "contracts",
    ]));
    let service = kernel
        .capabilities()
        .get(CAP_CONTRACTS_INDEX)
        .ok_or("missing contracts.index")?;
    let indexer = service
        .downcast::<Arc<dyn ContractIndexer>>()
        .map_err(|_| "incorrect contracts.index service type")?;

    let result = indexer.index(&[ContractInput {
        lang: ContractLanguage::Rust,
        path: "lib.rs".into(),
        status: FileStatus::Added,
        before: None,
        after: Some(b"pub fn ping() {}".to_vec()),
    }]);
    assert_eq!(result.coverage, Coverage::Full);
    assert!(result.partial_reasons.is_empty());
    assert_eq!(result.deltas.len(), 1);
    assert_eq!(result.deltas[0].symbol, "rust:lib.rs#ping");
    assert!(matches!(
        result.deltas[0].change,
        SymbolChange::Added { .. }
    ));
    Ok(())
}
