-- Keep the previous schema intact; SQLite updates dependent indexes and foreign keys.
ALTER TABLE projects RENAME COLUMN bridge_project_id TO remote_project_id;
ALTER TABLE execution_spans RENAME COLUMN remote_task_id TO remote_job_id;
ALTER TABLE bridge_isolation_refs RENAME TO legacy_isolation_refs;
ALTER TABLE legacy_isolation_refs RENAME COLUMN remote_task_id TO remote_job_id;

-- The retired confirmation code implied external approval. Do not give every
-- ordinary ConfirmationRequired error that restriction after normalizing it.
ALTER TABLE execution_spans ADD COLUMN external_approval_only INTEGER NOT NULL DEFAULT 0 CHECK (external_approval_only IN (0, 1));
ALTER TABLE orchestration_runs ADD COLUMN external_approval_only INTEGER NOT NULL DEFAULT 0 CHECK (external_approval_only IN (0, 1));
UPDATE execution_spans SET external_approval_only = 1 WHERE error_code = 'BRIDGE_CONFIRM_REQUIRED';
UPDATE orchestration_runs SET external_approval_only = 1 WHERE error_code = 'BRIDGE_CONFIRM_REQUIRED';

CREATE TEMP TABLE remote_error_rename (
    old TEXT PRIMARY KEY,
    new TEXT NOT NULL
);
INSERT INTO remote_error_rename VALUES
    ('BRIDGE_UNAVAILABLE', 'REMOTE_UNAVAILABLE'),
    ('BRIDGE_AUTH_FAILED', 'REMOTE_AUTH_FAILED'),
    ('BRIDGE_RESULT_UNKNOWN', 'REMOTE_RESULT_UNKNOWN'),
    ('BRIDGE_CONFIRM_REQUIRED', 'CONFIRMATION_REQUIRED');

UPDATE execution_spans SET error_code = (SELECT new FROM remote_error_rename WHERE old = error_code)
WHERE error_code IN (SELECT old FROM remote_error_rename);
UPDATE orchestration_runs SET error_code = (SELECT new FROM remote_error_rename WHERE old = error_code)
WHERE error_code IN (SELECT old FROM remote_error_rename);
UPDATE cli_probes SET error_code = (SELECT new FROM remote_error_rename WHERE old = error_code)
WHERE error_code IN (SELECT old FROM remote_error_rename);

-- Update exact JSON values, never snippets within messages. Checkpoints remain
-- version 1 and read through the enum aliases. Hashed approval_audit rows are
-- immutable: readers receive a separate display projection instead.
CREATE TEMP TABLE remote_error_json AS
WITH RECURSIVE documents(kind, id, body) AS (
    SELECT 'context', id, context_json FROM decisions
    UNION ALL SELECT 'options', id, options_json FROM decisions
    UNION ALL SELECT 'choice', id, choice_json FROM decisions
    UNION ALL SELECT 'audit', id, payload_json FROM audit_logs
), patches AS MATERIALIZED (
    SELECT d.kind, d.id, d.body, tree.fullkey AS path, new,
        row_number() OVER (PARTITION BY d.kind, d.id ORDER BY tree.id) AS step,
        count(*) OVER (PARTITION BY d.kind, d.id) AS total
    FROM documents d, json_tree(CASE WHEN json_valid(d.body) THEN d.body ELSE NULL END) AS tree
    JOIN remote_error_rename ON tree.type = 'text' AND tree.atom = old
), rewritten(kind, id, body, step, total) AS (
    SELECT kind, id, json_set(body, path, new), step, total FROM patches WHERE step = 1
    UNION ALL
    SELECT r.kind, r.id, json_set(r.body, p.path, p.new), p.step, p.total
    FROM rewritten r JOIN patches p ON p.kind = r.kind AND p.id = r.id AND p.step = r.step + 1
)
SELECT kind, id, body FROM rewritten WHERE step = total;

UPDATE decisions SET context_json = body
FROM remote_error_json r WHERE r.kind = 'context' AND decisions.id = r.id;
UPDATE decisions SET options_json = body
FROM remote_error_json r WHERE r.kind = 'options' AND decisions.id = r.id;
UPDATE decisions SET choice_json = body
FROM remote_error_json r WHERE r.kind = 'choice' AND decisions.id = r.id;
UPDATE audit_logs SET payload_json = body
FROM remote_error_json r WHERE r.kind = 'audit' AND audit_logs.id = r.id;

DROP TABLE remote_error_json;
DROP TABLE remote_error_rename;
