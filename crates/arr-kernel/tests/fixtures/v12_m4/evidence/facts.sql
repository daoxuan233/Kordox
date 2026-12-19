INSERT INTO verify_profiles (id,project_id,source,config_sha256,config_toml,created_at)
VALUES ('ci','p','repo_file',lower(hex(zeroblob(32))),'version = 1',1);
INSERT INTO card_verifications(id,task_card_id,attempt,verify_round,profile_id,check_id,state,excerpt,started_at)
VALUES ('hard','TC-01',1,1,'ci','memory.ast_grep','skipped','{"reason":"executor_unavailable"}',1),
       ('other','TC-01',2,1,'ci','memory.ast_grep','skipped','sandbox_unsupported',2);
INSERT INTO merge_queue_checks (id,queue_id,entry_id,integration_commit,suite,profile_id,check_id,state,exit_code,
                                duration_ms,log_sha256,log_bytes,sandbox_json,started_at,ended_at)
SELECT 'check','q','eTC-01',integration_commit,'profile','ci','unit','passed',0,27,
       lower(hex(zeroblob(32))),51,'{"fs":"strong","net":"deny_all"}',12,39
FROM merge_queue_batches WHERE id='b';
INSERT INTO merge_queue_checks (id,queue_id,entry_id,integration_commit,suite,check_id,state,started_at)
SELECT 'old','q','eTC-02',integration_commit,'profile','not-the-batch-tip','failed',1
FROM merge_queue_entries WHERE id='eTC-02';
INSERT INTO orchestration_steps (id,run_id,seq,phase,kind,role,round,task_card_id,state,created_at)
VALUES ('step','r1',1,'execution','r3_review','claude',1,'TC-01','done',1);
INSERT INTO review_rounds (id,run_id,gate,round,reviewer_role,reviewer_slot,reviewer_step_id,task_card_id,
                           verdict,points_json,created_at,decided_at)
VALUES ('round','r1','r3',1,'claude','reviewer','step','TC-01','pass',
        json_array(json_object('snapshotSha256',lower(hex(zeroblob(32))),'path','z.rs','lines',json('[[2,4]]'),
             'provider','local','verifiedCommand',json('true'),'evidenceRef','check')),2,3);
INSERT INTO harvest_findings (id,card_worktree_id,check_id,class,path,fingerprint,resolution,approval_audit_seq,created_at)
VALUES ('h','wTC-01','write_scope','risk','z.rs',lower(hex(zeroblob(32))),'accepted',(SELECT seq FROM approval_audit WHERE target_id='accept'),1),
       ('h2','wTC-01','ci_lockfile','risk','lock',lower(hex(zeroblob(32))),'accepted',(SELECT seq FROM approval_audit WHERE target_id='accept'),1),
       ('h3','wTC-02','write_scope','risk','main',lower(hex(zeroblob(32))),'open',NULL,1);
INSERT INTO contract_deltas (id,project_id,run_id,task_card_id,attempt,base_sha,harvest_sha,lang,path,symbol,
                             kind,change,after_sha256,coverage,created_at)
SELECT id,'p',run_id,task_card_id,attempt,base_sha,harvest_sha,'rust','lib.rs',task_card_id,
       'fn','added',lower(hex(zeroblob(32))),'full',1 FROM merge_queue_entries;
INSERT INTO contract_notices (id,delta_id,target_run_id,target_task_card_id,reason,status,created_at,updated_at)
VALUES ('notice','eTC-01','r2','TC-02','depends_on','pending',1,1);
INSERT INTO decisions (id,run_id,kind,state,title,context_json,options_json,task_card_id,choice,created_at,resolved_at)
VALUES ('accept','r1','harvest_findings','resolved','gate','{}','[]','TC-01','accept_findings',1,2);
