-- 0007 · V1.2 M0：devices 收窄并无损归档 · review_rounds 放宽评审角色 · task_cards 风险标记
--        decisions 操作人与幂等 · sandbox_merges 幂等与状态机 · approval_audit 哈希链
--        companion_devices / run_events 预留
-- 约定沿用 0002：主键 TEXT UUIDv7；时间为 INTEGER UTC 毫秒；JSON 列一律 json_valid 校验。

-- ===== §1 [kernel] devices：收窄 transport_kind；退役的传输类型先归档再移出，不丢数据 =====
CREATE TABLE devices_legacy_archive (
    id             TEXT PRIMARY KEY NOT NULL,
    row_json       TEXT NOT NULL CHECK (json_valid(row_json)),
    executors_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(executors_json)),
    archived_at    INTEGER NOT NULL,
    reason         TEXT NOT NULL
);

INSERT INTO devices_legacy_archive (id, row_json, executors_json, archived_at, reason)
SELECT d.id,
       json_object('id', d.id, 'display_name', d.display_name, 'os', d.os, 'arch', d.arch,
                   'transport_kind', d.transport_kind, 'endpoint', json(d.endpoint_json),
                   'pubkey', d.pubkey, 'enabled', d.enabled, 'last_seen_at', d.last_seen_at),
       COALESCE((SELECT json_group_array(json_object(
                        'driver_id', e.driver_id, 'resolved_path', e.resolved_path,
                        'version', e.version, 'models', json(e.models_json),
                        'last_probed_at', e.last_probed_at))
                 FROM device_executors e WHERE e.device_id = d.id), '[]'),
       unixepoch() * 1000,
       'transport_retired_v0.2'
FROM devices d
WHERE d.transport_kind NOT IN ('local', 'ssh', 'lan');

DELETE FROM device_executors
WHERE device_id IN (SELECT id FROM devices WHERE transport_kind NOT IN ('local', 'ssh', 'lan'));

CREATE TABLE devices_v7 (
    id             TEXT PRIMARY KEY NOT NULL,
    display_name   TEXT NOT NULL,
    os             TEXT NOT NULL CHECK (os IN ('windows', 'macos', 'linux')),
    arch           TEXT NOT NULL,
    transport_kind TEXT NOT NULL CHECK (transport_kind IN ('local', 'ssh', 'lan')),
    endpoint_json  TEXT NOT NULL CHECK (json_valid(endpoint_json)),
    pubkey         TEXT,
    enabled        INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    last_seen_at   INTEGER
);
INSERT INTO devices_v7 (id, display_name, os, arch, transport_kind, endpoint_json, pubkey, enabled, last_seen_at)
SELECT id, display_name, os, arch, transport_kind, endpoint_json, pubkey, enabled, last_seen_at
FROM devices WHERE transport_kind IN ('local', 'ssh', 'lan');
DROP TABLE devices;
ALTER TABLE devices_v7 RENAME TO devices;
CREATE INDEX devices_transport ON devices(transport_kind, enabled);

-- ===== §2 [kernel] review_rounds：评审角色放宽为与 orchestration_steps.role 一致（没有入向外键，无损重建）=====
CREATE TABLE review_rounds_v7 (
  id                        TEXT PRIMARY KEY,
  run_id                    TEXT NOT NULL REFERENCES orchestration_runs(id),
  gate                      TEXT NOT NULL CHECK (gate IN ('r1','r2','r3')),
  round                     INTEGER NOT NULL CHECK (round >= 1),
  reviewer_role             TEXT NOT NULL CHECK (reviewer_role IN ('controller','claude','gemini','codex')),
  reviewer_step_id          TEXT NOT NULL REFERENCES orchestration_steps(id),
  subject_step_id           TEXT REFERENCES orchestration_steps(id),
  task_card_id              TEXT REFERENCES task_cards(id),
  verdict                   TEXT CHECK (verdict IS NULL OR verdict IN ('pass','changes_requested','blocking','unparsed')),
  points_json               TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(points_json)),
  authorized_by_decision_id TEXT REFERENCES decisions(id),
  created_at                INTEGER NOT NULL,
  decided_at                INTEGER,
  CHECK (gate <> 'r1' OR subject_step_id IS NOT NULL),
  CHECK (gate <> 'r3' OR task_card_id IS NOT NULL)
);
INSERT INTO review_rounds_v7 (id, run_id, gate, round, reviewer_role, reviewer_step_id, subject_step_id,
                              task_card_id, verdict, points_json, authorized_by_decision_id, created_at, decided_at)
SELECT id, run_id, gate, round, reviewer_role, reviewer_step_id, subject_step_id,
       task_card_id, verdict, points_json, authorized_by_decision_id, created_at, decided_at
FROM review_rounds;
DROP TABLE review_rounds;
ALTER TABLE review_rounds_v7 RENAME TO review_rounds;
CREATE INDEX idx_review_rounds_run ON review_rounds(run_id, gate, round);
CREATE UNIQUE INDEX ux_review_rounds_item ON review_rounds(reviewer_step_id, IFNULL(task_card_id, ''));

-- ===== §3 [kernel] task_cards：风险标记（不新增 exec_state 枚举值，也就不必重建被大量引用的 task_cards）=====
ALTER TABLE task_cards ADD COLUMN risk_flags_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(risk_flags_json) AND json_type(risk_flags_json) = 'array');

-- ===== §4 [kernel] decisions：操作人、渠道、幂等（修正原蓝图里无效的 (id, request_id) 索引）=====
ALTER TABLE decisions ADD COLUMN actor_device_id TEXT;
ALTER TABLE decisions ADD COLUMN actor_channel TEXT NOT NULL DEFAULT 'desktop'
    CHECK (actor_channel IN ('desktop', 'companion_direct', 'companion_relay', 'system'));
ALTER TABLE decisions ADD COLUMN request_id TEXT
    CHECK (request_id IS NULL OR length(request_id) BETWEEN 1 AND 128);
ALTER TABLE decisions ADD COLUMN actor_sig TEXT;
UPDATE decisions SET actor_channel = 'system' WHERE actor = 'system';
CREATE UNIQUE INDEX ux_decisions_request_id ON decisions(request_id) WHERE request_id IS NOT NULL;

-- ===== §5 [kernel] sandbox_merges：增量扩展（0003 已建表，禁止再 CREATE）；历史行默认视为 applied =====
ALTER TABLE sandbox_merges ADD COLUMN state TEXT NOT NULL DEFAULT 'applied'
    CHECK (state IN ('applying', 'applied', 'failed'));
ALTER TABLE sandbox_merges ADD COLUMN idempotency_key TEXT
    CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 16 AND 128);
ALTER TABLE sandbox_merges ADD COLUMN payload_digest TEXT
    CHECK (payload_digest IS NULL OR length(payload_digest) = 64);
ALTER TABLE sandbox_merges ADD COLUMN expected_outputs_digest TEXT
    CHECK (expected_outputs_digest IS NULL OR length(expected_outputs_digest) = 64);
ALTER TABLE sandbox_merges ADD COLUMN expected_target_head TEXT
    CHECK (expected_target_head IS NULL OR expected_target_head = 'NON_GIT'
           OR length(expected_target_head) IN (40, 64));
ALTER TABLE sandbox_merges ADD COLUMN expected_target_state TEXT
    CHECK (expected_target_state IS NULL OR length(expected_target_state) = 64);
ALTER TABLE sandbox_merges ADD COLUMN forced_out_of_scope_json TEXT NOT NULL DEFAULT '[]'
    CHECK (json_valid(forced_out_of_scope_json));
ALTER TABLE sandbox_merges ADD COLUMN receipt_json TEXT
    CHECK (receipt_json IS NULL OR json_valid(receipt_json));
ALTER TABLE sandbox_merges ADD COLUMN shadow_ref TEXT;
ALTER TABLE sandbox_merges ADD COLUMN actor_device_id TEXT;
ALTER TABLE sandbox_merges ADD COLUMN actor_channel TEXT NOT NULL DEFAULT 'desktop'
    CHECK (actor_channel IN ('desktop', 'companion_direct', 'companion_relay', 'system'));
ALTER TABLE sandbox_merges ADD COLUMN updated_at INTEGER;
CREATE UNIQUE INDEX ux_sandbox_merges_idempotency
    ON sandbox_merges(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX ux_sandbox_merges_inflight
    ON sandbox_merges(task_card_id, attempt, target_path) WHERE state = 'applying';

-- ===== §6 [kernel] approval_audit：只追加的 SHA-256 哈希链 =====
CREATE TABLE approval_audit (
    seq             INTEGER PRIMARY KEY AUTOINCREMENT,
    action          TEXT NOT NULL CHECK (length(action) BETWEEN 1 AND 64),
    target_id       TEXT NOT NULL,
    tier            TEXT NOT NULL CHECK (tier IN ('t0', 't1', 't2', 't3')),
    actor_kind      TEXT NOT NULL CHECK (actor_kind IN ('user', 'system')),
    actor_device_id TEXT,
    channel         TEXT NOT NULL CHECK (channel IN ('desktop', 'companion_direct', 'companion_relay', 'system')),
    webauthn_used   INTEGER NOT NULL DEFAULT 0 CHECK (webauthn_used IN (0, 1)),
    request_id      TEXT,
    outcome         TEXT NOT NULL CHECK (outcome IN ('succeeded', 'replayed', 'stale', 'rejected', 'forbidden')),
    detail_json     TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
    prev_hash       TEXT NOT NULL CHECK (length(prev_hash) = 64),
    entry_hash      TEXT NOT NULL UNIQUE
                    CHECK (length(entry_hash) = 64 AND entry_hash NOT GLOB '*[^0-9a-f]*'),
    occurred_at     INTEGER NOT NULL
);
CREATE INDEX idx_approval_audit_target ON approval_audit(target_id, seq);
CREATE INDEX idx_approval_audit_time   ON approval_audit(occurred_at);

-- 链接约束：新行的 prev_hash 必须等于当前链头；空链时等于创世哈希（64 个 '0'）
CREATE TRIGGER approval_audit_chain_link BEFORE INSERT ON approval_audit
WHEN NEW.prev_hash IS NOT COALESCE(
        (SELECT entry_hash FROM approval_audit ORDER BY seq DESC LIMIT 1),
        hex(zeroblob(32)))
BEGIN SELECT RAISE(ABORT, 'approval_audit: prev_hash does not link to chain head'); END;

CREATE TRIGGER approval_audit_no_replace BEFORE INSERT ON approval_audit
WHEN EXISTS (
    SELECT 1 FROM approval_audit
    WHERE seq = NEW.seq OR entry_hash = NEW.entry_hash
)
BEGIN SELECT RAISE(ABORT, 'approval_audit is append-only'); END;

CREATE TRIGGER approval_audit_no_update BEFORE UPDATE ON approval_audit
BEGIN SELECT RAISE(ABORT, 'approval_audit is append-only'); END;

CREATE TRIGGER approval_audit_no_delete BEFORE DELETE ON approval_audit
BEGIN SELECT RAISE(ABORT, 'approval_audit is append-only'); END;

-- ===== §7 [module:companion] 手机设备（M0 只建表；Guard 的 GrantSet 从 M0 起读取它，界面在 M2）=====
CREATE TABLE companion_devices (
    id                     TEXT PRIMARY KEY,
    display_name           TEXT NOT NULL,
    pubkey                 TEXT NOT NULL UNIQUE,
    fingerprint            TEXT NOT NULL,
    scopes_json            TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(scopes_json)),
    tier_max               TEXT NOT NULL DEFAULT 't1'
                           CHECK (tier_max IN ('t0', 't1', 't2', 't3_guarded', 't3_full')),
    grants_json            TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(grants_json)),
    allow_task_dispatch    INTEGER NOT NULL DEFAULT 0 CHECK (allow_task_dispatch IN (0, 1)),
    max_task_budget_tokens INTEGER NOT NULL DEFAULT 200000 CHECK (max_task_budget_tokens >= 0), -- 0 = 不限；默认值以 UD-06 批复为准
    require_webauthn_t2    INTEGER NOT NULL DEFAULT 1 CHECK (require_webauthn_t2 IN (0, 1)),
    webauthn_cred          TEXT,
    created_at             INTEGER NOT NULL,
    last_seen_at           INTEGER,
    revoked_at             INTEGER
);

-- ===== §8 [kernel] run_events：事件溯源 outbox（M0 只建表，M3 启用）=====
CREATE TABLE run_events (
    run_id          TEXT NOT NULL REFERENCES orchestration_runs(id) ON DELETE CASCADE,
    seq             INTEGER NOT NULL CHECK (seq >= 1),
    kind            TEXT NOT NULL,
    schema_version  INTEGER NOT NULL DEFAULT 1,
    payload_json    TEXT NOT NULL CHECK (json_valid(payload_json)),
    idempotency_key TEXT,
    created_at      INTEGER NOT NULL,
    PRIMARY KEY (run_id, seq)
) WITHOUT ROWID;
CREATE UNIQUE INDEX ux_run_events_idempotency
    ON run_events(run_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
