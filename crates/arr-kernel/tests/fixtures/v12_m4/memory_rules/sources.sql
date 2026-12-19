INSERT INTO orchestration_steps(id,run_id,seq,phase,kind,role,round,task_card_id,state,created_at)
VALUES ('step','r1',1,'execution','r3_review','claude',1,'TC-01','done',1);
INSERT INTO review_rounds(id,run_id,gate,round,reviewer_role,reviewer_slot,reviewer_step_id,task_card_id,
                          verdict,points_json,created_at,decided_at)
VALUES ('round','r1','r3',1,'claude','reviewer','step','TC-01','pass',
        '["[R-ABCD] twice [R-ABCD]"]',1,8640000000);
INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,choice,note,actor,created_at,resolved_at)
VALUES ('new','r1','step_failure','resolved','Review','{}','[]','stop','[R-ABCD] R-BCDE','user',1,8035200000),
       ('old','r1','step_failure','resolved','Review','{}','[]','stop','[R-ABCD]','user',1,8035199999);
INSERT INTO verify_profiles(id,project_id,source,config_sha256,config_toml,created_at)
VALUES ('ci','p','repo_file',lower(hex(zeroblob(32))),'version = 1',1);
INSERT INTO card_verifications(id,task_card_id,attempt,verify_round,profile_id,check_id,state,excerpt,started_at)
VALUES ('hard','TC-01',1,1,'ci','memory.ast_grep','failed',
        '{"schema":"kordox.ast-grep-matches/1","matches":[{"ruleId":"R-BCDE","path":"src/a","line":1},{"ruleId":"R-BCDE","path":"src/a","line":1},{"ruleId":"R-BCDE","path":"src/a","line":2}]}',8640000000),
       ('bad','TC-01',2,1,'ci','memory.ast_grep','failed','not JSON',8640000000),
       ('unit','TC-01',1,1,'ci','unit','failed','<testcase name="tests/retry.rs"><failure/></testcase>',8640000000),
       ('pass','TC-01',2,1,'ci','unit','passed','tests/retry.rs',8640000000);
INSERT INTO merge_queues(id,project_id,target_key,target_path,base_commit,state,created_at,updated_at)
VALUES ('q','p','root','root',hex(zeroblob(20)),'active',1,2);
INSERT INTO merge_queue_entries(id,queue_id,seq,run_id,task_card_id,attempt,card_worktree_id,
        base_sha,harvest_sha,contract_epoch,source,state,created_at,updated_at)
VALUES ('e','q',1,'r1','TC-01',1,'wTC-01',hex(zeroblob(20)),hex(zeroblob(20)),0,'card','queued',1,2);
INSERT INTO merge_queue_checks(id,queue_id,entry_id,integration_commit,suite,check_id,state,excerpt,started_at)
VALUES ('unit','q','e',hex(zeroblob(20)),'profile','unit','failed','tests\retry.rs tests/retry.rs',8640000000);
