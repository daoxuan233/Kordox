CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  ui_collapsed INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  archived_at INTEGER,
  bridge_project_id TEXT
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('idle','running','waiting_user','done','failed','interrupted')),
  branch_label TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER
);
CREATE INDEX idx_sessions_project ON sessions(project_id, updated_at DESC);

CREATE TABLE turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  seq INTEGER NOT NULL,
  user_prompt TEXT NOT NULL,
  refs_json TEXT NOT NULL DEFAULT '[]',
  reply_text TEXT,
  reply_span_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (session_id, seq)
);

CREATE TABLE execution_spans (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  turn_id TEXT NOT NULL REFERENCES turns(id),
  parent_span_id TEXT REFERENCES execution_spans(id),
  role TEXT NOT NULL CHECK (role IN ('controller','claude','gemini','codex')),
  provider TEXT NOT NULL,
  executable TEXT NOT NULL,
  model_alias TEXT NOT NULL,
  cli_model TEXT NOT NULL,
  effort TEXT NOT NULL,
  exec_node TEXT NOT NULL,
  runner TEXT NOT NULL CHECK (runner IN ('local','mac-bridge')),
  aliases_revision TEXT NOT NULL,
  parser_caps_json TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL CHECK (state IN ('queued','running','waiting_user','done','failed','interrupted')),
  queued_at INTEGER NOT NULL,
  dispatched_at INTEGER,
  started_at INTEGER,
  ended_at INTEGER,
  last_heartbeat INTEGER,
  pid INTEGER, exit_code INTEGER,
  error_code TEXT, error_message TEXT,
  final_text TEXT,
  transcript_lines INTEGER NOT NULL DEFAULT 0,
  transcript_sha256 TEXT,
  remote_task_id TEXT,
  remote_state TEXT,
  rev INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_spans_session ON execution_spans(session_id, queued_at);
CREATE INDEX idx_spans_active ON execution_spans(state) WHERE state IN ('queued','running','waiting_user');

CREATE TABLE agent_transcripts (
  span_id TEXT NOT NULL REFERENCES execution_spans(id),
  seq INTEGER NOT NULL,
  stream TEXT NOT NULL CHECK (stream IN ('stdout','stderr','meta')),
  line TEXT NOT NULL,
  raw_bytes BLOB, -- Exact bytes when line + LF cannot reproduce the original.
  lossy_utf8 INTEGER NOT NULL DEFAULT 0,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (span_id, seq)
) WITHOUT ROWID;

CREATE TABLE tool_events (
  id TEXT PRIMARY KEY,
  span_id TEXT NOT NULL REFERENCES execution_spans(id),
  shape_type TEXT NOT NULL CHECK (shape_type IN ('file','skill','mcp','tool','approval','subtask')),
  title TEXT NOT NULL,
  target TEXT,
  duration_ms INTEGER,
  tokens_in INTEGER, tokens_out INTEGER,
  usage_raw_json TEXT,
  detail_text TEXT,
  source_seq INTEGER,
  occurred_at INTEGER NOT NULL
);
CREATE INDEX idx_tool_events_span ON tool_events(span_id, occurred_at);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  session_id TEXT REFERENCES sessions(id),
  span_id TEXT REFERENCES execution_spans(id),
  rel_path TEXT NOT NULL, kind TEXT NOT NULL,
  sha256 TEXT NOT NULL, bytes INTEGER NOT NULL,
  observed_at INTEGER NOT NULL
);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY, at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  subject_type TEXT, subject_id TEXT, payload_json TEXT
);

CREATE TABLE cli_probes (
  id TEXT PRIMARY KEY, executable TEXT NOT NULL,
  resolved_path TEXT, program_kind TEXT, version TEXT,
  ok INTEGER NOT NULL, live INTEGER NOT NULL DEFAULT 0,
  error_code TEXT, detail_json TEXT, probed_at INTEGER NOT NULL
);

CREATE TABLE app_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
