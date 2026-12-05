-- 0002 · M2 编排、看板观测、沙箱执行与 bridge 隔离引用登记
-- 约定：主键 TEXT UUIDv7（ids::new_id）；时间 INTEGER UTC 毫秒；未知 = NULL（C-04）；
--       0001 的表结构一字不改；JSON 列一律 json_valid 校验（bundled SQLite 内置 JSON1）。

CREATE TABLE orchestration_runs (
  id                  TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL REFERENCES projects(id),
  session_id          TEXT NOT NULL REFERENCES sessions(id),
  turn_id             TEXT NOT NULL UNIQUE REFERENCES turns(id),
  state               TEXT NOT NULL CHECK (state IN ('planning','assign_tasks','execution',
                        'awaiting_decision','reporting','completed','failed','cancelled')),
  resume_state        TEXT CHECK (resume_state IS NULL OR
                        resume_state IN ('planning','assign_tasks','execution','reporting')),
  route_mode          TEXT NOT NULL CHECK (route_mode IN ('auto','manual')),
  execution_mode      TEXT NOT NULL CHECK (execution_mode IN ('sandbox','plan_only')),
  triage_level        TEXT CHECK (triage_level IS NULL OR triage_level IN ('L1','L2','L3')),
  triage_score_x10    INTEGER CHECK (triage_score_x10 IS NULL OR triage_score_x10 BETWEEN 0 AND 100),
  triage_band         TEXT CHECK (triage_band IS NULL OR triage_band IN ('clear','boundary')),
  triage_reasons_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(triage_reasons_json)),
  triage_span_id      TEXT REFERENCES execution_spans(id),
  route_json          TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(route_json)),
  pins_json           TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(pins_json)),
  review_json         TEXT NOT NULL CHECK (json_valid(review_json)),   -- 启动时快照 {"master","r1","r2","r3","r3Limit"}
  aliases_revision    TEXT NOT NULL,
  summary_span_id     TEXT REFERENCES execution_spans(id),
  replan_count        INTEGER NOT NULL DEFAULT 0 CHECK (replan_count BETWEEN 0 AND 1),
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  ended_at            INTEGER,
  error_code          TEXT,
  error_message       TEXT,
  rev                 INTEGER NOT NULL DEFAULT 0,
  CHECK ((state IN ('completed','failed','cancelled')) = (ended_at IS NOT NULL)),
  CHECK ((state = 'awaiting_decision') = (resume_state IS NOT NULL))
);

CREATE TABLE task_cards (
  id                TEXT PRIMARY KEY,
  run_id            TEXT NOT NULL REFERENCES orchestration_runs(id),
  card_key          TEXT NOT NULL CHECK (card_key GLOB 'TC-[0-9][0-9]'),
  seq               INTEGER NOT NULL CHECK (seq >= 1),
  revision          INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  title             TEXT NOT NULL,
  goal              TEXT NOT NULL,
  write_scope_json  TEXT NOT NULL CHECK (json_valid(write_scope_json)),
  acceptance_json   TEXT NOT NULL CHECK (json_valid(acceptance_json)),
  depends_on_json   TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(depends_on_json)),
  effort_hint       TEXT CHECK (effort_hint IS NULL OR effort_hint IN ('low','medium','high','xhigh','max')),
  stage             TEXT NOT NULL CHECK (stage IN ('issued','r2_review','r2_result','dispatched')),
  r2_result         TEXT CHECK (r2_result IS NULL OR r2_result IN ('passed','returned','skipped')),
  r2_note           TEXT,
  exec_state        TEXT NOT NULL DEFAULT 'pending' CHECK (exec_state IN ('pending','running','reviewing',
                      'passed','fused','accepted','failed','cancelled','not_run')),
  attempts          INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  r3_limit          INTEGER NOT NULL CHECK (r3_limit IN (1, 2)),
  r3_extra_rounds   INTEGER NOT NULL DEFAULT 0 CHECK (r3_extra_rounds BETWEEN 0 AND 2),   -- Q-M2-02 默认上限 2
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  rev               INTEGER NOT NULL DEFAULT 0,
  UNIQUE (run_id, card_key),
  UNIQUE (run_id, seq)
);

CREATE TABLE orchestration_steps (
  id              TEXT PRIMARY KEY,
  run_id          TEXT NOT NULL REFERENCES orchestration_runs(id),
  seq             INTEGER NOT NULL CHECK (seq >= 1),
  phase           TEXT NOT NULL CHECK (phase IN ('triage','planning','assign_tasks','execution','reporting')),
  kind            TEXT NOT NULL CHECK (kind IN ('triage_review','proposal','r1_review','synthesis',
                    'r2_review','card_revision','execution','r3_review','summary')),
  role            TEXT NOT NULL CHECK (role IN ('controller','claude','gemini','codex')),
  round           INTEGER NOT NULL DEFAULT 0 CHECK (round >= 0),
  attempt         INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  task_card_id    TEXT REFERENCES task_cards(id),
  subject_step_id TEXT REFERENCES orchestration_steps(id),
  span_id         TEXT UNIQUE REFERENCES execution_spans(id),    -- skipped / pending 时为 NULL
  state           TEXT NOT NULL CHECK (state IN ('pending','running','done','failed','skipped','cancelled')),
  output_json     TEXT CHECK (output_json IS NULL OR json_valid(output_json)),
  output_error    TEXT,
  created_at      INTEGER NOT NULL,
  started_at      INTEGER,
  ended_at        INTEGER,
  UNIQUE (run_id, seq),
  CHECK (state <> 'skipped' OR span_id IS NULL),
  CHECK (kind NOT IN ('execution','r3_review') OR task_card_id IS NOT NULL)
);

CREATE TABLE decisions (
  id              TEXT PRIMARY KEY,
  run_id          TEXT NOT NULL REFERENCES orchestration_runs(id),
  kind            TEXT NOT NULL CHECK (kind IN ('d4_plan_dispute','d4_taskcard_dispute','r3_fuse',
                    'step_failure','plan_invalid','app_restarted')),
  state           TEXT NOT NULL CHECK (state IN ('pending','resolved','superseded')),
  task_card_id    TEXT REFERENCES task_cards(id),
  step_id         TEXT REFERENCES orchestration_steps(id),
  anchor_span_id  TEXT REFERENCES execution_spans(id),
  title           TEXT NOT NULL,
  context_json    TEXT NOT NULL CHECK (json_valid(context_json)),
  options_json    TEXT NOT NULL CHECK (json_valid(options_json)),
  choice          TEXT CHECK (choice IS NULL OR choice IN ('synthesize_with_dispute','adopt_claude',
                    'adopt_gemini','force_dispatch','revise_once','authorize_extra_round',
                    'accept_current','replan','retry_step','resume','stop')),
  choice_json     TEXT CHECK (choice_json IS NULL OR json_valid(choice_json)),
  note            TEXT CHECK (note IS NULL OR length(note) <= 2000),
  actor           TEXT CHECK (actor IS NULL OR actor IN ('user','system')),
  created_at      INTEGER NOT NULL,
  resolved_at     INTEGER,
  rev             INTEGER NOT NULL DEFAULT 0,
  CHECK ((state = 'resolved') = (choice IS NOT NULL AND resolved_at IS NOT NULL)),
  CHECK (kind <> 'r3_fuse' OR task_card_id IS NOT NULL)
);

CREATE TABLE review_rounds (
  id                        TEXT PRIMARY KEY,
  run_id                    TEXT NOT NULL REFERENCES orchestration_runs(id),
  gate                      TEXT NOT NULL CHECK (gate IN ('r1','r2','r3')),
  round                     INTEGER NOT NULL CHECK (round >= 1),
  reviewer_role             TEXT NOT NULL CHECK (reviewer_role IN ('claude','gemini')),
  reviewer_step_id          TEXT NOT NULL REFERENCES orchestration_steps(id),
  subject_step_id           TEXT REFERENCES orchestration_steps(id),
  task_card_id              TEXT REFERENCES task_cards(id),
  verdict                   TEXT CHECK (verdict IS NULL OR verdict IN ('pass','changes_requested','blocking','unparsed')),
  points_json               TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(points_json)),
  authorized_by_decision_id TEXT REFERENCES decisions(id),     -- R3 第 limit+1 轮起必须非空（C-17，代码与测试断言）
  created_at                INTEGER NOT NULL,
  decided_at                INTEGER,
  CHECK (gate <> 'r1' OR subject_step_id IS NOT NULL),
  CHECK (gate <> 'r3' OR task_card_id IS NOT NULL)
);

CREATE TABLE span_usage (
  span_id               TEXT PRIMARY KEY REFERENCES execution_spans(id),
  tokens_in             INTEGER CHECK (tokens_in IS NULL OR tokens_in >= 0),
  tokens_out            INTEGER CHECK (tokens_out IS NULL OR tokens_out >= 0),
  tokens_cached         INTEGER CHECK (tokens_cached IS NULL OR tokens_cached >= 0),
  usage_raw_json        TEXT CHECK (usage_raw_json IS NULL OR json_valid(usage_raw_json)),
  source_seq            INTEGER,
  occurred_at           INTEGER NOT NULL,
  origin                TEXT NOT NULL CHECK (origin IN ('parser','m1_tool_event')),
  legacy_tool_event_id  TEXT UNIQUE REFERENCES tool_events(id)
) WITHOUT ROWID;

CREATE TABLE sandbox_outputs (
  id            TEXT PRIMARY KEY,
  run_id        TEXT NOT NULL REFERENCES orchestration_runs(id),
  task_card_id  TEXT NOT NULL REFERENCES task_cards(id),
  step_id       TEXT NOT NULL REFERENCES orchestration_steps(id),
  attempt       INTEGER NOT NULL CHECK (attempt >= 1),
  rel_path      TEXT NOT NULL CHECK (length(rel_path) BETWEEN 1 AND 512
                  AND substr(rel_path, 1, 1) <> '/' AND instr(rel_path, '..') = 0
                  AND instr(rel_path, ':') = 0 AND instr(rel_path, char(92)) = 0),
  change_kind   TEXT NOT NULL CHECK (change_kind IN ('added','modified','deleted')),
  in_scope      INTEGER NOT NULL CHECK (in_scope IN (0, 1)),   -- 是否落在卡的 write_scope 内（越界产出照样收割并标红）
  sha256        TEXT CHECK (sha256 IS NULL OR length(sha256) = 64),
  bytes         INTEGER CHECK (bytes IS NULL OR bytes >= 0),
  stored_rel    TEXT,                                            -- 相对 {data_dir}/sandboxes/ 的存档路径；deleted 时为 NULL
  created_at    INTEGER NOT NULL,
  UNIQUE (step_id, rel_path)
);

CREATE TABLE bridge_isolation_refs (
  project_id      TEXT NOT NULL REFERENCES projects(id),
  ref_name        TEXT NOT NULL CHECK (ref_name GLOB 'refs/heads/bridge-iso/*'),
  span_id         TEXT REFERENCES execution_spans(id),           -- legacy_inventory 且库中无对应 span 时为 NULL
  base_sha        TEXT NOT NULL CHECK (length(base_sha) IN (40, 64)),
  origin          TEXT NOT NULL CHECK (origin IN ('recorded','legacy_inventory')),
  state           TEXT NOT NULL CHECK (state IN ('held','released','gc_deleted',
                    'kept_uncertain','kept_unknown','kept_moved')),
  remote_task_id  TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  released_at     INTEGER,
  release_reason  TEXT,
  PRIMARY KEY (project_id, ref_name)
) WITHOUT ROWID;

-- 索引
CREATE INDEX idx_orch_runs_session  ON orchestration_runs(session_id, created_at);
CREATE INDEX idx_orch_runs_active   ON orchestration_runs(state) WHERE state NOT IN ('completed','failed','cancelled');
CREATE INDEX idx_orch_steps_run     ON orchestration_steps(run_id, seq);
CREATE INDEX idx_orch_steps_card    ON orchestration_steps(task_card_id, attempt) WHERE task_card_id IS NOT NULL;
CREATE INDEX idx_task_cards_run     ON task_cards(run_id, seq);
CREATE INDEX idx_review_rounds_run  ON review_rounds(run_id, gate, round);
CREATE UNIQUE INDEX ux_review_rounds_item ON review_rounds(reviewer_step_id, IFNULL(task_card_id, ''));
CREATE INDEX idx_decisions_run      ON decisions(run_id, state);
CREATE UNIQUE INDEX ux_decisions_one_pending ON decisions(run_id) WHERE state = 'pending';
CREATE INDEX idx_sandbox_outputs_card ON sandbox_outputs(task_card_id, attempt);
CREATE INDEX idx_iso_refs_span      ON bridge_isolation_refs(span_id);
CREATE INDEX idx_iso_refs_state     ON bridge_isolation_refs(state);
CREATE INDEX idx_spans_dispatched   ON execution_spans(session_id, dispatched_at);
CREATE INDEX idx_spans_parent       ON execution_spans(parent_span_id) WHERE parent_span_id IS NOT NULL;

-- 回填：M1 complete_span 写入的单条终态 usage 行 → span_usage（每个 span 取最新 1 行，判定条件与 F-08 一致）
INSERT INTO span_usage (span_id, tokens_in, tokens_out, tokens_cached, usage_raw_json,
                        source_seq, occurred_at, origin, legacy_tool_event_id)
SELECT span_id, tokens_in, tokens_out,
       CASE WHEN json_type(usage_raw_json, '$.cached') = 'integer'
            THEN json_extract(usage_raw_json, '$.cached') END,
       usage_raw_json, source_seq, occurred_at, 'm1_tool_event', id
FROM (
  SELECT te.*, ROW_NUMBER() OVER (PARTITION BY te.span_id ORDER BY te.occurred_at DESC, te.id DESC) AS rn
  FROM tool_events te
  WHERE te.shape_type = 'tool' AND te.title = 'Usage'
    AND te.target IS NULL AND te.detail_text IS NULL AND te.duration_ms IS NULL
    AND te.usage_raw_json IS NOT NULL AND json_valid(te.usage_raw_json)
)
WHERE rn = 1;

-- 过程事件视图：按 id 精确排除已迁移的旧 usage 行（旧行本身保留，审计保真）
CREATE VIEW v_tool_events AS
SELECT te.* FROM tool_events te
WHERE NOT EXISTS (SELECT 1 FROM span_usage su WHERE su.legacy_tool_event_id = te.id);
