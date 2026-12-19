-- Queued decisions are hidden from the decision ledger until promoted.
ALTER TABLE decisions ADD COLUMN queued INTEGER NOT NULL DEFAULT 0
    CHECK (queued IN (0, 1) AND (queued = 0 OR state = 'superseded'));
CREATE INDEX idx_decisions_queued ON decisions(run_id) WHERE queued = 1;

CREATE TABLE verify_detected_preferences (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    skip INTEGER NOT NULL CHECK (skip = 1)
);

-- The migration runner disables FK actions for table rebuilds and checks them
-- before commit. Keep the same IDs for bound runs and existing check history.
CREATE TABLE verify_profiles_v11 (
    id                TEXT PRIMARY KEY,
    project_id        TEXT NOT NULL REFERENCES projects(id),
    source            TEXT NOT NULL CHECK (source IN ('repo_file', 'detected', 'user_settings')),
    config_sha256     TEXT NOT NULL CHECK (length(config_sha256) = 64),
    config_toml       TEXT NOT NULL CHECK (length(config_toml) <= 65536),
    trusted_at        INTEGER,
    trusted_audit_seq INTEGER,
    created_at        INTEGER NOT NULL,
    UNIQUE (project_id, source, config_sha256)
);
INSERT INTO verify_profiles_v11 SELECT * FROM verify_profiles;
DROP TABLE verify_profiles;
ALTER TABLE verify_profiles_v11 RENAME TO verify_profiles;

-- Legacy check rows remain queryable, but are not safe to replay: they ran
-- against a mutable worktree, without recording what was checked out.
ALTER TABLE card_verifications ADD COLUMN harvest_sha TEXT
    CHECK (harvest_sha IS NULL OR (length(harvest_sha) IN (40, 64)
        AND harvest_sha NOT GLOB '*[^0-9a-fA-F]*'));
