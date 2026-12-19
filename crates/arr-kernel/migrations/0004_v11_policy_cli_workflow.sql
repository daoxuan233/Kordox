CREATE TABLE policy_profiles (
    id TEXT PRIMARY KEY,
    active INTEGER NOT NULL DEFAULT 0,
    rules_json TEXT NOT NULL,
    passthrough_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX policy_profiles_one_active ON policy_profiles(active) WHERE active = 1;

CREATE TABLE consent_records (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL UNIQUE,
    granted INTEGER NOT NULL,
    version TEXT NOT NULL,
    decided_at INTEGER NOT NULL
);

CREATE TABLE custom_drivers (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    spec_json TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE workflow_templates (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    builtin INTEGER NOT NULL DEFAULT 0,
    schema_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

INSERT INTO policy_profiles (id, active, rules_json, passthrough_json, updated_at)
SELECT 'strict', has_history, '{"allowLocalAnthropic":false}', '{}', unixepoch() * 1000
FROM (SELECT EXISTS(SELECT 1 FROM sessions) OR EXISTS(SELECT 1 FROM cli_probes) AS has_history)
UNION ALL
SELECT 'standard', NOT EXISTS(SELECT 1 FROM sessions) AND NOT EXISTS(SELECT 1 FROM cli_probes),
       '{"allowLocalAnthropic":true}', '{}', unixepoch() * 1000;

INSERT INTO audit_logs (id, at, actor, action, subject_type, subject_id)
SELECT lower(hex(randomblob(16))), updated_at, 'system', 'policy_initialized', 'policy_profile', id
FROM policy_profiles WHERE active = 1;
