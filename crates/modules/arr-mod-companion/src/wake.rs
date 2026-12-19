use std::{
    fmt,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Condvar, Mutex,
    },
    thread::{self, JoinHandle},
};

use arr_kernel_api::companion::{KeepAwake, KeepAwakeGuard, TransportErrorKind};

/// Holds one native sleep inhibitor for as long as any returned guard needs it.
#[derive(Default)]
pub struct SystemKeepAwake {
    shared: Arc<Shared>,
}

impl fmt::Debug for SystemKeepAwake {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SystemKeepAwake")
            .field("active", &self.is_active())
            .finish()
    }
}

impl SystemKeepAwake {
    /// Whether a native inhibitor is currently held. False on unsupported platforms.
    pub fn is_active(&self) -> bool {
        self.shared.active.load(Ordering::Acquire)
    }

    fn hold_with<T: 'static>(
        &self,
        create: impl FnOnce() -> Option<T> + Send + 'static,
    ) -> Box<dyn KeepAwakeGuard> {
        let shared = &self.shared;
        let mut phase = shared.phase.lock().unwrap();
        loop {
            match &mut *phase {
                Phase::Running { guards, .. } => {
                    *guards += 1;
                    return Box::new(Guard(Some(shared.clone())));
                }
                Phase::Transition => phase = shared.changed.wait(phase).unwrap(),
                Phase::Idle => {
                    *phase = Phase::Transition;
                    break;
                }
            }
        }
        drop(phase);

        let owner = Owner::start(shared.clone(), create);
        let acquired = owner.is_some();
        shared.set_phase(match owner {
            Some(owner) => Phase::Running { guards: 1, owner },
            None => Phase::Idle,
        });
        if !acquired {
            tracing::debug!(kind = ?TransportErrorKind::Unavailable, "system sleep inhibition unavailable");
        }
        Box::new(Guard(acquired.then(|| shared.clone())))
    }
}

impl KeepAwake for SystemKeepAwake {
    fn hold(&self, reason: &'static str) -> Box<dyn KeepAwakeGuard> {
        #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
        {
            self.hold_with(move || {
                keepawake::Builder::default()
                    .app_name("Kordox")
                    .reason(reason)
                    .idle(true)
                    .sleep(true)
                    .create()
                    .ok()
            })
        }
        #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
        {
            let _ = reason;
            self.hold_with(|| None::<()>)
        }
    }
}

#[derive(Default)]
struct Shared {
    phase: Mutex<Phase>,
    changed: Condvar,
    active: AtomicBool,
}

impl Shared {
    fn set_phase(&self, phase: Phase) {
        *self.phase.lock().unwrap() = phase;
        self.changed.notify_all();
    }
}

#[derive(Default)]
enum Phase {
    #[default]
    Idle,
    Transition,
    Running {
        guards: usize,
        owner: Owner,
    },
}

struct Owner {
    stop: mpsc::Sender<()>,
    thread: JoinHandle<()>,
}

impl Owner {
    fn start<T: 'static>(
        shared: Arc<Shared>,
        create: impl FnOnce() -> Option<T> + Send + 'static,
    ) -> Option<Self> {
        let (stop, stopped) = mpsc::channel();
        let (ready, started) = mpsc::sync_channel(0);
        let thread = thread::Builder::new()
            .name("companion-keep-awake".into())
            .spawn(move || {
                // The native value never leaves this thread (Windows restores
                // the execution state of the calling thread on Drop).
                let inactive = InactiveOnDrop(&shared.active);
                if let Some(native) = create() {
                    shared.active.store(true, Ordering::Release);
                    if ready.send(()).is_ok() {
                        let _ = stopped.recv();
                    }
                    drop(native);
                }
                drop(inactive);
            })
            .ok()?;
        if started.recv().is_ok() {
            Some(Self { stop, thread })
        } else {
            let _ = thread.join();
            None
        }
    }

    fn stop(self) {
        drop(self.stop);
        let _ = self.thread.join();
    }
}

struct InactiveOnDrop<'a>(&'a AtomicBool);

impl Drop for InactiveOnDrop<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct Guard(Option<Arc<Shared>>);

impl KeepAwakeGuard for Guard {}

impl Drop for Guard {
    fn drop(&mut self) {
        let Some(shared) = &self.0 else { return };
        let mut phase = shared.phase.lock().unwrap();
        let Phase::Running { guards, .. } = &mut *phase else {
            unreachable!("a live guard has an owner");
        };
        *guards -= 1;
        if *guards == 0 {
            let Phase::Running { owner, .. } = std::mem::replace(&mut *phase, Phase::Transition)
            else {
                unreachable!();
            };
            drop(phase);
            owner.stop();
            shared.set_phase(Phase::Idle);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn last_guard_releases_on_native_owner_thread() {
        struct Native(mpsc::Sender<thread::ThreadId>);
        impl Drop for Native {
            fn drop(&mut self) {
                self.0.send(thread::current().id()).unwrap();
            }
        }

        let wake = Arc::new(SystemKeepAwake::default());
        let (created, creations) = mpsc::channel();
        let (released, releases) = mpsc::channel();
        let acquire = {
            let wake = wake.clone();
            move || {
                let caller = thread::current().id();
                let guard = wake.hold_with({
                    let created = created.clone();
                    let released = released.clone();
                    move || {
                        created.send(thread::current().id()).unwrap();
                        Some(Native(released))
                    }
                });
                (caller, guard)
            }
        };

        let (first_caller, first) = thread::spawn(acquire.clone()).join().unwrap();
        let native_thread = creations.try_recv().unwrap();
        assert_ne!(native_thread, first_caller);
        let (_, second) = thread::spawn(acquire).join().unwrap();
        assert!(creations.try_recv().is_err());
        assert!(wake.is_active());
        drop(first);
        assert!(wake.is_active());
        assert!(releases.try_recv().is_err());
        assert_ne!(thread::current().id(), native_thread);
        drop(second);
        assert_eq!(releases.try_recv().unwrap(), native_thread);
        assert!(!wake.is_active());
    }
}
