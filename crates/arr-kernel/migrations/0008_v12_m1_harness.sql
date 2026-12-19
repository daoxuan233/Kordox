-- 0008: V1.2 M1 harness schema. Rebuild only decisions.

-- [module:gates] verify_profiles
CREATE TABLE verify_profiles (
    id                TEXT PRIMARY KEY,
    project_id        TEXT NOT NULL REFERENCES projects(id),
    source            TEXT NOT NULL CHECK (source IN ('repo_file', 'detected', 'user_settings')),
    config_sha256     TEXT NOT NULL CHECK (length(config_sha256) = 64),
    config_toml       TEXT NOT NULL CHECK (length(config_toml) <= 65536),
    trusted_at        INTEGER,
    trusted_audit_seq INTEGER,
    created_at        INTEGER NOT NULL,
    UNIQUE (project_id, config_sha256)
);

-- [kernel] Run isolation and SMDP
ALTER TABLE orchestration_runs ADD COLUMN isolation_json TEXT NOT NULL DEFAULT '{"mode":"worktree"}'
    CHECK (json_valid(isolation_json) AND json_extract(isolation_json, '$.mode') IN ('worktree', 'direct'));

-- In-flight runs keep their pre-0008 seed behavior.
UPDATE orchestration_runs SET isolation_json = '{"mode":"worktree","legacySeed":true}';
ALTER TABLE orchestration_runs ADD COLUMN smdp_json TEXT CHECK (smdp_json IS NULL OR json_valid(smdp_json));
ALTER TABLE orchestration_runs ADD COLUMN verify_profile_id TEXT REFERENCES verify_profiles(id) ON DELETE SET NULL;

-- [kernel] Card verification state
ALTER TABLE task_cards ADD COLUMN verify_state TEXT
    CHECK (verify_state IS NULL OR verify_state IN ('pending', 'running', 'passed', 'failed', 'skipped', 'advisory_failed'));
ALTER TABLE task_cards ADD COLUMN verify_round INTEGER NOT NULL DEFAULT 0 CHECK (verify_round >= 0);
ALTER TABLE task_cards ADD COLUMN verify_mode TEXT
    CHECK (verify_mode IS NULL OR verify_mode IN ('required', 'advisory', 'skip'));

-- [kernel] Slots and seats
ALTER TABLE orchestration_steps ADD COLUMN slot TEXT
    CHECK (slot IS NULL OR slot IN ('controller', 'planner', 'reviewer', 'synthesizer', 'executor', 'verifier'));
ALTER TABLE execution_spans ADD COLUMN slot TEXT
    CHECK (slot IS NULL OR slot IN ('controller', 'planner', 'reviewer', 'synthesizer', 'executor', 'verifier'));
ALTER TABLE execution_spans ADD COLUMN seat_json TEXT CHECK (seat_json IS NULL OR json_valid(seat_json));
ALTER TABLE review_rounds ADD COLUMN reviewer_slot TEXT
    CHECK (reviewer_slot IS NULL OR reviewer_slot IN ('planner', 'reviewer', 'synthesizer', 'verifier'));

-- Derive slots from step kind, not the legacy provider role.
UPDATE orchestration_steps SET slot = CASE kind
    WHEN 'proposal' THEN 'planner'
    WHEN 'synthesis' THEN 'synthesizer' WHEN 'card_revision' THEN 'synthesizer'
    WHEN 'execution' THEN 'executor'    WHEN 'summary' THEN 'controller'
    ELSE 'reviewer' END;                                   -- triage_review / r1 / r2 / r3
UPDATE execution_spans SET slot = (SELECT s.slot FROM orchestration_steps s WHERE s.span_id = execution_spans.id);
UPDATE review_rounds SET reviewer_slot = 'reviewer';

-- [kernel] Rebuild decisions, preserving review_rounds references
CREATE TABLE decisions_v8 (
    id              TEXT PRIMARY KEY,
    run_id          TEXT NOT NULL REFERENCES orchestration_runs(id),
    kind            TEXT NOT NULL CHECK (kind IN ('d4_plan_dispute', 'd4_taskcard_dispute', 'r3_fuse',
                        'step_failure', 'plan_invalid', 'app_restarted',
                        'verify_failed', 'verify_untrusted', 'harvest_findings', 'seat_confirm')),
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
                        'accept_findings', 'switch_seat', 'confirm_seat')),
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
    CHECK ((state = 'resolved') = (choice IS NOT NULL AND resolved_at IS NOT NULL)),
    CHECK (kind <> 'r3_fuse' OR task_card_id IS NOT NULL),
    CHECK (kind NOT IN ('verify_failed', 'harvest_findings') OR task_card_id IS NOT NULL)
);
INSERT INTO decisions_v8 (id, run_id, kind, state, task_card_id, step_id, anchor_span_id, title,
    context_json, options_json, choice, choice_json, note, actor, created_at, resolved_at, rev,
    actor_device_id, actor_channel, request_id, actor_sig)
SELECT id, run_id, kind, state, task_card_id, step_id, anchor_span_id, title,
    context_json, options_json, choice, choice_json, note, actor, created_at, resolved_at, rev,
    actor_device_id, actor_channel, request_id, actor_sig
FROM decisions;
DROP TABLE decisions;
ALTER TABLE decisions_v8 RENAME TO decisions;
CREATE INDEX idx_decisions_run ON decisions(run_id, state);                                     -- 0002:185
CREATE UNIQUE INDEX ux_decisions_one_pending ON decisions(run_id) WHERE state = 'pending';      -- 0002:186
CREATE UNIQUE INDEX ux_decisions_request_id ON decisions(request_id) WHERE request_id IS NOT NULL; -- 0007:91

-- [module:isolation] card_worktrees
CREATE TABLE card_worktrees (
    id             TEXT PRIMARY KEY,
    run_id         TEXT NOT NULL REFERENCES orchestration_runs(id),
    task_card_id   TEXT NOT NULL REFERENCES task_cards(id),
    attempt        INTEGER NOT NULL CHECK (attempt >= 1),
    device_id      TEXT NOT NULL DEFAULT 'local',
    path           TEXT NOT NULL,
    base_sha       TEXT NOT NULL CHECK (length(base_sha) IN (40, 64)),
    harvest_sha    TEXT CHECK (harvest_sha IS NULL OR length(harvest_sha) IN (40, 64)),
    harvest_ref    TEXT,                                -- refs/kordox/cards/<run>/<card_key>/a<n>
    integrity_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(integrity_json)),
    state          TEXT NOT NULL CHECK (state IN ('provisioning', 'ready', 'executing', 'harvesting',
                       'harvested', 'merged_to_run', 'discarded', 'failed')),
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    discarded_at   INTEGER,
    UNIQUE (task_card_id, attempt)
);
CREATE INDEX idx_card_worktrees_run ON card_worktrees(run_id, state);

-- [module:gates] harvest_findings and card_verifications
CREATE TABLE harvest_findings (
    id                 TEXT PRIMARY KEY,
    card_worktree_id   TEXT NOT NULL REFERENCES card_worktrees(id),
    check_id           TEXT NOT NULL CHECK (check_id IN ('write_scope', 'symlink', 'git_integrity',
                           'ci_lockfile', 'secret', 'path_integrity')),
    class              TEXT NOT NULL CHECK (class IN ('integrity', 'risk')),
    path               TEXT,
    detail_json        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
    fingerprint        TEXT NOT NULL CHECK (length(fingerprint) = 64),
    resolution         TEXT NOT NULL DEFAULT 'open'
                           CHECK (resolution IN ('open', 'accepted', 'auto_restored', 'blocked')),
    approval_audit_seq INTEGER,
    created_at         INTEGER NOT NULL,
    CHECK (class = 'risk' OR resolution <> 'accepted')
);
CREATE INDEX idx_harvest_findings_tree ON harvest_findings(card_worktree_id, class, resolution);

CREATE TABLE card_verifications (
    id            TEXT PRIMARY KEY,
    task_card_id  TEXT NOT NULL REFERENCES task_cards(id),
    attempt       INTEGER NOT NULL CHECK (attempt >= 1),
    verify_round  INTEGER NOT NULL CHECK (verify_round >= 0),
    profile_id    TEXT NOT NULL REFERENCES verify_profiles(id),
    check_id      TEXT NOT NULL CHECK (length(check_id) BETWEEN 1 AND 64),
    state         TEXT NOT NULL CHECK (state IN ('running', 'passed', 'failed', 'timed_out', 'skipped', 'errored')),
    exit_code     INTEGER,
    duration_ms   INTEGER,
    log_sha256    TEXT CHECK (log_sha256 IS NULL OR length(log_sha256) = 64),
    log_bytes     INTEGER,
    excerpt       TEXT CHECK (excerpt IS NULL OR length(excerpt) <= 16384),
    started_at    INTEGER NOT NULL,
    ended_at      INTEGER,
    UNIQUE (task_card_id, attempt, verify_round, check_id)
);

-- [module:drivers] exe_caps
CREATE TABLE exe_caps (
    executable_id TEXT NOT NULL,
    device_id     TEXT NOT NULL,
    caps_json     TEXT NOT NULL CHECK (json_valid(caps_json)),
    probe_version INTEGER NOT NULL,
    verified_via  TEXT,                                 -- 'node:<device_id>'
    verified_at   INTEGER,
    PRIMARY KEY (executable_id, device_id)
) WITHOUT ROWID;

-- [module:context] Context bundles and transfers
CREATE TABLE context_bundles (
    id            TEXT PRIMARY KEY CHECK (length(id) = 64),
    run_id        TEXT REFERENCES orchestration_runs(id),
    manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json)),
    total_bytes   INTEGER NOT NULL CHECK (total_bytes >= 0),
    chunk_count   INTEGER NOT NULL CHECK (chunk_count >= 0),
    created_at    INTEGER NOT NULL,
    expires_at    INTEGER NOT NULL
);
CREATE TABLE bundle_transfers (
    bundle_id  TEXT NOT NULL REFERENCES context_bundles(id),
    device_id  TEXT NOT NULL,
    acked_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(acked_json)),
    state      TEXT NOT NULL CHECK (state IN ('sending', 'committed', 'failed')),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (bundle_id, device_id)
) WITHOUT ROWID;
