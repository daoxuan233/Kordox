#[path = "../merge_queue/database.rs"]
mod database;

use std::{sync::Arc, time::Duration};

use arr_kernel::{
    clock::now_utc_ms,
    companion::outbox::spawn_outbox_projector,
    kernel::KernelBuilder,
    orchestrator::events::KernelEventSink,
    runs::RunService,
    storage::{repo::evidence::EvidenceIndex, Storage},
};
use arr_kernel_api::{EventBus, EventStream, KernelEvent, TopicPattern};
pub use database::TestResult;
use rusqlite::{params, Connection};

pub struct Fixture {
    pub db: Storage,
    pub sql: Connection,
    pub sink: KernelEventSink,
    pub runs: RunService,
    events: EventStream,
    projector: tokio::task::JoinHandle<()>,
    _dir: tempfile::TempDir,
}

impl Fixture {
    pub fn new() -> TestResult<Self> {
        let dir = tempfile::tempdir()?;
        let (paths, db, sql) = database::database(dir.path(), dir.path())?;
        let base = "a".repeat(40);
        let tip = "b".repeat(40);
        for (run, card, sha) in [("r1", "TC-01", "c"), ("r2", "TC-02", "d")] {
            database::card(&sql, run, card, &[], &base, &sha.repeat(40))?;
        }
        sql.execute("INSERT INTO merge_queues(id,project_id,target_key,target_path,base_commit,state,created_at,updated_at)
                     VALUES('q','p','root','root',?1,'closed',1,2)",[&base])?;
        sql.execute("INSERT INTO merge_queue_batches(id,queue_id,first_seq,last_seq,base_commit,integration_commit,
                     batch_digest,files_json,state,created_at) VALUES('b','q',1,3,?1,?2,?3,'[]','ready',10)",
                     params![base,tip,"0".repeat(64)])?;
        // Admission and integration orders disagree: the anchor is r2, not r1.
        sql.execute("INSERT INTO merge_queue_entries(id,queue_id,seq,run_id,task_card_id,attempt,card_worktree_id,
                     base_sha,harvest_sha,integration_commit,integration_pos,contract_epoch,source,state,batch_id,created_at,updated_at)
                     SELECT 'e'||task_card_id,'q',CASE run_id WHEN 'r1' THEN 1 ELSE 3 END,run_id,task_card_id,
                     attempt,id,base_sha,harvest_sha,CASE run_id WHEN 'r1' THEN ?1 ELSE ?2 END,
                     CASE run_id WHEN 'r1' THEN 2 ELSE 1 END,0,'card','batched','b',1,2 FROM card_worktrees",
                     params![tip,"e".repeat(40)])?;
        let kernel = KernelBuilder::new(db.clone()).build()?;
        let runs = RunService::new(&paths, |_| {}).with_kernel(&kernel);
        let events = kernel.events().subscribe(TopicPattern::new("*"));
        let projector = spawn_outbox_projector(kernel.events(), db.clone(), Arc::new(now_utc_ms));
        let kernel = Arc::new(tokio::sync::Mutex::new(kernel));
        let sink = KernelEventSink::new(tokio::runtime::Handle::current(), move |request| {
            let kernel = kernel.clone();
            async move { request.dispatch(kernel.lock().await.events()).await }
        });
        Ok(Self {
            db,
            sql,
            sink,
            runs,
            events,
            projector,
            _dir: dir,
        })
    }

    pub async fn seal(&self) -> TestResult<EvidenceIndex> {
        self.db
            .seal_evidence("b", &self.runs, &self.sink)
            .await?
            .ok_or_else(|| "not sealed".into())
    }

    pub fn counts(&self) -> rusqlite::Result<[i64; 4]> {
        self.sql.query_row(
            "SELECT (SELECT count(*) FROM run_events),(SELECT count(*) FROM run_event_blobs),
                    (SELECT count(*) FROM evidence_bundles),(SELECT count(*) FROM companion_outbox)",
            [], |row| Ok([row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?]))
    }

    pub async fn finish(mut self) -> TestResult<Vec<KernelEvent>> {
        drop(self.sink);
        tokio::time::timeout(Duration::from_secs(5), self.projector).await??;
        let mut events = Vec::new();
        while let Some(event) = self.events.recv().await {
            events.push(event.payload);
        }
        assert_eq!(
            self.sql
                .query_row("SELECT count(*) FROM companion_outbox", [], |r| r
                    .get::<_, i64>(0))?,
            0
        );
        Ok(events)
    }
}
