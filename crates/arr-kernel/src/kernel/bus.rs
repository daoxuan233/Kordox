use std::{
    collections::{hash_map::Entry, HashMap},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
};

use arr_kernel_api::{
    AppError, Channel, CommandBus, CommandHandler, Envelope, ErrorCode, EventBus, EventStream,
    EventSubscriber, KernelEvent, Tier, TopicPattern, TxScope,
};
use async_trait::async_trait;
use serde_json::Value;
use tokio::sync::mpsc;

const EVENT_STREAM_CAPACITY: usize = 64;
type Event = Envelope<KernelEvent>;
pub(super) type Subscription = (TopicPattern, Arc<dyn EventSubscriber>);

#[derive(Default)]
pub struct InMemoryEventBus {
    subscribers: Vec<Subscription>,
    state: Mutex<EventState>,
}

#[derive(Default)]
struct EventState {
    last_seq: u64,
    streams: Vec<(TopicPattern, mpsc::Sender<Event>)>,
}

impl InMemoryEventBus {
    pub(super) fn new(subscribers: Vec<Subscription>) -> Self {
        Self {
            subscribers,
            state: Mutex::default(),
        }
    }

    fn state(&self) -> MutexGuard<'_, EventState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn enqueue(&self, event: &mut Event) -> Result<u64, AppError> {
        let mut state = self.state();
        let seq = state
            .last_seq
            .checked_add(1)
            .ok_or_else(|| AppError::new(ErrorCode::InvalidArgument, "Event sequence exhausted"))?;
        state.streams.retain(|(_, sender)| !sender.is_closed());

        // Reserve every matching stream before enqueueing so overflow cannot cause partial fan-out.
        let mut permits = Vec::new();
        for (_, sender) in state
            .streams
            .iter()
            .filter(|(pattern, _)| pattern.matches(&event.topic))
        {
            match sender.try_reserve() {
                Ok(permit) => permits.push(permit),
                Err(mpsc::error::TrySendError::Closed(())) => {}
                Err(mpsc::error::TrySendError::Full(())) => {
                    let mut error = AppError::new(
                        ErrorCode::ProcessTimeout,
                        "Event stream is full; retry publication",
                    );
                    error.retryable = true;
                    return Err(error);
                }
            }
        }
        event.seq = Some(seq);
        for permit in permits {
            permit.send(event.clone());
        }
        state.last_seq = seq;
        Ok(seq)
    }
}

#[async_trait]
impl EventBus for InMemoryEventBus {
    /// No replay in M0. A failed callback is returned to the publisher after all callbacks are
    /// attempted. Streams may already have seen the event; retries require idempotent consumers.
    async fn publish(&self, mut e: Event) -> Result<u64, AppError> {
        let seq = self.enqueue(&mut e)?;
        let mut first_error = None;
        for (_, subscriber) in self
            .subscribers
            .iter()
            .filter(|(pattern, _)| pattern.matches(&e.topic))
        {
            if let Err(error) = subscriber.on_event(&e).await {
                first_error.get_or_insert(error);
            }
        }
        first_error.map_or(Ok(seq), Err)
    }

    fn subscribe(&self, topic: TopicPattern) -> EventStream {
        let (send, recv) = mpsc::channel(EVENT_STREAM_CAPACITY);
        self.state().streams.push((topic, send));
        recv
    }
}

/// Dispatch shell for local, unguarded T0 commands. Guarded writes require the approval pipeline.
#[derive(Default)]
pub struct InMemoryCommandBus {
    handlers: HashMap<&'static str, Arc<dyn CommandHandler>>,
}

impl InMemoryCommandBus {
    pub(super) fn register(
        &mut self,
        name: &'static str,
        handler: Arc<dyn CommandHandler>,
    ) -> Result<(), AppError> {
        match self.handlers.entry(name) {
            Entry::Vacant(entry) => {
                entry.insert(handler);
                Ok(())
            }
            Entry::Occupied(_) => Err(AppError::new(
                ErrorCode::InvalidArgument,
                format!("Command already registered: {name}"),
            )),
        }
    }
}

struct InMemoryScope;
impl TxScope for InMemoryScope {}

#[async_trait]
impl CommandBus for InMemoryCommandBus {
    async fn dispatch(&self, name: &str, cmd: Envelope<Value>) -> Result<Value, AppError> {
        let handler = self.handlers.get(name).ok_or_else(|| {
            AppError::new(ErrorCode::NotFound, format!("Unknown command: {name}"))
        })?;
        let action = handler.guarded_action(&cmd)?;
        if action.tier != Tier::T0
            || action.confirm.is_some()
            || action.external_approval_only
            || !matches!(cmd.actor.channel(), Channel::Desktop | Channel::System)
        {
            return Err(AppError::not_implemented("guarded command dispatch"));
        }
        handler.handle(cmd, &mut InMemoryScope).await
    }
}
