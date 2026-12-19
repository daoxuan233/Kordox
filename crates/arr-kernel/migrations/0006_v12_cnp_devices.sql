CREATE TABLE devices (
    id TEXT PRIMARY KEY NOT NULL,
    display_name TEXT NOT NULL,
    os TEXT NOT NULL CHECK (os IN ('windows', 'macos', 'linux')),
    arch TEXT NOT NULL,
    transport_kind TEXT NOT NULL CHECK (transport_kind IN ('local', 'ssh', 'lan', 'sync-console')),
    endpoint_json TEXT NOT NULL CHECK (json_valid(endpoint_json)),
    pubkey TEXT,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    last_seen_at INTEGER
);

CREATE TABLE device_executors (
    device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    driver_id TEXT NOT NULL,
    resolved_path TEXT,
    version TEXT,
    models_json TEXT NOT NULL CHECK (json_valid(models_json)),
    last_probed_at INTEGER,
    PRIMARY KEY (device_id, driver_id)
);

CREATE INDEX devices_transport ON devices(transport_kind, enabled);

CREATE TABLE cnp_tasks (
    id TEXT PRIMARY KEY NOT NULL,
    record_json TEXT NOT NULL CHECK (json_valid(record_json))
);
