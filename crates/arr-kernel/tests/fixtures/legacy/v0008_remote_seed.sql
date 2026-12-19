UPDATE projects SET bridge_project_id = 'remote-project' WHERE id = 'p';
INSERT INTO execution_spans (
    id, session_id, turn_id, role, provider, executable, model_alias, cli_model, effort,
    exec_node, runner, aliases_revision, state, queued_at, error_code, remote_task_id
) VALUES ('span', 's', 't', 'claude', 'vendor', 'tool', 'alias', 'model', 'high',
    'ssh', 'ssh', 'v1', 'failed', 3, 'BRIDGE_RESULT_UNKNOWN', 'job-1');
INSERT INTO execution_spans (
    id, session_id, turn_id, role, provider, executable, model_alias, cli_model, effort,
    exec_node, runner, aliases_revision, state, queued_at, error_code
) VALUES ('confirm-span', 's', 't', 'claude', 'vendor', 'tool', 'alias', 'model', 'high',
    'ssh', 'ssh', 'v1', 'failed', 3, 'BRIDGE_CONFIRM_REQUIRED');
INSERT INTO bridge_isolation_refs (
    project_id, ref_name, span_id, base_sha, origin, state, remote_task_id, created_at, updated_at
) VALUES ('p', 'refs/heads/bridge-iso/span', 'span', printf('%040d', 0), 'recorded', 'held', 'job-1', 3, 3);
UPDATE orchestration_runs SET error_code = 'BRIDGE_CONFIRM_REQUIRED' WHERE id = 'run';
UPDATE decisions SET context_json = '"BRIDGE_UNAVAILABLE"',
    choice_json = '{"failure":{"code":"BRIDGE_AUTH_FAILED"},"message":"Preserve \"BRIDGE_AUTH_FAILED\" verbatim"}'
WHERE id = 'manual';
INSERT INTO cli_probes (id, executable, ok, live, error_code, probed_at)
VALUES ('probe', 'tool', 0, 0, 'BRIDGE_AUTH_FAILED', 4);
INSERT INTO audit_logs (id, at, actor, action, payload_json)
VALUES ('historical', 4, 'system', 'remote.failure',
    '{"errors":["BRIDGE_CONFIRM_REQUIRED","BRIDGE_RESULT_UNKNOWN"],"code":"BRIDGE_AUTH_FAILED"}');
