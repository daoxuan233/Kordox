-- Preserve existing span IDs, foreign keys, transcripts and indexes while
-- accepting IDs registered by future transports.
CREATE TABLE execution_spans_v3 (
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
  runner TEXT NOT NULL CHECK (
    length(runner) BETWEEN 1 AND 128 AND
    runner GLOB '[a-zA-Z0-9]*' AND runner NOT GLOB '*[^a-zA-Z0-9._-]*'
  ),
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
INSERT INTO execution_spans_v3 SELECT * FROM execution_spans;
DROP TABLE execution_spans;
ALTER TABLE execution_spans_v3 RENAME TO execution_spans;
CREATE INDEX idx_spans_session ON execution_spans(session_id, queued_at);
CREATE INDEX idx_spans_active ON execution_spans(state) WHERE state IN ('queued','running','waiting_user');

CREATE INDEX idx_spans_dispatched   ON execution_spans(session_id, dispatched_at);
CREATE INDEX idx_spans_parent       ON execution_spans(parent_span_id) WHERE parent_span_id IS NOT NULL;
