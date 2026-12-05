pub use arr_core::ipc::events::*;

use arr_core::runs::RunEvent;
use tauri::{AppHandle, Emitter};

pub(crate) fn publish_run(app: &AppHandle, event: RunEvent) {
    let result = match event {
        RunEvent::Span(data) => app.emit(RUN_SPAN, EventEnvelope::new(data)),
        RunEvent::Agent(data) => app.emit(RUN_AGENT_EVENT, EventEnvelope::new(data)),
        RunEvent::Transcript(data) => app.emit(RUN_TRANSCRIPT_TICK, EventEnvelope::new(data)),
        RunEvent::Session(data) => app.emit(SESSION_CHANGED, EventEnvelope::new(data)),
        RunEvent::Error(data) => app.emit(APP_ERROR, EventEnvelope::new(data)),
    };
    if result.is_err() {
        tracing::warn!("Could not publish run update");
    }
}
