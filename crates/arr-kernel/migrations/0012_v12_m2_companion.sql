-- 0012: V1.2 M2 Mobile Companion. Additive except the decisions rebuild (section 8).
-- New text limits count UTF-8 bytes (E-38). Companion foreign keys are one-directional (E-39).

-- 1. Companion device keys, WebAuthn counter, and cursor
ALTER TABLE companion_devices ADD COLUMN sign_pub_spki TEXT
    CHECK (sign_pub_spki IS NULL OR length(CAST(sign_pub_spki AS BLOB)) BETWEEN 64 AND 256);
ALTER TABLE companion_devices ADD COLUMN webauthn_pub_spki TEXT
    CHECK (webauthn_pub_spki IS NULL OR length(CAST(webauthn_pub_spki AS BLOB)) BETWEEN 64 AND 256);
ALTER TABLE companion_devices ADD COLUMN webauthn_alg INTEGER
    CHECK (webauthn_alg IS NULL OR webauthn_alg = -7);
ALTER TABLE companion_devices ADD COLUMN webauthn_sign_count INTEGER NOT NULL DEFAULT 0
    CHECK (webauthn_sign_count >= 0);
ALTER TABLE companion_devices ADD COLUMN webauthn_registered_at INTEGER;
ALTER TABLE companion_devices ADD COLUMN revoke_reason TEXT
    CHECK (revoke_reason IS NULL OR (revoked_at IS NOT NULL
        AND revoke_reason IN ('desktop', 'desktop_all', 'self', 'counter_regressed')));
ALTER TABLE companion_devices ADD COLUMN last_path TEXT
    CHECK (last_path IS NULL OR last_path IN ('lan', 'tailnet', 'relay'));
ALTER TABLE companion_devices ADD COLUMN last_acked_seq INTEGER NOT NULL DEFAULT 0
    CHECK (last_acked_seq >= 0);
CREATE UNIQUE INDEX ux_companion_devices_sign ON companion_devices(sign_pub_spki) WHERE sign_pub_spki IS NOT NULL;
CREATE UNIQUE INDEX ux_companion_devices_webauthn ON companion_devices(webauthn_cred) WHERE webauthn_cred IS NOT NULL;
-- Legacy rows lack sign_pub_spki and are not provisioned for a Companion handshake.

-- Normalize the legacy flag, then keep WebAuthn mandatory for T2.
UPDATE companion_devices SET require_webauthn_t2 = 1 WHERE require_webauthn_t2 IS NOT 1;
CREATE TRIGGER trg_companion_devices_webauthn_t2_ins
BEFORE INSERT ON companion_devices
WHEN NEW.require_webauthn_t2 IS NOT 1
BEGIN
    SELECT RAISE(ABORT, 'require_webauthn_t2 is locked on in M2');
END;
CREATE TRIGGER trg_companion_devices_webauthn_t2_upd
BEFORE UPDATE OF require_webauthn_t2 ON companion_devices
WHEN NEW.require_webauthn_t2 IS NOT 1
BEGIN
    SELECT RAISE(ABORT, 'require_webauthn_t2 is locked on in M2');
END;

-- 2. Singleton gateway settings: default off, relay consent required, public material only
CREATE TABLE companion_settings (
    id                  INTEGER PRIMARY KEY CHECK (id = 1),
    gateway_enabled     INTEGER NOT NULL DEFAULT 0 CHECK (gateway_enabled IN (0, 1)),
    relay_enabled       INTEGER NOT NULL DEFAULT 0 CHECK (relay_enabled IN (0, 1)),
    relay_kind          TEXT CHECK (relay_kind IS NULL OR relay_kind IN ('official', 'self_hosted')),
    relay_url           TEXT CHECK (relay_url IS NULL
                            OR (relay_url LIKE 'wss://%' AND length(CAST(relay_url AS BLOB)) <= 512)),
    relay_consented_at  INTEGER,
    tailnet_wss_enabled INTEGER NOT NULL DEFAULT 0 CHECK (tailnet_wss_enabled IN (0, 1)),
    keep_awake_pinned   INTEGER NOT NULL DEFAULT 0 CHECK (keep_awake_pinned IN (0, 1)),
    listen_port         INTEGER CHECK (listen_port IS NULL OR listen_port BETWEEN 1024 AND 65535),
    gateway_static_pub  TEXT CHECK (gateway_static_pub IS NULL OR length(CAST(gateway_static_pub AS BLOB)) = 64),
    dtls_cert_fp        TEXT CHECK (dtls_cert_fp IS NULL OR length(CAST(dtls_cert_fp AS BLOB)) = 64),
    vapid_public_key    TEXT CHECK (vapid_public_key IS NULL
                            OR length(CAST(vapid_public_key AS BLOB)) BETWEEN 86 AND 88),
    revocation_epoch    INTEGER NOT NULL DEFAULT 0 CHECK (revocation_epoch >= 0),
    updated_at          INTEGER,
    CHECK (relay_enabled = 0
        OR (relay_kind IS NOT NULL AND relay_url IS NOT NULL AND relay_consented_at IS NOT NULL))
);
INSERT INTO companion_settings (id) VALUES (1);

-- 3. Pairings: confirm by inserting the device first, then linking it in the same transaction.
CREATE TABLE companion_pairings (
    id           TEXT PRIMARY KEY CHECK (length(CAST(id AS BLOB)) = 22),
    psk_sha256   TEXT NOT NULL CHECK (length(CAST(psk_sha256 AS BLOB)) = 64),
    state        TEXT NOT NULL CHECK (state IN ('pending', 'handshaken', 'confirmed', 'rejected', 'expired')),
    live_slot    INTEGER NOT NULL DEFAULT 1 CHECK (live_slot = 1),
    device_id    TEXT REFERENCES companion_devices(id),
    sas_shown_at INTEGER,
    confirmed_at INTEGER,
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL CHECK (expires_at > created_at),
    CHECK ((state = 'confirmed') = (device_id IS NOT NULL AND confirmed_at IS NOT NULL))
);
CREATE UNIQUE INDEX ux_companion_pairings_live ON companion_pairings(live_slot) WHERE state IN ('pending', 'handshaken');
CREATE UNIQUE INDEX ux_companion_pairings_device ON companion_pairings(device_id) WHERE device_id IS NOT NULL;

-- 4. Global outbox cursor: AUTOINCREMENT prevents reuse even after pruning all rows.
CREATE TABLE companion_outbox (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id   TEXT NOT NULL,
    run_id       TEXT,
    kind         TEXT NOT NULL CHECK (kind IN ('run.state', 'decision.pending', 'decision.resolved',
                     'merge.ready', 'merge.applied', 'merge.rolled_back', 'verify.result',
                     'budget.warn', 'budget.exceeded', 'device.updated')),
    summary_json TEXT NOT NULL CHECK (json_valid(summary_json)
                     AND length(CAST(summary_json AS BLOB)) <= 2048),
    created_at   INTEGER NOT NULL
);
CREATE INDEX idx_companion_outbox_project ON companion_outbox(project_id, seq);
CREATE INDEX idx_companion_outbox_time ON companion_outbox(created_at);

-- 5. Session ledger: keys remain in memory, and request timestamps are throttled.
CREATE TABLE companion_sessions (
    id              TEXT PRIMARY KEY CHECK (length(CAST(id AS BLOB)) = 32),
    device_id       TEXT NOT NULL REFERENCES companion_devices(id),
    path            TEXT NOT NULL CHECK (path IN ('lan', 'tailnet', 'relay')),
    created_at      INTEGER NOT NULL,
    last_request_at INTEGER NOT NULL,
    closed_at       INTEGER,
    close_reason    TEXT CHECK (close_reason IS NULL OR close_reason IN ('idle', 'max_age', 'revoked',
                        'self_revoked', 'app_exit', 'path_switch', 'client_close', 'protocol_error', 'rekey')),
    CHECK ((closed_at IS NULL) = (close_reason IS NULL))
);
CREATE INDEX idx_companion_sessions_device ON companion_sessions(device_id, created_at);
CREATE INDEX idx_companion_sessions_open ON companion_sessions(device_id) WHERE closed_at IS NULL;

-- 6. Web Push subscriptions: the repository enforces two per device.
CREATE TABLE companion_push_subscriptions (
    id          TEXT PRIMARY KEY,
    device_id   TEXT NOT NULL REFERENCES companion_devices(id),
    endpoint    TEXT NOT NULL UNIQUE CHECK (endpoint LIKE 'https://%'
                    AND length(CAST(endpoint AS BLOB)) <= 2048),
    p256dh      TEXT NOT NULL CHECK (length(CAST(p256dh AS BLOB)) BETWEEN 86 AND 88),
    auth_secret TEXT NOT NULL CHECK (length(CAST(auth_secret AS BLOB)) BETWEEN 22 AND 24),
    created_at  INTEGER NOT NULL,
    last_ok_at  INTEGER,
    failures    INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0)
);
CREATE INDEX idx_companion_push_device ON companion_push_subscriptions(device_id);

-- 7. Run budget/origin and merge rollback metadata
ALTER TABLE orchestration_runs ADD COLUMN budget_json TEXT
    CHECK (budget_json IS NULL OR (json_valid(budget_json)
        AND json_extract(budget_json, '$.v') = 1
        AND json_extract(budget_json, '$.maxTokens') >= 0
        AND length(CAST(budget_json AS BLOB)) <= 4096));
ALTER TABLE orchestration_runs ADD COLUMN origin_json TEXT
    CHECK (origin_json IS NULL OR (json_valid(origin_json) AND length(CAST(origin_json AS BLOB)) <= 1024));
ALTER TABLE sandbox_merges ADD COLUMN shadow_sha TEXT
    CHECK (shadow_sha IS NULL OR length(CAST(shadow_sha AS BLOB)) IN (40, 64));
ALTER TABLE sandbox_merges ADD COLUMN post_merge_state TEXT
    CHECK (post_merge_state IS NULL OR length(CAST(post_merge_state AS BLOB)) = 64);
ALTER TABLE sandbox_merges ADD COLUMN rolled_back_at INTEGER;
ALTER TABLE sandbox_merges ADD COLUMN rollback_request_id TEXT
    CHECK (rollback_request_id IS NULL OR length(CAST(rollback_request_id AS BLOB)) BETWEEN 16 AND 128);
ALTER TABLE sandbox_merges ADD COLUMN rollback_audit_seq INTEGER;
CREATE UNIQUE INDEX ux_sandbox_merges_rollback_request
    ON sandbox_merges(rollback_request_id) WHERE rollback_request_id IS NOT NULL;
-- A merge's state CHECK is unchanged; rollback is represented by rolled_back_at.

-- 8. Rebuild decisions with the runner's foreign-key checks, as in 0008.
-- [B09-SYNC] Keep 0011's queued column CHECK and partial index.
-- [M2] Only add budget_exceeded, raise_budget, and the run-level budget CHECK.
CREATE TABLE decisions_v12 (
    id              TEXT PRIMARY KEY,
    run_id          TEXT NOT NULL REFERENCES orchestration_runs(id),
    kind            TEXT NOT NULL CHECK (kind IN ('d4_plan_dispute', 'd4_taskcard_dispute', 'r3_fuse',
                        'step_failure', 'plan_invalid', 'app_restarted',
                        'verify_failed', 'verify_untrusted', 'harvest_findings', 'seat_confirm',
                        'budget_exceeded')),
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
                        'raise_budget')),
    choice_json     TEXT CHECK (choice_json IS NULL OR json_valid(choice_json)),
    note            TEXT CHECK (note IS NULL OR length(note) <= 2000), -- shape kept verbatim
    actor           TEXT CHECK (actor IS NULL OR actor IN ('user', 'system')),
    created_at      INTEGER NOT NULL,
    resolved_at     INTEGER,
    rev             INTEGER NOT NULL DEFAULT 0,
    actor_device_id TEXT,
    actor_channel   TEXT NOT NULL DEFAULT 'desktop'
        CHECK (actor_channel IN ('desktop', 'companion_direct', 'companion_relay', 'system')),
    request_id      TEXT CHECK (request_id IS NULL OR length(request_id) BETWEEN 1 AND 128), -- shape kept verbatim
    actor_sig       TEXT,
    queued INTEGER NOT NULL DEFAULT 0
    CHECK (queued IN (0, 1) AND (queued = 0 OR state = 'superseded')),
    CHECK ((state = 'resolved') = (choice IS NOT NULL AND resolved_at IS NOT NULL)),
    CHECK (kind <> 'r3_fuse' OR task_card_id IS NOT NULL),
    CHECK (kind NOT IN ('verify_failed', 'harvest_findings') OR task_card_id IS NOT NULL),
    CHECK (kind <> 'budget_exceeded' OR task_card_id IS NULL)
);
INSERT INTO decisions_v12 (id, run_id, kind, state, task_card_id, step_id, anchor_span_id, title,
    context_json, options_json, choice, choice_json, note, actor, created_at, resolved_at, rev,
    actor_device_id, actor_channel, request_id, actor_sig, queued)
SELECT id, run_id, kind, state, task_card_id, step_id, anchor_span_id, title,
    context_json, options_json, choice, choice_json, note, actor, created_at, resolved_at, rev,
    actor_device_id, actor_channel, request_id, actor_sig, queued
FROM decisions;
DROP TABLE decisions;
ALTER TABLE decisions_v12 RENAME TO decisions;
CREATE INDEX idx_decisions_run ON decisions(run_id, state);
CREATE UNIQUE INDEX ux_decisions_one_pending ON decisions(run_id) WHERE state = 'pending';
CREATE UNIQUE INDEX ux_decisions_request_id ON decisions(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_decisions_queued ON decisions(run_id) WHERE queued = 1;
