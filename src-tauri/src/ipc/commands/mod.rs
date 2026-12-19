use arr_kernel::approval::guard::desktop_owner;

pub mod aliases;
pub mod app;
pub mod artifacts;
pub mod audit;
pub mod board;
pub mod cli;
pub mod companion;
pub mod devices;
pub mod eval;
pub mod evidence;
pub mod exe_caps;
pub mod export;
pub mod hard_check;
pub mod harness;
pub mod legacy_refs;
pub mod memory;
pub mod memory_rules;
pub mod merge_queue;
pub mod nodes;
pub mod orchestration;
pub mod policy_cli;
pub mod projects;
pub mod race;
pub mod race_report;
pub mod remote_jobs;
pub mod routing;
pub mod runs;
pub mod sandbox;
pub mod seat_network;
pub mod sessions;
pub mod settings;
pub mod slot_seats;
pub mod spans;
pub mod workflow;

#[doc(hidden)]
pub use settings::{apply_feature_setting, apply_settings_patch};
