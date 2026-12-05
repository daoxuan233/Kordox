mod prompt;
mod pump;
mod scheduling;
mod service;
mod temp;

pub(crate) use service::QueuedStep;
pub use service::{StepOutcome, StepSpawn, StepStarted};

use crate::{
    error::{AppError, ErrorCode},
    ipc::{
        dto::{SessionSummary, SpanView},
        events::{AgentEventPayload, TranscriptTickPayload},
    },
    paths::AppPaths,
    sandbox::FilesystemSandboxStore,
    storage::{
        repo::spans::{SpanCompletion, SpanUsage},
        Storage,
    },
};
use std::{path::PathBuf, sync::Arc, time::Duration};

pub enum RunEvent {
    Span(Box<SpanView>),
    Agent(AgentEventPayload),
    Transcript(TranscriptTickPayload),
    Session(SessionSummary),
    Error(AppError),
}

#[derive(Clone)]
pub struct RunService {
    base: PathBuf,
    sandbox_base: PathBuf,
    pub(crate) db_path: PathBuf,
    pub(crate) data_dir: PathBuf,
    sandbox: Arc<FilesystemSandboxStore>,
    emit: Arc<dyn Fn(RunEvent) + Send + Sync>,
    scheduler: Arc<scheduling::Scheduler>,
    idle_timeout: Duration,
}

impl RunService {
    pub(crate) fn step_prompt_overhead(refs: &[String], suffix: Option<&str>) -> usize {
        prompt::request_text("", refs, suffix).len()
    }
    pub fn new(paths: &AppPaths, emit: impl Fn(RunEvent) + Send + Sync + 'static) -> Self {
        Self {
            base: paths.temp_dir.clone(),
            sandbox_base: paths.sandbox_work_dir.clone(),
            db_path: paths.db_path.clone(),
            data_dir: paths.data_dir.clone(),
            sandbox: Arc::new(FilesystemSandboxStore::new(paths)),
            emit: Arc::new(emit),
            scheduler: Arc::default(),
            // Alias v2 configures the total deadline only. Leave room for
            // silent tools and bridge calls before declaring the stream idle.
            idle_timeout: Duration::from_secs(15 * 60),
        }
    }

    /// Set the maximum time without runner output (independent of the heartbeat).
    pub fn with_idle_timeout(mut self, limit: Duration) -> Self {
        self.idle_timeout = limit;
        self
    }

    pub fn init(paths: &AppPaths, emit: impl Fn(RunEvent) + Send + Sync + 'static) -> Self {
        for base in [&paths.temp_dir, &paths.sandbox_work_dir] {
            if let Err(error) = temp::sweep(base) {
                tracing::warn!(code = ?error.code, "Cannot sweep span workspaces");
            }
        }
        Self::new(paths, emit)
    }

    async fn publish(&self, db: &Storage, span: SpanView) -> Result<(), AppError> {
        let session_id = span.session_id.clone();
        (self.emit)(RunEvent::Span(Box::new(span)));
        let session = db
            .get_session(&session_id)
            .await?
            .ok_or_else(|| AppError::new(ErrorCode::NotFound, "Session disappeared"))?;
        (self.emit)(RunEvent::Session(session.summary));
        Ok(())
    }

    async fn finish(
        &self,
        db: &Storage,
        span: &str,
        completion: SpanCompletion,
        stdout_sha256: [u8; 32],
        usage: Option<SpanUsage>,
    ) -> Result<SpanView, AppError> {
        let record = db
            .complete_span(span, completion, stdout_sha256, usage)
            .await?;
        if let Err(err) = self.publish(db, record.view.clone()).await {
            (self.emit)(RunEvent::Error(err));
        }
        Ok(record.view)
    }
}
