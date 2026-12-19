
-- 0014: V1.2 M4 K1 / K2 / living memory storage. Additive except the decisions rebuild in section 1.
-- New text limits count bytes. Existing data and checks are unchanged.

-- 1. Rebuild decisions (fifth generation, fourth rebuild: created in 0002, rebuilt in 0008, 0012,
--    0013 and here) using the v0013 sqlite_master shape plus the M4 kinds and choices.
-- review_rounds and the new tables below reference decisions. The runner disables FK
-- enforcement before the transaction and checks all references before committing.
CREATE TABLE decisions_v14 (
    id              TEXT PRIMARY KEY,
    run_id          TEXT NOT NULL REFERENCES orchestration_runs(id),
    kind            TEXT NOT NULL CHECK (kind IN ('d4_plan_dispute', 'd4_taskcard_dispute', 'r3_fuse',
                        'step_failure', 'plan_invalid', 'app_restarted',
                        'verify_failed', 'verify_untrusted', 'harvest_findings', 'seat_confirm',
                        'budget_exceeded',
                        'capacity_exhausted', 'recovery_diverged', 'sandbox_unavailable',
                        'merge_conflict', 'contract_drift', 'race_inconclusive')), -- [M4]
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
                        'wait_and_resume', 'run_weak_isolation', 'unlimited_this_run',
                        'mediate', 'eject_card', 'requeue_with_notice', 'accept_drift',
                        'pick_winner')), -- [M4]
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
    CHECK (kind <> 'recovery_diverged' OR (task_card_id IS NULL AND step_id IS NULL)),
    CHECK (kind NOT IN ('merge_conflict', 'contract_drift') OR task_card_id IS NOT NULL), -- [M4]
    CHECK (kind <> 'race_inconclusive' OR task_card_id IS NULL) -- [M4]
);
INSERT INTO decisions_v14 (id, run_id, kind, state, task_card_id, step_id, anchor_span_id, title,
    context_json, options_json, choice, choice_json, note, actor, created_at, resolved_at, rev,
    actor_device_id, actor_channel, request_id, actor_sig, queued)
SELECT id, run_id, kind, state, task_card_id, step_id, anchor_span_id, title,
    context_json, options_json, choice, choice_json, note, actor, created_at, resolved_at, rev,
    actor_device_id, actor_channel, request_id, actor_sig, queued
FROM decisions;
DROP TABLE decisions;
ALTER TABLE decisions_v14 RENAME TO decisions;
CREATE INDEX idx_decisions_run ON decisions(run_id, state);
CREATE UNIQUE INDEX ux_decisions_one_pending ON decisions(run_id) WHERE state = 'pending';
CREATE UNIQUE INDEX ux_decisions_request_id ON decisions(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_decisions_queued ON decisions(run_id) WHERE queued = 1;

-- 2. Merge queues: one active queue per project target. Integration refs live under refs/kordox/queue/.
--    head = integration head; green = anchor moved only by applied batches; verified = verified prefix tip.
CREATE TABLE merge_queues (
    id                 TEXT NOT NULL PRIMARY KEY CHECK (length(CAST(id AS BLOB)) BETWEEN 1 AND 64),
    project_id         TEXT NOT NULL REFERENCES projects(id),
    target_key         TEXT NOT NULL CHECK (target_key = 'root' OR target_key GLOB 'wt:?*'),
    target_worktree_id TEXT REFERENCES project_worktrees(run_id),
    target_path        TEXT NOT NULL CHECK (length(CAST(target_path AS BLOB)) BETWEEN 1 AND 4096),
    base_commit        TEXT NOT NULL CHECK (length(base_commit) IN (40, 64)),
    head_commit        TEXT CHECK (head_commit IS NULL OR length(head_commit) IN (40, 64)),
    green_commit       TEXT CHECK (green_commit IS NULL OR length(green_commit) IN (40, 64)),
    verified_commit    TEXT CHECK (verified_commit IS NULL OR length(verified_commit) IN (40, 64)),
    contract_epoch     INTEGER NOT NULL DEFAULT 0 CHECK (contract_epoch >= 0),
    state              TEXT NOT NULL CHECK (state IN ('active', 'paused', 'closed')),
    pause_reason       TEXT CHECK (pause_reason IS NULL OR pause_reason IN ('baseline_red', 'user')),
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL,
    CHECK ((target_key = 'root') = (target_worktree_id IS NULL)),
    CHECK ((state = 'paused') = (pause_reason IS NOT NULL))
);
CREATE UNIQUE INDEX ux_merge_queues_open ON merge_queues(project_id, target_key) WHERE state <> 'closed';

-- 3. Ready / applied batches. A batch is the atomic apply and rollback unit.
CREATE TABLE merge_queue_batches (
    id                  TEXT NOT NULL PRIMARY KEY CHECK (length(CAST(id AS BLOB)) BETWEEN 1 AND 64),
    queue_id            TEXT NOT NULL REFERENCES merge_queues(id),
    first_seq           INTEGER NOT NULL CHECK (first_seq >= 1),
    last_seq            INTEGER NOT NULL CHECK (last_seq >= first_seq),
    base_commit         TEXT NOT NULL CHECK (length(base_commit) IN (40, 64)),
    integration_commit  TEXT NOT NULL CHECK (length(integration_commit) IN (40, 64)),
    batch_digest        TEXT NOT NULL CHECK (length(CAST(batch_digest AS BLOB)) = 64),
    files_json          TEXT NOT NULL CHECK (json_valid(files_json)
                            AND length(CAST(files_json AS BLOB)) <= 1048576),
    out_of_scope        INTEGER NOT NULL DEFAULT 0 CHECK (out_of_scope IN (0, 1)),
    target_head_before  TEXT CHECK (target_head_before IS NULL OR target_head_before = 'NON_GIT'
                            OR length(target_head_before) IN (40, 64)),
    target_state_before TEXT CHECK (target_state_before IS NULL OR length(target_state_before) = 64),
    shadow_ref          TEXT CHECK (shadow_ref IS NULL OR shadow_ref GLOB 'refs/kordox/shadows/pre-merge/?*'),
    state               TEXT NOT NULL CHECK (state IN ('ready', 'applying', 'applied', 'failed',
                            'rolled_back', 'superseded')),
    idempotency_key     TEXT CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 16 AND 128),
    actor_device_id     TEXT,
    actor_channel       TEXT CHECK (actor_channel IS NULL
                            OR actor_channel IN ('desktop', 'companion_direct', 'companion_relay', 'system')),
    receipt_json        TEXT CHECK (receipt_json IS NULL OR json_valid(receipt_json)),
    created_at          INTEGER NOT NULL,
    applied_at          INTEGER,
    rolled_back_at      INTEGER,
    CHECK ((state IN ('applied', 'rolled_back')) = (applied_at IS NOT NULL)),
    CHECK ((state = 'rolled_back') = (rolled_back_at IS NOT NULL)),
    CHECK (state NOT IN ('applying', 'applied', 'rolled_back') OR shadow_ref IS NOT NULL)
);
CREATE UNIQUE INDEX ux_merge_queue_batches_open ON merge_queue_batches(queue_id)
    WHERE state IN ('ready', 'applying');
CREATE UNIQUE INDEX ux_merge_queue_batches_idempotency ON merge_queue_batches(idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- 4. Queue entries. seq = admission order; integration_pos = position in the active window (1..16).
CREATE TABLE merge_queue_entries (
    id                  TEXT NOT NULL PRIMARY KEY CHECK (length(CAST(id AS BLOB)) BETWEEN 1 AND 64),
    queue_id            TEXT NOT NULL REFERENCES merge_queues(id),
    seq                 INTEGER NOT NULL CHECK (seq >= 1),
    run_id              TEXT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
    task_card_id        TEXT NOT NULL REFERENCES task_cards(id),
    attempt             INTEGER NOT NULL CHECK (attempt >= 1),
    card_worktree_id    TEXT NOT NULL REFERENCES card_worktrees(id),
    base_sha            TEXT NOT NULL CHECK (length(base_sha) IN (40, 64)),
    harvest_sha         TEXT NOT NULL CHECK (length(harvest_sha) IN (40, 64)),
    integration_commit  TEXT CHECK (integration_commit IS NULL OR length(integration_commit) IN (40, 64)),
    integration_pos     INTEGER CHECK (integration_pos IS NULL OR integration_pos BETWEEN 1 AND 16),
    contract_epoch      INTEGER NOT NULL CHECK (contract_epoch >= 0),
    source              TEXT NOT NULL CHECK (source IN ('card', 'race_winner', 'mediation', 'requeue')),
    supersedes_entry_id TEXT REFERENCES merge_queue_entries(id) ON DELETE SET NULL,
    state               TEXT NOT NULL CHECK (state IN ('queued', 'blocked', 'integrating', 'verifying', 'passed',
                            'batched', 'applied', 'failed_verify', 'bisecting', 'conflicted', 'ejected',
                            'mediating', 'stale', 'superseded', 'cancelled')),
    conflict_json       TEXT CHECK (conflict_json IS NULL OR (json_valid(conflict_json)
                            AND length(CAST(conflict_json AS BLOB)) <= 16384)),
    decision_id         TEXT REFERENCES decisions(id),
    batch_id            TEXT REFERENCES merge_queue_batches(id),
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL,
    UNIQUE (queue_id, seq),
    UNIQUE (queue_id, task_card_id, attempt),
    CHECK ((state IN ('batched', 'applied')) = (batch_id IS NOT NULL)),
    CHECK (state NOT IN ('passed', 'batched', 'applied') OR integration_commit IS NOT NULL),
    CHECK ((state IN ('integrating', 'verifying', 'passed', 'batched', 'failed_verify', 'bisecting'))
           = (integration_pos IS NOT NULL))
);
CREATE INDEX idx_merge_queue_entries_state ON merge_queue_entries(queue_id, state, seq);
CREATE INDEX idx_merge_queue_entries_run ON merge_queue_entries(run_id);
-- Insert-time rule instead of CHECK, so ON DELETE SET NULL of a superseded entry stays valid.
CREATE TRIGGER trg_merge_queue_entries_mediation BEFORE INSERT ON merge_queue_entries
WHEN NEW.source = 'mediation' AND NEW.supersedes_entry_id IS NULL
BEGIN SELECT RAISE(ABORT, 'mediation entries must supersede an entry'); END;

-- 5. Bisection over the candidates after the verified prefix: at most 2*ceil(log2(k))+2 probes for
--    k candidates (k <= 16); a non-monotone or flaky observation switches to serial fallback.
CREATE TABLE merge_queue_bisections (
    id                 TEXT NOT NULL PRIMARY KEY CHECK (length(CAST(id AS BLOB)) BETWEEN 1 AND 64),
    queue_id           TEXT NOT NULL REFERENCES merge_queues(id),
    trigger_entry_id   TEXT NOT NULL REFERENCES merge_queue_entries(id) ON DELETE CASCADE,
    anchor_commit      TEXT NOT NULL CHECK (length(anchor_commit) IN (40, 64)),
    prefix_len         INTEGER NOT NULL CHECK (prefix_len BETWEEN 0 AND 15),
    candidate_ids_json TEXT NOT NULL CHECK (json_valid(candidate_ids_json)
                           AND json_type(candidate_ids_json) IS 'array'
                           AND json_array_length(candidate_ids_json) BETWEEN 1 AND 16
                           AND prefix_len + json_array_length(candidate_ids_json) <= 16),
    max_probes         INTEGER NOT NULL CHECK (max_probes = CASE
                           WHEN json_array_length(candidate_ids_json) = 1 THEN 2
                           WHEN json_array_length(candidate_ids_json) = 2 THEN 4
                           WHEN json_array_length(candidate_ids_json) <= 4 THEN 6
                           WHEN json_array_length(candidate_ids_json) <= 8 THEN 8
                           ELSE 10 END),
    probes_used        INTEGER NOT NULL DEFAULT 0 CHECK (probes_used BETWEEN 0 AND max_probes),
    probes_json        TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(probes_json)
                           AND json_type(probes_json) IS 'array'
                           AND length(CAST(probes_json AS BLOB)) <= 65536),
    fallback           TEXT NOT NULL DEFAULT 'none' CHECK (fallback IN ('none', 'serial')),
    fallback_probes    INTEGER NOT NULL DEFAULT 0 CHECK (fallback_probes BETWEEN 0 AND 16),
    result             TEXT CHECK (result IS NULL OR result IN ('pair', 'self', 'multi', 'inconclusive')),
    culprit_entry_id   TEXT REFERENCES merge_queue_entries(id) ON DELETE CASCADE,
    partner_entry_id   TEXT REFERENCES merge_queue_entries(id) ON DELETE CASCADE,
    decision_id        TEXT REFERENCES decisions(id),
    mediation_run_id   TEXT REFERENCES orchestration_runs(id) ON DELETE SET NULL,
    state              TEXT NOT NULL CHECK (state IN ('running', 'located', 'inconclusive', 'mediating', 'closed')),
    created_at         INTEGER NOT NULL,
    finished_at        INTEGER,
    CHECK (result IS NULL OR result = 'inconclusive' OR culprit_entry_id IS NOT NULL),
    CHECK ((result IS 'pair') = (partner_entry_id IS NOT NULL)),
    CHECK ((state = 'running') = (result IS NULL)),
    CHECK (fallback = 'none' OR result IS 'inconclusive'),
    CHECK (fallback = 'serial' OR fallback_probes = 0),
    CHECK (fallback_probes <= json_array_length(candidate_ids_json))
);
CREATE INDEX idx_merge_queue_bisections_queue ON merge_queue_bisections(queue_id, state);

-- 6. Merged-state checks for entries and bisection probes.
CREATE TABLE merge_queue_checks (
    id                 TEXT NOT NULL PRIMARY KEY,
    queue_id           TEXT NOT NULL REFERENCES merge_queues(id),
    entry_id           TEXT REFERENCES merge_queue_entries(id) ON DELETE CASCADE,
    bisection_id       TEXT REFERENCES merge_queue_bisections(id) ON DELETE CASCADE,
    probe_index        INTEGER CHECK (probe_index IS NULL OR probe_index >= 0),
    integration_commit TEXT NOT NULL CHECK (length(integration_commit) IN (40, 64)),
    suite              TEXT NOT NULL CHECK (suite IN ('profile', 'adversarial', 'memory')),
    profile_id         TEXT REFERENCES verify_profiles(id),
    check_id           TEXT NOT NULL CHECK (length(check_id) BETWEEN 1 AND 64),
    state              TEXT NOT NULL CHECK (state IN ('running', 'passed', 'failed', 'timed_out', 'skipped', 'errored')),
    exit_code          INTEGER,
    duration_ms        INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
    log_sha256         TEXT CHECK (log_sha256 IS NULL OR length(log_sha256) = 64),
    log_bytes          INTEGER CHECK (log_bytes IS NULL OR log_bytes >= 0),
    excerpt            TEXT CHECK (excerpt IS NULL OR length(excerpt) <= 16384),
    sandbox_json       TEXT CHECK (sandbox_json IS NULL OR (json_valid(sandbox_json)
                           AND length(CAST(sandbox_json AS BLOB)) <= 2048)),
    started_at         INTEGER NOT NULL,
    ended_at           INTEGER,
    CHECK ((entry_id IS NULL) <> (bisection_id IS NULL)),
    CHECK ((bisection_id IS NULL) = (probe_index IS NULL))
);
CREATE INDEX idx_merge_queue_checks_entry ON merge_queue_checks(entry_id) WHERE entry_id IS NOT NULL;
CREATE INDEX idx_merge_queue_checks_probe ON merge_queue_checks(bisection_id, probe_index)
    WHERE bisection_id IS NOT NULL;

-- 7. Applied rows of a batch share the batch shadow. Additive column.
ALTER TABLE sandbox_merges ADD COLUMN queue_batch_id TEXT REFERENCES merge_queue_batches(id);
CREATE INDEX idx_sandbox_merges_batch ON sandbox_merges(queue_batch_id) WHERE queue_batch_id IS NOT NULL;

-- 8. Evidence bundles: index rows for immutable JCS bodies stored in run_event_blobs.
CREATE TABLE evidence_bundles (
    id             TEXT NOT NULL PRIMARY KEY CHECK (length(CAST(id AS BLOB)) BETWEEN 1 AND 64),
    anchor_run_id  TEXT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
    batch_id       TEXT NOT NULL UNIQUE REFERENCES merge_queue_batches(id),
    schema_version INTEGER NOT NULL CHECK (schema_version = 1),
    sha256         TEXT NOT NULL CHECK (length(CAST(sha256 AS BLOB)) = 64),
    bytes          INTEGER NOT NULL CHECK (bytes BETWEEN 2 AND 8388608),
    mutation_state TEXT NOT NULL DEFAULT 'disabled' CHECK (mutation_state = 'disabled'), -- M4-UD-04
    adversarial    INTEGER NOT NULL DEFAULT 0 CHECK (adversarial IN (0, 1)),
    created_at     INTEGER NOT NULL,
    FOREIGN KEY (anchor_run_id, sha256) REFERENCES run_event_blobs(run_id, sha256) ON DELETE CASCADE
);
CREATE UNIQUE INDEX ux_evidence_bundles_body ON evidence_bundles(anchor_run_id, sha256);
CREATE TRIGGER trg_evidence_bundles_immutable BEFORE UPDATE ON evidence_bundles
BEGIN SELECT RAISE(ABORT, 'evidence_bundles is immutable'); END;
CREATE TRIGGER trg_evidence_bundles_no_delete BEFORE DELETE ON evidence_bundles
WHEN EXISTS (SELECT 1 FROM orchestration_runs WHERE id = OLD.anchor_run_id)
BEGIN SELECT RAISE(ABORT, 'evidence_bundles is immutable'); END;

-- 9. Contract Bus.
CREATE TABLE contract_deltas (
    id              TEXT NOT NULL PRIMARY KEY,
    project_id      TEXT NOT NULL REFERENCES projects(id),
    run_id          TEXT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
    task_card_id    TEXT NOT NULL REFERENCES task_cards(id),
    attempt         INTEGER NOT NULL CHECK (attempt >= 1),
    base_sha        TEXT NOT NULL CHECK (length(base_sha) IN (40, 64)),
    harvest_sha     TEXT NOT NULL CHECK (length(harvest_sha) IN (40, 64)),
    lang            TEXT NOT NULL CHECK (lang IN ('rust', 'typescript', 'javascript', 'python')),
    path            TEXT NOT NULL CHECK (length(CAST(path AS BLOB)) BETWEEN 1 AND 512
                        AND substr(path, 1, 1) <> '/' AND instr(path, '..') = 0),
    symbol          TEXT NOT NULL CHECK (length(CAST(symbol AS BLOB)) BETWEEN 1 AND 512),
    kind            TEXT NOT NULL CHECK (kind IN ('fn', 'method', 'struct', 'enum', 'trait', 'type',
                        'const', 'class', 'interface', 'variable')),
    change          TEXT NOT NULL CHECK (change IN ('added', 'removed', 'changed')),
    before_sha256   TEXT CHECK (before_sha256 IS NULL OR length(before_sha256) = 64),
    after_sha256    TEXT CHECK (after_sha256 IS NULL OR length(after_sha256) = 64),
    signature_after TEXT CHECK (signature_after IS NULL OR length(CAST(signature_after AS BLOB)) <= 1024),
    coverage        TEXT NOT NULL CHECK (coverage IN ('full', 'partial')),
    created_at      INTEGER NOT NULL,
    CHECK ((change = 'added') = (before_sha256 IS NULL)),
    CHECK ((change = 'removed') = (after_sha256 IS NULL)),
    UNIQUE (task_card_id, attempt, symbol)
);
CREATE INDEX idx_contract_deltas_project ON contract_deltas(project_id, created_at);

CREATE TABLE contract_notices (
    id                  TEXT NOT NULL PRIMARY KEY,
    delta_id            TEXT NOT NULL REFERENCES contract_deltas(id) ON DELETE CASCADE,
    target_run_id       TEXT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
    target_task_card_id TEXT NOT NULL REFERENCES task_cards(id),
    reason              TEXT NOT NULL CHECK (reason IN ('depends_on', 'write_scope', 'mention')),
    status              TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'stale', 'drift', 'dismissed')),
    delivered_span_id   TEXT REFERENCES execution_spans(id),
    decision_id         TEXT REFERENCES decisions(id),
    created_at          INTEGER NOT NULL,
    updated_at          INTEGER NOT NULL,
    CHECK ((status = 'delivered') = (delivered_span_id IS NOT NULL)),
    CHECK (status <> 'drift' OR decision_id IS NOT NULL),
    UNIQUE (delta_id, target_task_card_id)
);
CREATE INDEX idx_contract_notices_target ON contract_notices(target_task_card_id, status);

-- 10. Desktop nightly schedules (M4-UD-01). No CCP surface. NULL-safe shape checks.
CREATE TABLE race_schedules (
    id                TEXT NOT NULL PRIMARY KEY CHECK (length(CAST(id AS BLOB)) BETWEEN 1 AND 64),
    project_id        TEXT NOT NULL REFERENCES projects(id),
    spec_json         TEXT NOT NULL CHECK (json_valid(spec_json)
                          AND json_type(spec_json) IS 'object'
                          AND json_type(spec_json, '$.seats') IS 'array'
                          AND json_array_length(spec_json, '$.seats') BETWEEN 2 AND 4
                          AND length(CAST(spec_json AS BLOB)) <= 65536),
    days_mask         INTEGER NOT NULL CHECK (days_mask BETWEEN 1 AND 127),
    window_start_min  INTEGER NOT NULL CHECK (window_start_min BETWEEN 0 AND 1439),
    window_end_min    INTEGER NOT NULL CHECK (window_end_min BETWEEN 0 AND 1439),
    time_zone         TEXT NOT NULL CHECK (length(CAST(time_zone AS BLOB)) BETWEEN 1 AND 64),
    refresh_json      TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(refresh_json)
                          AND json_type(refresh_json) IS 'array'
                          AND length(CAST(refresh_json AS BLOB)) <= 4096),
    budget_v2_json    TEXT NOT NULL CHECK (json_valid(budget_v2_json)
                          AND json_type(budget_v2_json) IS 'object'
                          AND json_extract(budget_v2_json, '$.v') IS 2
                          AND length(CAST(budget_v2_json AS BLOB)) <= 4096),
    schedule_digest   TEXT NOT NULL CHECK (length(CAST(schedule_digest AS BLOB)) = 64
                          AND schedule_digest NOT GLOB '*[^0-9a-f]*'),
    consented_digest  TEXT CHECK (consented_digest IS NULL OR (length(CAST(consented_digest AS BLOB)) = 64
                          AND consented_digest NOT GLOB '*[^0-9a-f]*')),
    consent_audit_seq INTEGER REFERENCES approval_audit(seq),
    state             TEXT NOT NULL CHECK (state IN ('draft', 'active', 'paused', 'retired')),
    next_fire_at      INTEGER,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    CHECK (window_end_min <> window_start_min),
    CHECK (state <> 'active' OR (consented_digest IS NOT NULL AND consented_digest = schedule_digest
                                 AND consent_audit_seq IS NOT NULL))
);
CREATE INDEX idx_race_schedules_due ON race_schedules(state, next_fire_at);

-- Rowid table on purpose: rusqlite_migration 2.9.0 reads the foreign_key_check rowid as i64.
CREATE TABLE race_schedule_fires (
    schedule_id     TEXT NOT NULL REFERENCES race_schedules(id),
    window_key      TEXT NOT NULL CHECK (window_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    schedule_digest TEXT NOT NULL CHECK (length(CAST(schedule_digest AS BLOB)) = 64),
    run_id          TEXT REFERENCES orchestration_runs(id) ON DELETE SET NULL,
    state           TEXT NOT NULL CHECK (state IN ('claimed', 'fired', 'missed', 'skipped_budget',
                        'skipped_consent', 'window_too_short')),
    created_at      INTEGER NOT NULL,
    fired_at        INTEGER,
    PRIMARY KEY (schedule_id, window_key),
    CHECK ((state = 'fired') = (fired_at IS NOT NULL)),
    CHECK (state NOT IN ('missed', 'skipped_budget', 'skipped_consent', 'window_too_short') OR run_id IS NULL)
);

-- 11. Race entries and morning reports.
CREATE TABLE race_entries (
    id                   TEXT NOT NULL PRIMARY KEY,
    run_id               TEXT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
    seat_id              TEXT NOT NULL CHECK (length(CAST(seat_id AS BLOB)) BETWEEN 1 AND 64),
    node_id              TEXT NOT NULL CHECK (length(CAST(node_id AS BLOB)) BETWEEN 1 AND 64),
    provider             TEXT NOT NULL CHECK (length(CAST(provider AS BLOB)) BETWEEN 1 AND 64),
    model_family         TEXT NOT NULL CHECK (length(CAST(model_family AS BLOB)) BETWEEN 1 AND 128),
    effort               TEXT CHECK (effort IS NULL OR effort IN ('low', 'medium', 'high', 'xhigh', 'max')),
    task_card_id         TEXT REFERENCES task_cards(id),
    card_worktree_id     TEXT REFERENCES card_worktrees(id),
    harvest_sha          TEXT CHECK (harvest_sha IS NULL OR length(harvest_sha) IN (40, 64)),
    frozen_tests_sha256  TEXT CHECK (frozen_tests_sha256 IS NULL OR length(frozen_tests_sha256) = 64),
    frozen_tests_count   INTEGER CHECK (frozen_tests_count IS NULL OR frozen_tests_count >= 0),
    gate_state           TEXT NOT NULL DEFAULT 'pending' CHECK (gate_state IN ('pending', 'passed', 'failed', 'not_run')),
    valid_opponent_tests INTEGER CHECK (valid_opponent_tests IS NULL OR valid_opponent_tests >= 0),
    score_permille       INTEGER CHECK (score_permille IS NULL OR score_permille BETWEEN 0 AND 1000),
    rank                 INTEGER CHECK (rank IS NULL OR rank >= 1),
    diff_lines           INTEGER CHECK (diff_lines IS NULL OR diff_lines >= 0),
    cost_tokens          INTEGER CHECK (cost_tokens IS NULL OR cost_tokens >= 0),
    duration_ms          INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
    queue_entry_id       TEXT REFERENCES merge_queue_entries(id) ON DELETE SET NULL,
    created_at           INTEGER NOT NULL,
    updated_at           INTEGER NOT NULL,
    UNIQUE (run_id, seat_id),
    CHECK (frozen_tests_sha256 IS NULL OR harvest_sha IS NOT NULL)
);

CREATE TABLE race_reports (
    run_id          TEXT NOT NULL PRIMARY KEY REFERENCES orchestration_runs(id) ON DELETE CASCADE,
    schedule_id     TEXT REFERENCES race_schedules(id),
    window_key      TEXT,
    winner_entry_id TEXT REFERENCES race_entries(id),
    outcome         TEXT NOT NULL CHECK (outcome IN ('winner', 'inconclusive', 'stopped')),
    window_ended    INTEGER NOT NULL DEFAULT 0 CHECK (window_ended IN (0, 1)),
    valid_tests     INTEGER NOT NULL CHECK (valid_tests >= 0),
    flaky_tests     INTEGER NOT NULL CHECK (flaky_tests >= 0),
    invalid_tests   INTEGER NOT NULL CHECK (invalid_tests >= 0),
    matrix_sha256   TEXT CHECK (matrix_sha256 IS NULL OR length(matrix_sha256) = 64),
    report_json     TEXT NOT NULL CHECK (json_valid(report_json)
                        AND length(CAST(report_json AS BLOB)) <= 16384),
    report_sha256   TEXT NOT NULL CHECK (length(report_sha256) = 64),
    created_at      INTEGER NOT NULL,
    CHECK ((outcome = 'winner') = (winner_entry_id IS NOT NULL)),
    CHECK ((schedule_id IS NULL) = (window_key IS NULL)),
    FOREIGN KEY (run_id, matrix_sha256) REFERENCES run_event_blobs(run_id, sha256)
);

-- 12. Observation-level race statistics (deliberately not part of 0007, see X-27).
CREATE TABLE model_race_stats (
    id             TEXT NOT NULL PRIMARY KEY,
    project_id     TEXT NOT NULL REFERENCES projects(id),
    path_prefix    TEXT NOT NULL CHECK (length(CAST(path_prefix AS BLOB)) <= 256
                       AND instr(path_prefix, '..') = 0 AND substr(path_prefix, 1, 1) <> '/'),
    provider       TEXT NOT NULL CHECK (length(CAST(provider AS BLOB)) BETWEEN 1 AND 64),
    model_family   TEXT NOT NULL CHECK (length(CAST(model_family AS BLOB)) BETWEEN 1 AND 128),
    effort         TEXT CHECK (effort IS NULL OR effort IN ('low', 'medium', 'high', 'xhigh', 'max')),
    outcome        TEXT NOT NULL CHECK (outcome IN ('win', 'loss', 'tie', 'gate_fail')),
    score_permille INTEGER CHECK (score_permille IS NULL OR score_permille BETWEEN 0 AND 1000),
    valid_tests    INTEGER NOT NULL CHECK (valid_tests >= 0),
    cost_tokens    INTEGER CHECK (cost_tokens IS NULL OR cost_tokens >= 0),
    race_run_id    TEXT REFERENCES orchestration_runs(id) ON DELETE SET NULL,
    race_entry_id  TEXT UNIQUE REFERENCES race_entries(id) ON DELETE SET NULL,
    recorded_at    INTEGER NOT NULL
);
CREATE INDEX idx_model_race_stats_key
    ON model_race_stats(project_id, path_prefix, provider, model_family, recorded_at);
CREATE TRIGGER trg_model_race_stats_append_only
BEFORE UPDATE OF project_id, path_prefix, provider, model_family, effort, outcome,
                 score_permille, valid_tests, cost_tokens, recorded_at ON model_race_stats
BEGIN SELECT RAISE(ABORT, 'model_race_stats is append-only'); END;

-- 13. Living repo memory. Candidates never occupy decisions.
CREATE TABLE repo_memory_captures (
    id             TEXT NOT NULL PRIMARY KEY,
    project_id     TEXT NOT NULL REFERENCES projects(id),
    decision_id    TEXT NOT NULL UNIQUE REFERENCES decisions(id),
    run_id         TEXT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
    task_card_id   TEXT REFERENCES task_cards(id),
    note_sha256    TEXT NOT NULL CHECK (length(note_sha256) = 64),
    state          TEXT NOT NULL CHECK (state IN ('captured', 'distilling', 'proposed', 'resolved',
                       'failed', 'discarded')),
    distill_run_id TEXT REFERENCES orchestration_runs(id) ON DELETE SET NULL,
    failure        TEXT CHECK (failure IS NULL OR length(failure) <= 512),
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
);
CREATE INDEX idx_repo_memory_captures_project ON repo_memory_captures(project_id, state);
-- Transition rule as triggers, so ON DELETE SET NULL of a purged distill run stays valid.
CREATE TRIGGER trg_repo_memory_captures_distill_insert BEFORE INSERT ON repo_memory_captures
WHEN NEW.state IN ('distilling', 'proposed') AND NEW.distill_run_id IS NULL
BEGIN SELECT RAISE(ABORT, 'distilling captures need a distill run'); END;
CREATE TRIGGER trg_repo_memory_captures_distill_state BEFORE UPDATE OF state ON repo_memory_captures
WHEN NEW.state IN ('distilling', 'proposed') AND NEW.distill_run_id IS NULL
BEGIN SELECT RAISE(ABORT, 'distilling captures need a distill run'); END;

CREATE TABLE repo_memory_candidates (
    id               TEXT NOT NULL PRIMARY KEY,
    capture_id       TEXT NOT NULL REFERENCES repo_memory_captures(id) ON DELETE CASCADE,
    ordinal          INTEGER NOT NULL CHECK (ordinal IN (1, 2)),
    kind             TEXT NOT NULL CHECK (kind IN ('regression_test', 'ast_grep_rule', 'soft_rule')),
    title            TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
    rationale        TEXT NOT NULL CHECK (length(rationale) BETWEEN 1 AND 400),
    path_prefix      TEXT NOT NULL CHECK (length(CAST(path_prefix AS BLOB)) <= 256
                         AND instr(path_prefix, '..') = 0 AND substr(path_prefix, 1, 1) <> '/'),
    payload_json     TEXT NOT NULL CHECK (json_valid(payload_json)
                         AND length(CAST(payload_json AS BLOB)) <= 12288),
    payload_sha256   TEXT NOT NULL CHECK (length(payload_sha256) = 64),
    validation       TEXT NOT NULL CHECK (validation IN ('valid', 'invalid')),
    invalid_reason   TEXT CHECK (invalid_reason IS NULL OR length(invalid_reason) <= 256),
    resolution       TEXT NOT NULL DEFAULT 'pending' CHECK (resolution IN ('pending', 'dir', 'repo', 'none')),
    resolved_channel TEXT CHECK (resolved_channel IS NULL
                         OR resolved_channel IN ('desktop', 'companion_direct', 'companion_relay')),
    resolved_at      INTEGER,
    request_id       TEXT UNIQUE CHECK (request_id IS NULL OR length(request_id) BETWEEN 16 AND 128),
    audit_seq        INTEGER REFERENCES approval_audit(seq),
    created_at       INTEGER NOT NULL,
    UNIQUE (capture_id, ordinal),
    CHECK ((validation = 'valid') = (invalid_reason IS NULL)),
    CHECK (validation = 'valid' OR resolution = 'pending'),
    CHECK ((resolution = 'pending') = (resolved_at IS NULL)),
    CHECK ((resolution = 'pending') = (resolved_channel IS NULL))
);

CREATE TABLE repo_memory_items (
    id                  TEXT NOT NULL PRIMARY KEY,
    project_id          TEXT NOT NULL REFERENCES projects(id),
    rule_id             TEXT NOT NULL CHECK (rule_id GLOB 'R-[A-Z2-7][A-Z2-7][A-Z2-7][A-Z2-7]'),
    candidate_id        TEXT UNIQUE REFERENCES repo_memory_candidates(id) ON DELETE SET NULL,
    kind                TEXT NOT NULL CHECK (kind IN ('regression_test', 'ast_grep_rule', 'soft_rule')),
    scope_prefix        TEXT NOT NULL CHECK (length(CAST(scope_prefix AS BLOB)) <= 256
                            AND instr(scope_prefix, '..') = 0 AND substr(scope_prefix, 1, 1) <> '/'),
    file_path           TEXT NOT NULL CHECK (length(CAST(file_path AS BLOB)) BETWEEN 1 AND 512
                            AND instr(file_path, '..') = 0 AND substr(file_path, 1, 1) <> '/'),
    content_sha256      TEXT NOT NULL CHECK (length(content_sha256) = 64),
    sync_state          TEXT NOT NULL CHECK (sync_state IN ('pending_sync', 'synced', 'conflict')),
    synced_at           INTEGER,
    state               TEXT NOT NULL CHECK (state IN ('active', 'retired')),
    hit_count           INTEGER NOT NULL DEFAULT 0 CHECK (hit_count >= 0),
    last_hit_at         INTEGER,
    retire_suggested_at INTEGER,
    retired_at          INTEGER,
    created_at          INTEGER NOT NULL,
    UNIQUE (project_id, rule_id),
    CHECK ((state = 'retired') = (retired_at IS NOT NULL)),
    CHECK (kind <> 'regression_test' OR retire_suggested_at IS NULL),
    CHECK ((sync_state = 'synced') = (synced_at IS NOT NULL)),
    CHECK (kind <> 'soft_rule' OR file_path GLOB '.kordox/rules/R-*.md'),
    CHECK (kind <> 'ast_grep_rule' OR file_path GLOB '.kordox/memory/ast-grep/R-*.yml')
);
CREATE INDEX idx_repo_memory_items_active ON repo_memory_items(project_id, state, kind);

CREATE TABLE repo_memory_hits (
    id           TEXT NOT NULL PRIMARY KEY,
    item_id      TEXT NOT NULL REFERENCES repo_memory_items(id),
    run_id       TEXT REFERENCES orchestration_runs(id) ON DELETE SET NULL,
    task_card_id TEXT,
    kind         TEXT NOT NULL CHECK (kind IN ('ast_grep_match', 'test_failure', 'review_citation')),
    detail_json  TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)
                     AND length(CAST(detail_json AS BLOB)) <= 2048),
    created_at   INTEGER NOT NULL
);
CREATE INDEX idx_repo_memory_hits_item ON repo_memory_hits(item_id, created_at);
CREATE TRIGGER trg_repo_memory_hits_append_only
BEFORE UPDATE OF item_id, task_card_id, kind, detail_json, created_at ON repo_memory_hits
BEGIN SELECT RAISE(ABORT, 'repo_memory_hits is append-only'); END;
