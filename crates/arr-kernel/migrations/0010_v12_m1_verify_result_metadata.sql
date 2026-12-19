-- Keep 0008 immutable. Historical rows have no recorded level or artifact reference.
ALTER TABLE card_verifications ADD COLUMN level TEXT
    CHECK (level IS NULL OR level IN ('fmt', 'lint', 'unit', 'integration', 'custom'));
ALTER TABLE card_verifications ADD COLUMN full_artifact_id TEXT
    REFERENCES artifacts(id) ON DELETE SET NULL;
