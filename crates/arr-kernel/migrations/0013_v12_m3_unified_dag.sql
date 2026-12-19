-- 0013: V1.2 M3 unified DAG storage. Additive except the decisions rebuild in section 7.
-- New text limits count bytes. Existing data and checks are unchanged.

-- 1. Ordered event reads and append-only guard. Run deletion still cascades.
CREATE INDEX idx_run_events_kind ON run_events(run_id, kind, seq);
CREATE TRIGGER trg_run_events_append_only BEFORE UPDATE ON run_events
BEGIN SELECT RAISE(ABORT, 'run_events is append-only'); END;
-- The parent row is already gone when its foreign-key cascade runs.
CREATE TRIGGER trg_run_events_no_delete BEFORE DELETE ON run_events
WHEN EXISTS (SELECT 1 FROM orchestration_runs WHERE id = OLD.run_id)
BEGIN SELECT RAISE(ABORT, 'run_events is append-only'); END;
-- REPLACE can skip delete triggers when recursive_triggers is off.
CREATE TRIGGER trg_run_events_no_replace BEFORE INSERT ON run_events
WHEN EXISTS (SELECT 1 FROM run_events WHERE run_id = NEW.run_id AND seq = NEW.seq)
  OR EXISTS (SELECT 1 FROM run_events WHERE run_id = NEW.run_id AND idempotency_key = NEW.idempotency_key)
BEGIN SELECT RAISE(ABORT, 'run_events is append-only'); END;

-- 2. Immutable, content-addressed payloads.
CREATE TABLE run_event_blobs (
    run_id     TEXT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
    sha256     TEXT NOT NULL CHECK (length(CAST(sha256 AS BLOB)) = 64),
    bytes      INTEGER NOT NULL CHECK (bytes BETWEEN 0 AND 8388608),
    body       BLOB NOT NULL CHECK (length(CAST(body AS BLOB)) = bytes),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, sha256)
) WITHOUT ROWID;
CREATE TRIGGER trg_run_event_blobs_immutable BEFORE UPDATE ON run_event_blobs
BEGIN SELECT RAISE(ABORT, 'run_event_blobs is immutable'); END;
CREATE TRIGGER trg_run_event_blobs_no_delete BEFORE DELETE ON run_event_blobs
WHEN EXISTS (SELECT 1 FROM orchestration_runs WHERE id = OLD.run_id)
BEGIN SELECT RAISE(ABORT, 'run_event_blobs is immutable'); END;
CREATE TRIGGER trg_run_event_blobs_no_replace BEFORE INSERT ON run_event_blobs
WHEN EXISTS (SELECT 1 FROM run_event_blobs WHERE run_id = NEW.run_id AND sha256 = NEW.sha256)
BEGIN SELECT RAISE(ABORT, 'run_event_blobs is immutable'); END;

-- 3. Event authority, plan driver, and budget v2 carrier. budget_json stays frozen.
ALTER TABLE orchestration_runs ADD COLUMN events_schema INTEGER NOT NULL DEFAULT 0
    CHECK (events_schema >= 0);
ALTER TABLE orchestration_runs ADD COLUMN event_authority TEXT NOT NULL DEFAULT 'none'
    CHECK (event_authority IN ('none', 'shadow', 'primary'));
ALTER TABLE orchestration_runs ADD COLUMN engine TEXT
    CHECK (engine IS NULL OR (engine IN ('graph', 'standard') AND event_authority = 'primary'));
ALTER TABLE orchestration_runs ADD COLUMN budget_v2_json TEXT
    CHECK (budget_v2_json IS NULL OR (json_valid(budget_v2_json)
        AND json_extract(budget_v2_json, '$.v') IS 2
        AND COALESCE(json_type(budget_v2_json, '$.maxTokens') IN ('integer', 'real'), 0)
        AND json_extract(budget_v2_json, '$.maxTokens') >= 0
        AND COALESCE(json_type(budget_v2_json, '$.maxCostMicros') IN ('integer', 'real'), 0)
        AND json_extract(budget_v2_json, '$.maxCostMicros') >= 0
        AND length(CAST(budget_v2_json AS BLOB)) <= 4096));

-- 4. CLI session binding, resume source, failure evidence, quota scope, and sandbox ticket.
ALTER TABLE execution_spans ADD COLUMN cli_session_ref TEXT
    CHECK (cli_session_ref IS NULL OR length(CAST(cli_session_ref AS BLOB)) <= 256);
ALTER TABLE execution_spans ADD COLUMN cli_session_binding_json TEXT
    CHECK (cli_session_binding_json IS NULL OR (json_valid(cli_session_binding_json)
        AND length(CAST(cli_session_binding_json AS BLOB)) <= 1024));
ALTER TABLE execution_spans ADD COLUMN resumed_from_span_id TEXT
    REFERENCES execution_spans(id) ON DELETE SET NULL;
ALTER TABLE execution_spans ADD COLUMN failure_class TEXT CHECK (failure_class IS NULL OR failure_class IN
    ('rate_limited','quota_exhausted','auth_expired','provider_unavailable','context_overflow',
     'sandbox_denied','timeout','cancelled','tool_error','unknown'));
ALTER TABLE execution_spans ADD COLUMN failure_evidence_json TEXT
    CHECK (failure_evidence_json IS NULL OR (json_valid(failure_evidence_json)
        AND length(CAST(failure_evidence_json AS BLOB)) <= 2048));
ALTER TABLE execution_spans ADD COLUMN quota_scope TEXT
    CHECK (quota_scope IS NULL OR length(CAST(quota_scope AS BLOB)) BETWEEN 1 AND 128);
ALTER TABLE execution_spans ADD COLUMN sandbox_json TEXT
    CHECK (sandbox_json IS NULL OR (json_valid(sandbox_json)
        AND length(CAST(sandbox_json AS BLOB)) <= 2048));
CREATE TRIGGER trg_spans_session_write_once BEFORE UPDATE OF cli_session_ref, cli_session_binding_json
    ON execution_spans
    WHEN OLD.cli_session_ref IS NOT NULL
     AND (NEW.cli_session_ref IS NOT OLD.cli_session_ref
          OR NEW.cli_session_binding_json IS NOT OLD.cli_session_binding_json)
BEGIN SELECT RAISE(ABORT, 'cli session binding is write-once'); END;

-- 5. Account-level cooldown ledger.
CREATE TABLE quota_cooldowns (
    scope_key      TEXT NOT NULL CHECK (length(CAST(scope_key AS BLOB)) BETWEEN 1 AND 128),
    provider       TEXT NOT NULL CHECK (length(CAST(provider AS BLOB)) BETWEEN 1 AND 64),
    class          TEXT NOT NULL CHECK (class IN ('rate_limited', 'quota_exhausted')),
    until_ms       INTEGER, -- NULL = unknown reset; cleared only by confirmed recovery.
    strikes        INTEGER NOT NULL DEFAULT 1 CHECK (strikes >= 1),
    observed_at    INTEGER NOT NULL,
    source_span_id TEXT REFERENCES execution_spans(id) ON DELETE SET NULL,
    PRIMARY KEY (scope_key)
) WITHOUT ROWID;
CREATE INDEX idx_quota_cooldowns_provider ON quota_cooldowns(provider);

-- 6. Trace metadata and digest; trace bodies live on disk.
CREATE TABLE rollout_traces (
    id                TEXT NOT NULL PRIMARY KEY CHECK (length(CAST(id AS BLOB)) BETWEEN 1 AND 64),
    run_id            TEXT REFERENCES orchestration_runs(id) ON DELETE SET NULL,
    format_version    INTEGER NOT NULL CHECK (format_version >= 1),
    redaction_version INTEGER NOT NULL CHECK (redaction_version >= 1),
    sha256            TEXT NOT NULL CHECK (length(CAST(sha256 AS BLOB)) = 64),
    bytes             INTEGER NOT NULL CHECK (bytes >= 0),
    created_at        INTEGER NOT NULL
);
CREATE INDEX idx_rollout_traces_run ON rollout_traces(run_id);

-- 7. Rebuild decisions using the v0012 sqlite_master shape, including its queued CHECK.
-- review_rounds references decisions. As in 0012 the runner disables FK enforcement
-- before the transaction and checks all references before committing the rebuild.
CREATE TABLE decisions_v13 (
    id              TEXT PRIMARY KEY,
    run_id          TEXT NOT NULL REFERENCES orchestration_runs(id),
    kind            TEXT NOT NULL CHECK (kind IN ('d4_plan_dispute', 'd4_taskcard_dispute', 'r3_fuse',
                        'step_failure', 'plan_invalid', 'app_restarted',
                        'verify_failed', 'verify_untrusted', 'harvest_findings', 'seat_confirm',
                        'budget_exceeded',
                        'capacity_exhausted', 'recovery_diverged', 'sandbox_unavailable')), -- [M3]
    state           TEXT NOT NULL CHECK (state IN ('pending', 'resolved', 'superseded')),
    task_card_id    TEXT REFERENCES task_cards(id),
    step_id         TEXT REFERENCES orchestration_steps(id),
    anchor_span_id  TEXT REFERENCES execution_spans(id),
    title           TEXT NOT NULL,
    context_json    TEXT NOT NULL CHECK (json_valid(context_json)),
    options_json    TEXT NOT NULL CHECK (json_valid(options_json)),
    choice          TEXT CHECK (choice IS NULL OR choice IN ('synthesize_with_dispute', 'adopt_claude',
                        'adopt_gemini', 'force_dispatch', 'revise_once', 'authorize_extra_round',
                        'accept_current', 'replan', 'retry_step', 'resume', 'stop',
                        'authorize_extra_heal', 'accept_unverified', 'skip_verify', 'trust_and_run',
                        'accept_findings', 'switch_seat', 'confirm_seat',
                        'raise_budget',
                        'wait_and_resume', 'run_weak_isolation', 'unlimited_this_run')), -- [M3]
    choice_json     TEXT CHECK (choice_json IS NULL OR json_valid(choice_json)),
    note            TEXT CHECK (note IS NULL OR length(note) <= 2000),
    actor           TEXT CHECK (actor IS NULL OR actor IN ('user', 'system')),
    created_at      INTEGER NOT NULL,
    resolved_at     INTEGER,
    rev             INTEGER NOT NULL DEFAULT 0,
    actor_device_id TEXT,
    actor_channel   TEXT NOT NULL DEFAULT 'desktop'
        CHECK (actor_channel IN ('desktop', 'companion_direct', 'companion_relay', 'system')),
    request_id      TEXT CHECK (request_id IS NULL OR length(request_id) BETWEEN 1 AND 128),
    actor_sig       TEXT,
    queued INTEGER NOT NULL DEFAULT 0
    CHECK (queued IN (0, 1) AND (queued = 0 OR state = 'superseded')),
    CHECK ((state = 'resolved') = (choice IS NOT NULL AND resolved_at IS NOT NULL)),
    CHECK (kind <> 'r3_fuse' OR task_card_id IS NOT NULL),
    CHECK (kind NOT IN ('verify_failed', 'harvest_findings') OR task_card_id IS NOT NULL),
    CHECK (kind <> 'budget_exceeded' OR task_card_id IS NULL),
    CHECK (kind <> 'recovery_diverged' OR (task_card_id IS NULL AND step_id IS NULL)) -- [M3]
);
INSERT INTO decisions_v13 (id, run_id, kind, state, task_card_id, step_id, anchor_span_id, title,
    context_json, options_json, choice, choice_json, note, actor, created_at, resolved_at, rev,
    actor_device_id, actor_channel, request_id, actor_sig, queued)
SELECT id, run_id, kind, state, task_card_id, step_id, anchor_span_id, title,
    context_json, options_json, choice, choice_json, note, actor, created_at, resolved_at, rev,
    actor_device_id, actor_channel, request_id, actor_sig, queued
FROM decisions;
DROP TABLE decisions;
ALTER TABLE decisions_v13 RENAME TO decisions;
CREATE INDEX idx_decisions_run ON decisions(run_id, state);
CREATE UNIQUE INDEX ux_decisions_one_pending ON decisions(run_id) WHERE state = 'pending';
CREATE UNIQUE INDEX ux_decisions_request_id ON decisions(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_decisions_queued ON decisions(run_id) WHERE queued = 1;
