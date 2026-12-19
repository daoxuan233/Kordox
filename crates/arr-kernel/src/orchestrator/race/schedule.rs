use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex, OnceLock, RwLock,
    },
    time::Duration,
};

use arr_kernel_api::{
    companion::{KeepAwake, KeepAwakeGuard},
    ActorContext, TestOnly,
};
use jiff::{civil::Date, tz::TimeZone, Timestamp, ToSpan};
use tokio::{
    sync::Notify,
    time::{sleep_until, Instant},
};

use super::{invalid, start_race_as, LaunchOptions, OrchestratorEngine, RaceSchedulePins};
use crate::{
    aliases::model::AliasConfig,
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    ipc::dto::{
        OrchCancelReq, RaceScheduleConsentReq, RaceScheduleFiresReq, RaceScheduleFiresRes,
        RaceScheduleSetStateReq, RaceScheduleUpsertReq, RaceScheduleView,
    },
    orchestrator::events::start_run_id,
    storage::repo::race::{self as repo, Claim},
};

pub(crate) const MIN_REMAINING: i64 = 30 * 60_000;
pub(crate) const ENDED: &str = "race_window_ended";
pub(crate) type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

#[derive(Default)]
pub(crate) struct Scheduler {
    clock: OnceLock<Clock>,
    awake: OnceLock<Arc<dyn KeepAwake>>,
    available: OnceLock<Arc<dyn Fn() -> bool + Send + Sync>>,
    unavailable: AtomicBool,
    notify: Notify,
    started: AtomicBool,
    tick: tokio::sync::Mutex<()>,
}

impl Scheduler {
    pub fn clock(&self) -> Clock {
        self.clock.get_or_init(|| Arc::new(now_utc_ms)).clone()
    }
    fn now(&self) -> i64 {
        (self.clock())()
    }
    fn view(&self, mut s: RaceScheduleView) -> RaceScheduleView {
        if self.awake.get().is_some() && !self.unavailable.load(Ordering::Acquire) {
            s.keep_awake = "available".into();
        }
        s
    }
}

pub(crate) struct Window {
    pub key: String,
    pub due: i64,
    pub end: i64,
}

fn zone_error(_: jiff::Error) -> AppError {
    invalid("timeZone")
}

fn window(s: &RaceScheduleView, day: Date, zone: &TimeZone) -> Result<Window, AppError> {
    let start = s.window_start_min;
    let end = s.window_end_min;
    // Jiff's compatible disambiguation advances gaps and selects the earlier fold.
    // Only the start's civil date identifies a fire, even on a 25-hour day.
    let instant = |minute: u16| -> Result<i64, AppError> {
        let day = if minute < start {
            day.tomorrow().map_err(zone_error)?
        } else {
            day
        };
        Ok(day
            .at((minute / 60) as i8, (minute % 60) as i8, 0, 0)
            .to_zoned(zone.clone())
            .map_err(zone_error)?
            .timestamp()
            .as_millisecond())
    };
    let mut due = instant(start)?;
    let until = instant(end)?;
    for refresh in &s.refresh {
        let t = instant(refresh.minute)?;
        if t < until {
            due = due.max(t)
        }
    }
    Ok(Window {
        key: day.to_string(),
        due,
        end: until,
    })
}

pub(crate) fn window_for_key(s: &RaceScheduleView, key: &str) -> Result<Window, AppError> {
    let date = key.parse().map_err(zone_error)?;
    window(s, date, &TimeZone::get(&s.time_zone).map_err(zone_error)?)
}

pub(crate) fn windows(s: &RaceScheduleView, now: i64) -> Result<Vec<Window>, AppError> {
    let zone = TimeZone::get(&s.time_zone).map_err(zone_error)?;
    let today = Timestamp::from_millisecond(now)
        .map_err(zone_error)?
        .to_zoned(zone.clone())
        .date();
    let mut result = Vec::new();
    for offset in -8..=8 {
        let day = today.checked_add(offset.days()).map_err(zone_error)?;
        if s.days_mask & (1 << day.weekday().to_monday_zero_offset()) != 0 {
            result.push(window(s, day, &zone)?)
        }
    }
    Ok(result)
}

// The actor owns the registration through worker cleanup. The final launch
// check must not await another DB read between admission and runner::invoke.
static WINDOWS: LazyLock<RwLock<HashMap<String, Arc<Deadline>>>> = LazyLock::new(Default::default);
struct Deadline {
    scheduler: Arc<Scheduler>,
    end: i64,
    closed: AtomicBool,
}

pub(crate) struct RunWindow {
    turn: String,
    deadline: Arc<Deadline>,
    _awake: Mutex<Option<Box<dyn KeepAwakeGuard>>>,
}

impl RunWindow {
    pub fn track_span(&self, id: &str) -> SpanWindow {
        WINDOWS
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id.to_owned(), self.deadline.clone());
        SpanWindow(id.to_owned())
    }

    pub fn new(scheduler: Arc<Scheduler>, turn: String, pins: RaceSchedulePins) -> Self {
        let end = pins.window_end_ms;
        let guard = scheduler
            .awake
            .get()
            .filter(|_| scheduler.now() < end)
            .map(|a| a.hold("Scheduled race"));
        if guard.is_some() {
            scheduler.unavailable.store(
                scheduler.available.get().is_some_and(|f| !f()),
                Ordering::Release,
            );
        }
        let deadline = Arc::new(Deadline {
            scheduler,
            end,
            closed: AtomicBool::new(false),
        });
        WINDOWS
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(turn.clone(), deadline.clone());
        Self {
            turn,
            deadline,
            _awake: Mutex::new(guard),
        }
    }

    pub fn expired(&self) -> bool {
        self.deadline.expired(self.deadline.end)
    }
}

pub(crate) struct SpanWindow(String);
impl Drop for SpanWindow {
    fn drop(&mut self) {
        WINDOWS
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0);
    }
}

impl Drop for RunWindow {
    fn drop(&mut self) {
        WINDOWS
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.turn);
    }
}

impl Deadline {
    fn expired(&self, end: i64) -> bool {
        if self.closed.load(Ordering::Acquire) {
            return true;
        }
        if self.scheduler.now() < end.min(self.end) {
            return false;
        }
        self.closed.store(true, Ordering::Release);
        self.scheduler.notify.notify_one();
        true
    }
}

pub(crate) fn expired(turn: &str, persisted_end: Option<i64>) -> bool {
    let deadline = WINDOWS
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .get(turn)
        .cloned();
    match deadline {
        Some(d) => d.expired(persisted_end.unwrap_or(d.end)),
        None => persisted_end.is_some_and(|end| now_utc_ms() >= end),
    }
}

impl OrchestratorEngine {
    pub fn with_keep_awake(self, awake: Arc<dyn KeepAwake>) -> Self {
        let _ = self.services.race_scheduler.awake.set(awake);
        self
    }

    pub fn with_keep_awake_status(
        self,
        available: impl Fn() -> bool + Send + Sync + 'static,
    ) -> Self {
        let _ = self
            .services
            .race_scheduler
            .available
            .set(Arc::new(available));
        self
    }

    #[doc(hidden)]
    pub fn with_race_clock(
        self,
        _: TestOnly,
        clock: impl Fn() -> i64 + Send + Sync + 'static,
    ) -> Self {
        let _ = self.services.race_scheduler.clock.set(Arc::new(clock));
        self
    }

    pub async fn race_schedule_list(
        &self,
        project: String,
    ) -> Result<Vec<RaceScheduleView>, AppError> {
        if project.trim().is_empty() {
            return Err(invalid("projectId"));
        }
        let schedules = self
            .services
            .db
            .read(move |c| repo::list(c, Some(&project)))
            .await?;
        Ok(schedules
            .into_iter()
            .map(|s| self.services.race_scheduler.view(s))
            .collect())
    }

    pub async fn race_schedule_upsert(
        &self,
        req: RaceScheduleUpsertReq,
    ) -> Result<RaceScheduleView, AppError> {
        let scheduler = &self.services.race_scheduler;
        let clock = scheduler.clock();
        let s = repo::write(&self.services.db, move |tx| repo::upsert(tx, req, clock())).await?;
        scheduler.notify.notify_one();
        Ok(scheduler.view(s))
    }

    pub async fn race_consent_preview(
        &self,
        req: &RaceScheduleConsentReq,
    ) -> Result<RaceScheduleView, AppError> {
        let id = req.id.clone();
        let s = self.services.db.read(move |c| repo::get(c, &id)).await?;
        if req.expected_digest != s.schedule_digest {
            return Err(AppError::new(
                ErrorCode::ConfirmDigestMismatch,
                "expectedDigest does not match scheduleDigest",
            ));
        }
        Ok(s)
    }

    pub async fn race_schedule_consent(
        &self,
        req: RaceScheduleConsentReq,
    ) -> Result<RaceScheduleView, AppError> {
        self.change_schedule(req.id, "active".into(), Some(req.expected_digest))
            .await
    }

    pub async fn race_schedule_set_state(
        &self,
        req: RaceScheduleSetStateReq,
    ) -> Result<RaceScheduleView, AppError> {
        self.change_schedule(req.id, req.state, None).await
    }

    async fn change_schedule(
        &self,
        id: String,
        state: String,
        digest: Option<String>,
    ) -> Result<RaceScheduleView, AppError> {
        let scheduler = &self.services.race_scheduler;
        let clock = scheduler.clock();
        let s = repo::write(&self.services.db, move |tx| {
            repo::change(tx, &id, &state, digest.as_deref(), clock())
        })
        .await?;
        scheduler.notify.notify_one();
        Ok(scheduler.view(s))
    }

    pub async fn race_schedule_fires(
        &self,
        req: RaceScheduleFiresReq,
    ) -> Result<RaceScheduleFiresRes, AppError> {
        self.services.db.read(move |c| repo::fires(c, req)).await
    }

    pub fn start_race_scheduler(self: &Arc<Self>) {
        let scheduler = self.services.race_scheduler.clone();
        if scheduler.started.swap(true, Ordering::AcqRel) {
            return;
        }
        super::judge::register(self);
        let weak = Arc::downgrade(self);
        let mut shutdown = self.services.shutdown.subscribe();
        tokio::spawn(async move {
            while !*shutdown.borrow_and_update() {
                let Some(engine) = weak.upgrade() else { break };
                let next = match engine.race_tick(None).await {
                    Ok(next) => next,
                    Err(e) => {
                        tracing::warn!(code=?e.code,"Race scheduler tick failed");
                        scheduler.now() + 60_000
                    }
                };
                drop(engine);
                // Re-sample wall time even when the monotonic timer didn't
                // advance during sleep, or a clock correction moved the window.
                let delay = (next - scheduler.now()).clamp(1, 60_000);
                tokio::select! {
                    _=sleep_until(Instant::now()+Duration::from_millis(delay as u64))=>{},
                    _=scheduler.notify.notified()=>{},
                    _=shutdown.changed()=>break,
                }
            }
        });
    }

    #[doc(hidden)]
    pub async fn race_tick_for_test(
        &self,
        _: TestOnly,
        config: Arc<AliasConfig>,
    ) -> Result<(), AppError> {
        self.race_tick(Some(config)).await.map(|_| ())
    }

    async fn race_tick(&self, config: Option<Arc<AliasConfig>>) -> Result<i64, AppError> {
        let scheduler = &self.services.race_scheduler;
        let _guard = scheduler.tick.lock().await;
        let now = scheduler.now();
        let db = &self.services.db;
        super::reconcile_tick(db, now);
        let mut next = now + 60_000;
        self.expire_runs(&mut next).await?;
        for s in db.read(|c| repo::list(c, None)).await? {
            let windows = windows(&s, now)?;
            let due = repo::write(db, move |tx| {
                repo::plan(tx, &s, windows, now)?;
                Ok(repo::get(tx, &s.id)?.next_fire_at)
            })
            .await?;
            if let Some(due) = due.filter(|t| *t > now) {
                next = next.min(due)
            }
        }
        let claims = db.read(repo::claims).await?;
        if !claims.is_empty() {
            for claim in claims {
                if let Err(e) = self.fire(claim, config.clone()).await {
                    tracing::warn!(code=?e.code,"Race claim remains pending");
                }
            }
            self.expire_runs(&mut next).await?;
        }
        Ok(next)
    }

    async fn expire_runs(&self, next: &mut i64) -> Result<(), AppError> {
        for run in self.services.db.read(repo::running).await? {
            if self.services.race_scheduler.now() < run.end && !expired(&run.turn, None) {
                *next = (*next).min(run.end);
            } else if let Err(e) = self
                .cancel_expected_as(
                    ActorContext::system(),
                    Some(run.state),
                    OrchCancelReq {
                        run_id: run.id,
                        reason: Some(ENDED.into()),
                    },
                )
                .await
            {
                tracing::warn!(code=?e.code,"Race window cancellation pending");
            }
        }
        Ok(())
    }

    async fn fire(&self, claim: Claim, config: Option<Arc<AliasConfig>>) -> Result<(), AppError> {
        let key = claim.request_id();
        let actor = ActorContext::system().fill_request_id(key.clone());
        let run = start_run_id(&actor, &key);
        let db = &self.services.db;
        let clock = self.services.race_scheduler.clock();
        let preflight = repo::write(db, move |tx| {
            let now = clock();
            if repo::settle(tx, &claim, &run, now, None)? {
                return Ok(None);
            }
            let s = repo::get(tx, &claim.id)?;
            if s.state != "active"
                || s.schedule_digest != claim.digest
                || s.consented_digest.as_ref() != Some(&claim.digest)
            {
                repo::settle(tx, &claim, &run, now, Some("skipped_consent"))?;
                return Ok(None);
            }
            let w = window_for_key(&s, &claim.key)?;
            if now < w.due || now >= w.end - MIN_REMAINING {
                repo::settle(tx, &claim, &run, now, Some("missed"))?;
                return Ok(None);
            }
            let pins = RaceSchedulePins {
                schedule_id: s.id,
                window_end_ms: w.end,
                consent_audit_seq: s
                    .consent_audit_seq
                    .ok_or_else(|| invalid("consentAuditSeq"))?,
            };
            let mut spec = s.spec;
            spec.budget = s.budget;
            Ok(Some((claim, run, spec, pins)))
        })
        .await?;
        let Some((claim, run, spec, pins)) = preflight else {
            return Ok(());
        };
        let config = match config {
            Some(c) => c,
            None => self
                .services
                .options()
                .aliases
                .ok_or_else(|| AppError::new(ErrorCode::ConfigNotFound, "Missing aliases"))?
                .config()?,
        };
        let clock = self.services.race_scheduler.clock();
        let end = pins.window_end_ms;
        let result = start_race_as(
            &actor,
            spec,
            LaunchOptions {
                engine: self,
                config,
                dispatch_gate: None,
                schedule: Some(pins),
                fresh_project: None,
            },
        )
        .await;
        let stale = result
            .as_ref()
            .is_err_and(|e| e.code == ErrorCode::RunStateStale);
        let fired = repo::write(db, move |tx| {
            let now = clock();
            let fallback = if now >= end - MIN_REMAINING {
                Some("missed")
            } else if stale {
                Some("skipped_consent")
            } else {
                None
            };
            repo::settle(tx, &claim, &run, now, fallback)
        })
        .await?;
        if !fired && !stale {
            result?;
        }
        Ok(())
    }
}
