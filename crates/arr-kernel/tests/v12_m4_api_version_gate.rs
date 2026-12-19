//! V4-14: check the entire manifest set before registration and never reproject M4 events.

use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

use arr_kernel::{
    companion::outbox::project_event,
    kernel::{Kernel, KernelBuilder},
    paths::AppPaths,
    storage::Storage,
};
use arr_kernel_api::{
    context::CONTEXT,
    contracts::CAP_CONTRACTS_INDEX,
    exec::{CAP_DRIVERS, CAP_PROCESS},
    isolation::CAP_ISOLATION,
    memory::{CAP_MEMORY_HARD_CHECK, CAP_MEMORY_RULES},
    verify::CAP_VERIFIER,
    AppError, CapabilityId, ErrorCode, KernelEvent, KernelModule, ModuleManifest, Registrar,
    API_VERSION,
};
use serde_json::json;

type TestResult = Result<(), Box<dyn std::error::Error>>;

struct Fixture {
    manifest: ModuleManifest,
    registrations: Arc<AtomicUsize>,
}

impl KernelModule for Fixture {
    fn manifest(&self) -> ModuleManifest {
        self.manifest
    }

    fn register(&self, registrar: &mut dyn Registrar) -> Result<(), AppError> {
        self.registrations.fetch_add(1, Ordering::Relaxed);
        for capability in self.manifest.provides {
            registrar.provide_typed(capability, Arc::new(()))?;
        }
        Ok(())
    }
}

fn build(
    dir: &tempfile::TempDir,
    manifests: &[ModuleManifest],
    registrations: &Arc<AtomicUsize>,
) -> Result<Kernel, AppError> {
    let root = dir.path();
    let store = Storage::init(&AppPaths {
        data_dir: root.to_owned(),
        db_path: root.join("test.sqlite"),
        log_dir: root.join("logs"),
        config_dir: root.join("config"),
        aliases_path: root.join("aliases.toml"),
        temp_dir: root.join("temp"),
        sandbox_work_dir: root.join("work"),
    })?;
    let mut builder = KernelBuilder::new(store);
    for &manifest in manifests {
        builder = builder.with_module(Arc::new(Fixture {
            manifest,
            registrations: registrations.clone(),
        }));
    }
    builder.build()
}

// L2 cannot depend on the L3 implementations. Check the exact manifest expression
// against its production source, then compile that same expression for the fixture.
macro_rules! production_manifest {
    ($path:literal, $id:literal, $provides:expr, $requires:expr) => {
        production_manifest!(@checked $path, ModuleManifest {
            id: $id,
            version: env!("CARGO_PKG_VERSION"),
            api: arr_kernel_api::API_REQ,
            provides: $provides,
            requires: $requires,
        })
    };
    (@checked $path:literal, $manifest:expr) => {{
        let compact = |s: &str| s.split_whitespace().collect::<String>();
        let source = include_str!(concat!("../../", $path));
        assert!(
            compact(source).contains(&compact(stringify!($manifest))),
            "production manifest changed: {}", $path
        );
        $manifest
    }};
}

fn fixture(id: &'static str, provides: &'static [CapabilityId]) -> ModuleManifest {
    ModuleManifest {
        id,
        version: env!("CARGO_PKG_VERSION"),
        api: arr_kernel_api::API_REQ,
        provides,
        requires: &[],
    }
}

#[test]
fn production_manifests_and_m4_providers_assemble() -> TestResult {
    assert_eq!(API_VERSION, "0.3.0");
    assert_eq!(arr_kernel_api::API_REQ, "^0.3");
    let manifests = [
        production_manifest!(
            "arr-drivers/src/module.rs",
            "drivers",
            &[CAP_PROCESS, CAP_DRIVERS],
            &[]
        ),
        production_manifest!(
            "modules/arr-mod-isolation/src/lib.rs",
            "isolation",
            &[CAP_ISOLATION],
            &[arr_kernel_api::exec::CAP_PROCESS]
        ),
        production_manifest!(
            "modules/arr-mod-gates/src/lib.rs",
            "gates",
            &[CAP_VERIFIER],
            &[]
        ),
        production_manifest!(
            "modules/arr-mod-context/src/lib.rs",
            "context",
            &[CONTEXT],
            &[]
        ),
        production_manifest!("modules/arr-mod-smdp/src/lib.rs", "smdp", &[], &[]),
        fixture("contracts", &[CAP_CONTRACTS_INDEX]),
        fixture("memory", &[CAP_MEMORY_RULES]),
        ModuleManifest {
            requires: &[CAP_PROCESS],
            ..fixture("host-hard-check", &[CAP_MEMORY_HARD_CHECK])
        },
    ];
    let dir = tempfile::tempdir()?;
    let registrations = Arc::new(AtomicUsize::new(0));
    let kernel = build(&dir, &manifests, &registrations)?;
    assert!(kernel.disabled_modules().is_empty());
    assert!(kernel.active_modules().eq(&manifests));
    assert_eq!(registrations.load(Ordering::Relaxed), manifests.len());
    for cap in [CAP_CONTRACTS_INDEX, CAP_MEMORY_RULES, CAP_MEMORY_HARD_CHECK] {
        assert!(kernel.capabilities().get(cap).is_some(), "{cap}");
    }
    Ok(())
}

fn assert_rejected(api: &'static str, requires: &'static [CapabilityId]) -> TestResult {
    let dir = tempfile::tempdir()?;
    let registrations = Arc::new(AtomicUsize::new(0));
    let rejected = ModuleManifest {
        api,
        requires,
        ..fixture("incompatible", &[])
    };
    let manifests = [fixture("valid-first", &[]), rejected];
    let Err(error) = build(&dir, &manifests, &registrations) else {
        panic!("built a kernel with incompatible API {api}");
    };
    assert_eq!(registrations.load(Ordering::Relaxed), 0);
    assert_eq!(error.code, ErrorCode::InvalidArgument);
    for detail in [rejected.id, api, API_VERSION] {
        assert!(error.message.contains(detail), "{}", error.message);
    }
    Ok(())
}

#[test]
fn old_api_rejects_entire_set() -> TestResult {
    assert_rejected("^0.2", &[])
}

#[test]
fn malformed_api_rejects_entire_set() -> TestResult {
    assert_rejected("latest", &[])
}

#[test]
fn old_api_is_rejected_before_missing_capability_can_disable_module() -> TestResult {
    assert_rejected("^0.2", &["missing"])
}

#[test]
fn m4_events_round_trip_without_post_commit_projection() -> TestResult {
    let events = [
        json!({"type":"merge_entry_queued", "run_id":"r", "queue_id":"q", "entry_id":"e"}),
        json!({"type":"merge_entry_verified", "run_id":"r", "queue_id":"q", "entry_id":"e", "passed":true}),
        json!({"type":"merge_conflict_located", "run_id":"r", "queue_id":"q", "bisection_id":"b", "culprit_entry_id":"e"}),
        json!({"type":"merge_batch_ready", "anchor_run_id":"r", "queue_id":"q", "batch_id":"b", "entries":2}),
        json!({"type":"evidence_sealed", "anchor_run_id":"r", "bundle_id":"u", "batch_id":"b", "sha256":"a".repeat(64)}),
        json!({"type":"contract_delta_recorded", "run_id":"r", "task_card_id":"c", "attempt":1, "deltas":3, "notices":2}),
        json!({"type":"race_scored", "run_id":"r", "outcome":"winner", "winner_entry_id":"e"}),
        json!({"type":"race_report_ready", "run_id":"r"}),
        json!({"type":"memory_candidates_proposed", "run_id":"r", "capture_id":"c", "candidates":2}),
    ];
    for wire in events {
        let event: KernelEvent = serde_json::from_value(wire.clone())?;
        assert_eq!(serde_json::to_value(&event)?, wire);
        assert!(project_event(&event).is_none(), "{event:?}");
    }
    Ok(())
}
