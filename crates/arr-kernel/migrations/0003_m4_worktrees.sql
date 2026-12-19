ALTER TABLE orchestration_runs ADD COLUMN write_isolation TEXT NOT NULL DEFAULT 'write_lock'
    CHECK (write_isolation IN ('write_lock', 'git_worktree'));

-- NULL means the archive predates authenticated seed manifests.
ALTER TABLE sandbox_outputs ADD COLUMN seed_manifest_sha256 TEXT
    CHECK (seed_manifest_sha256 IS NULL OR length(seed_manifest_sha256) = 64);

CREATE TABLE project_worktrees (
    run_id       TEXT PRIMARY KEY REFERENCES orchestration_runs(id),
    branch       TEXT NOT NULL UNIQUE,
    base_sha     TEXT NOT NULL CHECK (length(base_sha) IN (40, 64)),
    created_at   INTEGER NOT NULL,
    discarded_at INTEGER
);

CREATE TABLE sandbox_merges (
    id                 TEXT PRIMARY KEY,
    run_id             TEXT NOT NULL REFERENCES orchestration_runs(id),
    task_card_id       TEXT NOT NULL REFERENCES task_cards(id),
    attempt            INTEGER NOT NULL CHECK (attempt >= 1),
    target_worktree_id TEXT REFERENCES project_worktrees(run_id),
    target_path        TEXT NOT NULL,
    merged_files_json  TEXT NOT NULL CHECK (json_valid(merged_files_json)),
    commit_sha         TEXT,
    created_at         INTEGER NOT NULL
);

CREATE INDEX idx_sandbox_merges_card ON sandbox_merges(task_card_id, attempt);
