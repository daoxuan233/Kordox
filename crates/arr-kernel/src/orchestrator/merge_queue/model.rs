use arr_kernel_api::{AppError, KernelEvent};
use serde::{Deserialize, Serialize};

use super::invalid;

pub(crate) type QueueId = String;
pub(crate) type EntryId = String;
pub(crate) type BatchId = String;
pub(crate) const WINDOW_LIMIT: usize = 16;

#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum EntryState {
    Queued,
    Blocked,
    Integrating,
    Verifying,
    Passed,
    Batched,
    Applied,
    FailedVerify,
    Bisecting,
    Conflicted,
    Ejected,
    Mediating,
    Stale,
    Superseded,
    Cancelled,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[allow(dead_code)] // Explicit producers: B11, B13 and B21.
pub(crate) enum EntrySource {
    Card,
    RaceWinner,
    Mediation,
    Requeue,
}

#[derive(Debug, Clone)]
pub(crate) struct QueueTarget {
    pub project_id: String,
    pub worktree_id: Option<String>,
    pub path: String,
}

#[derive(Debug, Clone)]
pub(crate) struct EnqueueRequest {
    pub queue_target: QueueTarget,
    pub run_id: String,
    pub task_card_id: String,
    pub attempt: u32,
    pub card_worktree_id: String,
    pub base_sha: String,
    pub harvest_sha: String,
    pub source: EntrySource,
    pub supersedes_entry_id: Option<EntryId>,
}

#[derive(Debug)]
pub(crate) enum EnqueueOutcome {
    Inserted(KernelEvent),
    AlreadyQueued,
    Deferred,
}

#[derive(Debug)]
#[allow(dead_code)] // B11 supplies the persisted gate states.
pub(crate) enum GateBasis {
    ContractBusAbsent,
    Clean,
    Bypassed,
    AcceptedDrift,
}
#[derive(Debug)]
#[allow(dead_code)]
pub(crate) enum GateReason {
    Missing,
    Drift,
    Stopped,
    Superseded,
}
#[derive(Debug)]
#[allow(dead_code)]
pub(crate) enum EnqueueGate {
    Open(GateBasis),
    Closed(GateReason),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Entry {
    pub id: EntryId,
    pub seq: i64,
    pub run_id: String,
    pub card: String,
    pub key: String,
    pub deps: Vec<String>,
    pub attempt: u32,
    pub base: String,
    pub harvest: String,
    pub pos: Option<usize>,
    pub commit: Option<String>,
    pub state: EntryState,
    pub epoch: i64,
    pub supersedes: Option<EntryId>,
    pub updated: i64,
    pub out_of_scope: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Window {
    pub anchor_green: Option<String>,
    pub verified_prefix_len: usize,
    pub entries: Vec<EntryId>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Queue {
    pub id: QueueId,
    pub project: String,
    pub path: String,
    pub base: String,
    pub head: Option<String>,
    pub verified: Option<String>,
    pub epoch: i64,
    pub entries: Vec<Entry>,
    pub window: Window,
    pub ready: Option<String>,
}

impl Queue {
    pub fn rebuild(&mut self) -> Result<(), AppError> {
        use EntryState::*;
        let mut chain: Vec<_> = self.entries.iter().filter(|e| e.pos.is_some()).collect();
        chain.sort_by_key(|e| e.pos);
        let mut tip = self.window.anchor_green.as_ref();
        let mut verified = tip;
        let mut p = 0;
        for (i, entry) in chain.iter().enumerate() {
            if entry.pos != Some(i + 1) || i >= WINDOW_LIMIT {
                return Err(invalid("Invalid queue position"));
            }
            if entry.state == Integrating {
                if i + 1 != chain.len() {
                    return Err(invalid("Non-terminal integration"));
                }
            } else {
                tip = Some(
                    entry
                        .commit
                        .as_ref()
                        .ok_or_else(|| invalid("Missing integration commit"))?,
                );
            }
            if matches!(entry.state, Passed | Batched) {
                if p != i {
                    return Err(invalid("Non-contiguous verified prefix"));
                }
                verified = tip;
                p += 1;
            }
        }
        if verified != self.verified.as_ref()
            || (self.head.as_ref() != tip && !(self.head.is_none() && chain.is_empty()))
        {
            return Err(invalid("Inconsistent merge queue anchors"));
        }
        self.window.verified_prefix_len = p;
        self.window.entries = chain.iter().map(|e| e.id.clone()).collect();
        Ok(())
    }

    pub fn chain(&self) -> Vec<&Entry> {
        let mut entries: Vec<_> = self.entries.iter().filter(|e| e.pos.is_some()).collect();
        entries.sort_by_key(|e| e.pos);
        entries
    }

    pub fn anchor(&self) -> Result<&str, AppError> {
        self.window
            .anchor_green
            .as_deref()
            .ok_or_else(|| invalid("Missing green anchor"))
    }

    pub fn tip(&self) -> Result<&str, AppError> {
        self.head
            .as_deref()
            .ok_or_else(|| invalid("Missing integration head"))
    }
}
