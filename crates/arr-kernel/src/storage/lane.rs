//! Compatibility with the four closed role codes in legacy tables and pins.
use crate::ipc::dto::{BoardLaneRole, Role, RolePin, RoutePins};
use arr_types::WorkflowSlot as Slot;

pub const LANES: [Slot; 4] = [
    Slot::Controller,
    Slot::Planner,
    Slot::Reviewer,
    Slot::Executor,
];

pub const fn lane_code(slot: Slot) -> &'static str {
    match slot {
        Slot::Controller => "controller",
        Slot::Planner | Slot::Synthesizer => "claude",
        Slot::Reviewer => "gemini",
        Slot::Executor | Slot::Verifier => "codex",
    }
}

pub const fn role(slot: Slot) -> Role {
    match slot {
        Slot::Controller => Role::Controller,
        Slot::Planner | Slot::Synthesizer => Role::Claude,
        Slot::Reviewer => Role::Gemini,
        Slot::Executor | Slot::Verifier => Role::Codex,
    }
}

pub const fn slot(role: Role) -> Slot {
    match role {
        Role::Controller => Slot::Controller,
        Role::Claude => Slot::Planner,
        Role::Gemini => Slot::Reviewer,
        Role::Codex => Slot::Executor,
    }
}

pub const fn role_id(role: Role) -> &'static str {
    lane_code(slot(role))
}

pub fn pin(pins: &RoutePins, slot: Slot) -> &Option<RolePin> {
    match role(slot) {
        Role::Controller => &pins.controller,
        Role::Claude => &pins.claude,
        Role::Gemini => &pins.gemini,
        Role::Codex => &pins.codex,
    }
}

pub fn board(slot: Slot) -> BoardLaneRole {
    match role(slot) {
        Role::Controller => BoardLaneRole::Controller,
        Role::Claude => BoardLaneRole::Claude,
        Role::Gemini => BoardLaneRole::Gemini,
        Role::Codex => BoardLaneRole::Codex,
    }
}

// The original two independent author positions in persisted core snapshots.
pub const fn planner(index: usize) -> Role {
    role(if index == 0 {
        Slot::Planner
    } else {
        Slot::Reviewer
    })
}

pub fn author_index(value: Role) -> Option<usize> {
    [planner(0), planner(1)]
        .iter()
        .position(|seat| *seat == value)
}
