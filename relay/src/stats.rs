use std::{
    fmt,
    sync::{
        atomic::{AtomicUsize, Ordering::Relaxed},
        Mutex,
    },
};

macro_rules! metrics {
    ($($name:ident),+ $(,)?) => {
        #[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
        pub struct StatsSnapshot { $(pub $name: usize,)+ }

        /// A coherent, address-free view of one relay's counters.
        #[derive(Default)]
        pub struct Stats {
            gate: Mutex<()>,
            $($name: AtomicUsize,)+
        }

        impl Stats {
            pub fn snapshot(&self) -> StatsSnapshot {
                let _guard = self.gate.lock().expect("stats snapshot");
                StatsSnapshot { $($name: self.$name.load(Relaxed),)+ }
            }

            pub(crate) fn publish(&self, current: StatsSnapshot) {
                let _guard = self.gate.lock().expect("stats publication");
                $(self.$name.store(current.$name, Relaxed);)+
            }
        }

        impl fmt::Display for StatsSnapshot {
            fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(out, "relay stats")?;
                $(write!(out, " {}={}", stringify!($name), self.$name)?;)+
                Ok(())
            }
        }
    };
}

metrics!(
    sockets,
    handshakes,
    connections,
    mailboxes,
    queued_frames,
    queued_bytes,
    inflight_bytes,
    queue_slots_to_gw,
    queue_slots_to_dev,
    peak_slots_to_gw,
    peak_slots_to_dev,
    peak_sockets,
    peak_handshakes,
    peak_connections,
    peak_queued_bytes,
    peak_inflight_bytes,
    admitted,
    enqueued,
    forwarded,
    dropped,
    reclaimed,
    idle_closed,
    rejected_4400,
    rejected_4401,
    rejected_4403,
    rejected_4404,
    rejected_4409,
    rejected_4413,
    rejected_4415,
    full_mailboxes,
    full_frames,
    full_bytes,
    quota_mailboxes,
    rate_limited_admit,
    rate_limited_new_mailbox,
    rate_limited_mailbox,
    rate_limited_conns,
    rejected_degraded,
    shed_global,
    shed_source,
    shed_proxy,
    shed_handshake,
    accept_errors,
    limiter_evictions,
    ledger_errors,
    rate_limited,
    shed,
);

impl StatsSnapshot {
    pub(crate) fn refresh(&mut self) {
        self.peak_sockets = self.peak_sockets.max(self.sockets);
        self.peak_handshakes = self.peak_handshakes.max(self.handshakes);
        self.peak_connections = self.peak_connections.max(self.connections);
        self.peak_queued_bytes = self.peak_queued_bytes.max(self.queued_bytes);
        self.peak_inflight_bytes = self.peak_inflight_bytes.max(self.inflight_bytes);
        self.peak_slots_to_gw = self.peak_slots_to_gw.max(self.queue_slots_to_gw);
        self.peak_slots_to_dev = self.peak_slots_to_dev.max(self.queue_slots_to_dev);
        self.rate_limited = self
            .rate_limited_admit
            .saturating_add(self.rate_limited_new_mailbox)
            .saturating_add(self.rate_limited_mailbox)
            .saturating_add(self.rate_limited_conns)
            .saturating_add(self.quota_mailboxes);
        self.shed = self
            .shed_global
            .saturating_add(self.shed_source)
            .saturating_add(self.shed_proxy)
            .saturating_add(self.shed_handshake);
    }
}
