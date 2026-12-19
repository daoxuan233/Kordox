-- Loaded with FK enforcement into a database built from the frozen 0001..0006 migrations.
INSERT INTO projects (id, name, root_path, created_at) VALUES ('p', 'History', '/history', 1);
INSERT INTO sessions (id, project_id, title, status, created_at, updated_at)
VALUES ('s', 'p', 'Session', 'done', 1, 9);
INSERT INTO turns (id, session_id, seq, user_prompt, created_at) VALUES ('t', 's', 1, 'Build', 2);
INSERT INTO orchestration_runs (id, project_id, session_id, turn_id, state, route_mode,
                                execution_mode, review_json, aliases_revision, created_at, updated_at, ended_at)
VALUES ('run', 'p', 's', 't', 'completed', 'auto', 'sandbox', '{}', 'v1', 2, 9, 9);
INSERT INTO task_cards (id, run_id, card_key, seq, title, goal, write_scope_json, acceptance_json,
                        stage, r3_limit, created_at, updated_at)
VALUES ('card', 'run', 'TC-01', 1, 'Card', 'Goal', '["src"]', '[]', 'dispatched', 1, 3, 8);
INSERT INTO orchestration_steps (id, run_id, seq, phase, kind, role, state, created_at)
VALUES ('proposal', 'run', 1, 'planning', 'proposal', 'controller', 'done', 3),
       ('review', 'run', 2, 'planning', 'r1_review', 'gemini', 'done', 4),
       ('second', 'run', 3, 'planning', 'r1_review', 'codex', 'done', 5);
INSERT INTO decisions (id, run_id, kind, state, title, context_json, options_json, actor,
                       choice, created_at, resolved_at)
VALUES ('auto', 'run', 'plan_invalid', 'resolved', 'Retry', '"context"', '[]', 'system', 'replan', 4, 5),
       ('manual', 'run', 'step_failure', 'resolved', 'Stop', '"context"', '[]', 'user', 'stop', 6, 7);
INSERT INTO review_rounds (id, run_id, gate, round, reviewer_role, reviewer_step_id, subject_step_id,
                           task_card_id, verdict, points_json, authorized_by_decision_id, created_at, decided_at)
VALUES ('round', 'run', 'r1', 1, 'gemini', 'review', 'proposal', 'card', 'pass', '["ok"]', 'auto', 5, 6);
INSERT INTO project_worktrees (run_id, branch, base_sha, created_at)
VALUES ('run', 'history', '1111111111111111111111111111111111111111', 3);
INSERT INTO sandbox_merges (id, run_id, task_card_id, attempt, target_worktree_id,
                            target_path, merged_files_json, commit_sha, created_at)
VALUES ('old', 'run', 'card', 1, 'run', '/target', '["src/lib.rs"]',
        '2222222222222222222222222222222222222222', 8);

INSERT INTO devices (id, display_name, os, arch, transport_kind, endpoint_json, pubkey, enabled, last_seen_at)
VALUES ('local', 'Local', 'windows', 'x86_64', 'local', '{"kind":"local"}', NULL, 1, 1),
       ('ssh', 'SSH', 'macos', 'aarch64', 'ssh', '{"kind":"ssh","target":"host","mode":"asnode"}', NULL, 1, 2),
       ('lan', 'LAN', 'linux', 'x86_64', 'lan', '{"kind":"lan","address":"127.0.0.1:3333"}', 'lan-key', 1, 3),
       ('retired', 'Old', 'macos', 'aarch64', 'sync-console', '{"kind":"sync-console","node":"old"}', 'old-key', 0, 4),
       ('unused', 'No probes', 'linux', 'x86_64', 'sync-console', '{"kind":"sync-console"}', NULL, 1, NULL);
INSERT INTO device_executors (device_id, driver_id, resolved_path, version, models_json, last_probed_at)
VALUES ('ssh', 'codex', '/bin/codex', '1.0', '{"models":["m1"],"providers":["p1"]}', 4),
       ('retired', 'codex', '/old/codex', '0.1', '{"models":["m0"],"providers":[]}', 3),
       ('retired', 'gemini', NULL, NULL, '[]', NULL);
