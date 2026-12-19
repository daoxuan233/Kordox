use crate::{
    frame::{self, FrameError},
    limits::{Address, Bucket, Source, Sources},
    proof::{self, Role},
    Config, MemoryBudget, Stats, StatsSnapshot,
};
use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
    time::Duration,
};
use tokio::sync::Notify;
use tokio_tungstenite::tungstenite::Bytes;

type MailboxId = [u8; 16];
const TTL: Duration = Duration::from_secs(60);
pub(crate) const MAX_FRAMES: usize = 64;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Close {
    Idle,
    Malformed,
    Proof,
    Registration,
    Missing,
    Replaced,
    TooLarge,
    Header,
    FullMailboxes,
    FullFrames,
    FullBytes,
    Quota,
    AdmitRate,
    CreateRate,
    MailboxRate,
    Conns,
    Degraded,
}

impl Close {
    pub(crate) fn code(self) -> u16 {
        match self {
            Self::Idle => 1001,
            Self::Malformed => 4400,
            Self::Proof => 4401,
            Self::Registration => 4403,
            Self::Missing => 4404,
            Self::Replaced => 4409,
            Self::TooLarge => 4413,
            Self::Header => 4415,
            _ => 4429,
        }
    }
}

pub(crate) struct Admission {
    pub id: MailboxId,
    pub role: Role,
    pub minute: u64,
    pub proof: [u8; 32],
    pub registration: Option<[u8; 32]>,
}

pub(crate) struct Session {
    id: MailboxId,
    role: usize,
    pub wake: Arc<Notify>,
}

pub(crate) struct Frame {
    pub bytes: Bytes,
    expires: Duration,
}

struct Mailbox {
    registration: [u8; 32],
    owner: Source,
    connections: [Option<Arc<Notify>>; 2],
    // Indexed by destination, including frames pending a socket write.
    inboxes: [VecDeque<Arc<Frame>>; 2],
    frames: Bucket,
    bytes: Bucket,
    reclaim_at: Option<Duration>,
}

fn bump(value: &mut usize) {
    *value = value.saturating_add(1);
}

fn bad_ledger(counts: &mut StatsSnapshot) {
    if counts.ledger_errors == 0 {
        counts.ledger_errors = 1;
        tracing::error!(
            ledger_errors = counts.ledger_errors,
            "relay ledger degraded"
        );
    }
}

#[must_use]
fn ledger_add(value: &mut usize, amount: usize) -> bool {
    let next = value.checked_add(amount);
    *value = next.unwrap_or(usize::MAX);
    next.is_some()
}

#[must_use]
fn ledger_sub(value: &mut usize, amount: usize) -> bool {
    let next = value.checked_sub(amount);
    *value = next.unwrap_or(0);
    next.is_some()
}

fn at_quota(value: usize, limit: usize, counts: &mut StatsSnapshot) -> bool {
    if value > limit {
        bad_ledger(counts);
    }
    value >= limit
}

fn dequeue(counts: &mut StatsSnapshot, bytes: usize) {
    // Debit both fields so the actual queues can keep draining after a fault.
    let bytes_ok = ledger_sub(&mut counts.queued_bytes, bytes);
    let frames_ok = ledger_sub(&mut counts.queued_frames, 1);
    if !bytes_ok || !frames_ok {
        bad_ledger(counts);
    }
}

impl Mailbox {
    fn prune(&mut self, now: Duration, counts: &mut StatsSnapshot) {
        for inbox in &mut self.inboxes {
            while inbox.front().is_some_and(|frame| frame.expires <= now) {
                let frame = inbox.pop_front().expect("front was present");
                dequeue(counts, frame.bytes.len());
                bump(&mut counts.dropped);
            }
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Peer {
    Direct(Source),
    Proxy(Address),
}

pub(crate) struct Table {
    config: Arc<Config>,
    budget: MemoryBudget,
    stats: Arc<Stats>,
    counts: StatsSnapshot,
    published: StatsSnapshot,
    last_summary: Option<Duration>,
    mailboxes: HashMap<MailboxId, Mailbox>,
    sources: Sources,
    proxies: HashMap<Address, usize>,
}

impl Table {
    pub fn new(config: Arc<Config>, budget: MemoryBudget, stats: Arc<Stats>) -> Self {
        Self {
            sources: Sources::new(budget.max_connections + config.max_mailboxes),
            config,
            budget,
            stats,
            counts: StatsSnapshot::default(),
            published: StatsSnapshot::default(),
            last_summary: None,
            mailboxes: HashMap::new(),
            proxies: HashMap::new(),
        }
    }

    pub fn publish(&mut self, now: Duration) {
        self.counts.refresh();
        if self.counts == self.published {
            return;
        }
        self.published = self.counts;
        self.stats.publish(self.counts);
        if self.last_summary.is_none_or(|last| {
            now.saturating_sub(last).as_secs() >= self.config.stats_interval_secs as u64
        }) {
            self.last_summary = Some(now);
            tracing::info!("{}", self.counts);
        }
    }

    pub fn begin_socket(&mut self, peer: Peer) -> bool {
        if at_quota(
            self.counts.sockets,
            self.budget.max_connections,
            &mut self.counts,
        ) {
            bump(&mut self.counts.shed_global);
            return false;
        }
        let mut sockets = self.counts.sockets;
        let mut handshakes = self.counts.handshakes;
        if !ledger_add(&mut sockets, 1) || !ledger_add(&mut handshakes, 1) {
            bad_ledger(&mut self.counts);
            return false;
        }
        match peer {
            Peer::Direct(source) => {
                if !self.reserve_source(source) {
                    bump(&mut self.counts.shed_source);
                    return false;
                }
            }
            Peer::Proxy(address) => {
                let count = self.proxies.entry(address).or_default();
                if at_quota(*count, self.budget.max_conns_per_proxy, &mut self.counts) {
                    bump(&mut self.counts.shed_proxy);
                    return false;
                }
                if !ledger_add(count, 1) {
                    bad_ledger(&mut self.counts);
                    return false;
                }
            }
        }
        self.counts.sockets = sockets;
        self.counts.handshakes = handshakes;
        true
    }

    pub fn reserve_source(&mut self, source: Source) -> bool {
        let Some(entry) = self
            .sources
            .get_or_insert(source, &mut self.counts.limiter_evictions)
        else {
            return false;
        };
        if at_quota(
            entry.sockets,
            self.config.max_conns_per_ip,
            &mut self.counts,
        ) {
            return false;
        }
        if !ledger_add(&mut entry.sockets, 1) {
            bad_ledger(&mut self.counts);
            return false;
        }
        true
    }

    pub fn end_handshake(&mut self, oversized: bool) {
        if !ledger_sub(&mut self.counts.handshakes, 1) {
            bad_ledger(&mut self.counts);
        }
        if oversized {
            bump(&mut self.counts.shed_handshake);
        }
    }

    pub fn end_socket(&mut self, peer: Peer, forwarded: Option<Source>) {
        match peer {
            Peer::Direct(source) => self.release_source(source),
            Peer::Proxy(address) => {
                if let Some(count) = self.proxies.get_mut(&address) {
                    if !ledger_sub(count, 1) {
                        bad_ledger(&mut self.counts);
                    }
                    if *count == 0 {
                        self.proxies.remove(&address);
                    }
                } else {
                    bad_ledger(&mut self.counts);
                }
                if let Some(source) = forwarded {
                    self.release_source(source);
                }
            }
        }
        if !ledger_sub(&mut self.counts.sockets, 1) {
            bad_ledger(&mut self.counts);
        }
    }

    fn release_source(&mut self, source: Source) {
        if !self
            .sources
            .get(source)
            .is_some_and(|entry| ledger_sub(&mut entry.sockets, 1))
        {
            bad_ledger(&mut self.counts);
        }
    }

    pub fn accept_error(&mut self) {
        bump(&mut self.counts.accept_errors);
    }

    pub fn check_ledger(&mut self) -> Result<(), Close> {
        if self.counts.queued_bytes > self.budget.queue_cap_bytes
            || self.counts.inflight_bytes > self.budget.inflight_cap_bytes
        {
            bad_ledger(&mut self.counts);
        }
        if self.counts.ledger_errors != 0 {
            Err(Close::Degraded)
        } else {
            Ok(())
        }
    }

    pub fn record_close(&mut self, close: Close) {
        bump(match close {
            Close::Idle => &mut self.counts.idle_closed,
            Close::Malformed => &mut self.counts.rejected_4400,
            Close::Proof => &mut self.counts.rejected_4401,
            Close::Registration => &mut self.counts.rejected_4403,
            Close::Missing => &mut self.counts.rejected_4404,
            Close::Replaced => &mut self.counts.rejected_4409,
            Close::TooLarge => &mut self.counts.rejected_4413,
            Close::Header => &mut self.counts.rejected_4415,
            Close::FullMailboxes => &mut self.counts.full_mailboxes,
            Close::FullFrames => &mut self.counts.full_frames,
            Close::FullBytes => &mut self.counts.full_bytes,
            Close::Quota => &mut self.counts.quota_mailboxes,
            Close::AdmitRate => &mut self.counts.rate_limited_admit,
            Close::CreateRate => &mut self.counts.rate_limited_new_mailbox,
            Close::MailboxRate => &mut self.counts.rate_limited_mailbox,
            Close::Conns => &mut self.counts.rate_limited_conns,
            Close::Degraded => &mut self.counts.rejected_degraded,
        });
    }

    pub fn sweep(&mut self, now: Duration) {
        self.mailboxes.retain(|_, mailbox| {
            mailbox.prune(now, &mut self.counts);
            if mailbox.reclaim_at.is_none_or(|deadline| now < deadline) {
                return true;
            }
            let gw_ok = ledger_sub(
                &mut self.counts.queue_slots_to_gw,
                mailbox.inboxes[0].capacity(),
            );
            let dev_ok = ledger_sub(
                &mut self.counts.queue_slots_to_dev,
                mailbox.inboxes[1].capacity(),
            );
            let owner_ok = self
                .sources
                .get(mailbox.owner)
                .is_some_and(|entry| ledger_sub(&mut entry.mailboxes, 1));
            let mailboxes_ok = ledger_sub(&mut self.counts.mailboxes, 1);
            if !gw_ok || !dev_ok || !owner_ok || !mailboxes_ok {
                bad_ledger(&mut self.counts);
            }
            bump(&mut self.counts.reclaimed);
            false
        });
    }

    pub fn admit(
        &mut self,
        request: Admission,
        source: Source,
        now: Duration,
        minute: u64,
    ) -> Result<Session, Close> {
        self.check_ledger()?;
        let entry = self.sources.get(source).ok_or(Close::Conns)?;
        let rate = self.config.admits_per_ip_per_min;
        if !entry.admit.take(now, TTL, rate, rate.min(120), 1) {
            return Err(Close::AdmitRate);
        }
        self.sweep(now);
        self.check_ledger()?;
        let existing = self.mailboxes.get(&request.id);
        let role = request.role.index();
        let new_connection = existing.is_none_or(|mailbox| mailbox.connections[role].is_none());
        let registration = match existing {
            Some(mailbox) => {
                if request.registration.as_ref().is_some_and(|offered| {
                    !proof::same_registration(&mailbox.registration, offered)
                }) {
                    return Err(Close::Registration);
                }
                mailbox.registration
            }
            None => request.registration.ok_or(Close::Missing)?,
        };
        if !proof::verify(
            &registration,
            request.role,
            request.minute,
            minute,
            &request.proof,
        ) {
            return Err(Close::Proof);
        }
        let owner = if existing.is_none() {
            if at_quota(
                self.counts.mailboxes,
                self.config.max_mailboxes,
                &mut self.counts,
            ) {
                self.check_ledger()?;
                return Err(Close::FullMailboxes);
            }
            let entry = self.sources.get(source).ok_or(Close::Conns)?;
            if at_quota(
                entry.mailboxes,
                self.config.mailboxes_per_source,
                &mut self.counts,
            ) {
                self.check_ledger()?;
                return Err(Close::Quota);
            }
            let rate = self.config.new_mailboxes_per_ip_per_min;
            if !entry.create.take(now, TTL, rate, rate, 1) {
                return Err(Close::CreateRate);
            }
            Some(entry)
        } else {
            None
        };
        let mut connections = self.counts.connections;
        if new_connection && !ledger_add(&mut connections, 1) {
            bad_ledger(&mut self.counts);
            return Err(Close::Degraded);
        }
        if let Some(entry) = owner {
            let mut mailboxes = self.counts.mailboxes;
            if !ledger_add(&mut mailboxes, 1) || !ledger_add(&mut entry.mailboxes, 1) {
                bad_ledger(&mut self.counts);
                return Err(Close::Degraded);
            }
            self.counts.mailboxes = mailboxes;
        }
        self.counts.connections = connections;
        let mailbox = self.mailboxes.entry(request.id).or_insert_with(|| Mailbox {
            registration,
            owner: source,
            connections: Default::default(),
            inboxes: Default::default(),
            frames: Bucket::default(),
            bytes: Bucket::default(),
            reclaim_at: None,
        });
        mailbox.reclaim_at = None;
        let wake = Arc::new(Notify::new());
        if let Some(old) = mailbox.connections[role].replace(wake.clone()) {
            old.notify_one();
        }
        wake.notify_one();
        bump(&mut self.counts.admitted);
        Ok(Session {
            id: request.id,
            role,
            wake,
        })
    }

    fn current<'a>(
        mailboxes: &'a mut HashMap<MailboxId, Mailbox>,
        session: &Session,
    ) -> Result<&'a mut Mailbox, Close> {
        mailboxes
            .get_mut(&session.id)
            .filter(|mailbox| {
                mailbox.connections[session.role]
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &session.wake))
            })
            .ok_or(Close::Replaced)
    }

    pub fn traffic(&mut self, session: &Session, len: usize, now: Duration) -> Result<(), Close> {
        self.check_ledger()?;
        let mailbox = Self::current(&mut self.mailboxes, session)?;
        let frames = self.config.mailbox_frames_per_sec;
        let bytes = self.config.mailbox_bytes_per_sec;
        let sec = Duration::from_secs(1);
        if !mailbox.frames.take(now, sec, frames, frames, 1)
            || !mailbox.bytes.take(now, sec, bytes, bytes, len)
        {
            return Err(Close::MailboxRate);
        }
        Ok(())
    }

    pub fn binary(&mut self, session: &Session, bytes: Bytes, now: Duration) -> Result<(), Close> {
        self.check_ledger()?;
        frame::validate(&bytes).map_err(|error| match error {
            FrameError::TooLarge => Close::TooLarge,
            FrameError::BadVersion | FrameError::UnknownKind => Close::Header,
            FrameError::Empty | FrameError::Short => Close::Malformed,
        })?;
        self.traffic(session, bytes.len(), now)?;
        self.enqueue(session, bytes, now)
    }

    fn enqueue(&mut self, session: &Session, bytes: Bytes, now: Duration) -> Result<(), Close> {
        self.check_ledger()?;
        let mailbox = Self::current(&mut self.mailboxes, session)?;
        mailbox.prune(now, &mut self.counts);
        self.check_ledger()?;
        if self.mailboxes[&session.id]
            .inboxes
            .iter()
            .map(VecDeque::len)
            .sum::<usize>()
            >= MAX_FRAMES
        {
            return Err(Close::FullFrames);
        }
        if bytes.len()
            > self
                .budget
                .queue_cap_bytes
                .saturating_sub(self.counts.queued_bytes)
        {
            self.sweep(now);
            self.check_ledger()?;
            if bytes.len()
                > self
                    .budget
                    .queue_cap_bytes
                    .saturating_sub(self.counts.queued_bytes)
            {
                return Err(Close::FullBytes);
            }
        }
        let mut next_frames = self.counts.queued_frames;
        if !ledger_add(&mut next_frames, 1) {
            bad_ledger(&mut self.counts);
            return Err(Close::Degraded);
        }
        let mailbox = Self::current(&mut self.mailboxes, session)?;
        let peer = 1 - session.role;
        let inbox = &mut mailbox.inboxes[peer];
        let capacity = inbox.capacity();
        inbox.reserve(1);
        let slots = if peer == 0 {
            &mut self.counts.queue_slots_to_gw
        } else {
            &mut self.counts.queue_slots_to_dev
        };
        if !ledger_add(slots, inbox.capacity() - capacity)
            || !ledger_add(&mut self.counts.queued_bytes, bytes.len())
        {
            bad_ledger(&mut self.counts);
            return Err(Close::Degraded);
        }
        self.counts.queued_frames = next_frames;
        // Do not retain spare capacity inherited from WebSocket reassembly.
        let bytes = Bytes::from(bytes.to_vec().into_boxed_slice());
        inbox.push_back(Arc::new(Frame {
            bytes,
            expires: now.saturating_add(TTL),
        }));
        bump(&mut self.counts.enqueued);
        if let Some(wake) = &mailbox.connections[peer] {
            wake.notify_one();
        }
        Ok(())
    }

    pub fn pending(
        &mut self,
        session: &Session,
        now: Duration,
    ) -> Result<Option<Arc<Frame>>, Close> {
        let mailbox = Self::current(&mut self.mailboxes, session)?;
        mailbox.prune(now, &mut self.counts);
        Ok(mailbox.inboxes[session.role].front().cloned())
    }

    pub fn begin_send(&mut self, bytes: usize) -> bool {
        let mut next = self.counts.inflight_bytes;
        if !ledger_add(&mut next, bytes) {
            self.counts.inflight_bytes = next;
            bad_ledger(&mut self.counts);
            return false;
        }
        if next > self.budget.inflight_cap_bytes {
            bad_ledger(&mut self.counts);
            return false;
        }
        self.counts.inflight_bytes = next;
        true
    }

    pub fn end_send(&mut self, bytes: usize) {
        if !ledger_sub(&mut self.counts.inflight_bytes, bytes) {
            bad_ledger(&mut self.counts);
        }
    }

    pub fn delivered(&mut self, session: &Session, frame: &Arc<Frame>) {
        if let Ok(mailbox) = Self::current(&mut self.mailboxes, session) {
            let inbox = &mut mailbox.inboxes[session.role];
            if inbox.front().is_some_and(|head| Arc::ptr_eq(head, frame)) {
                inbox.pop_front();
                dequeue(&mut self.counts, frame.bytes.len());
                bump(&mut self.counts.forwarded);
            }
            if !inbox.is_empty() {
                session.wake.notify_one();
            }
        }
    }

    pub fn disconnect(&mut self, session: &Session, now: Duration) -> bool {
        if let Ok(mailbox) = Self::current(&mut self.mailboxes, session) {
            mailbox.connections[session.role] = None;
            if mailbox.connections.iter().all(Option::is_none) {
                // An offline mailbox's last expiry starts its reclamation grace period.
                let empty_at = mailbox
                    .inboxes
                    .iter()
                    .filter_map(VecDeque::back)
                    .fold(now, |latest, frame| latest.max(frame.expires));
                mailbox.reclaim_at = Some(empty_at.saturating_add(TTL));
            }
            if !ledger_sub(&mut self.counts.connections, 1) {
                bad_ledger(&mut self.counts);
            }
            true
        } else {
            false
        }
    }

    #[cfg(test)]
    pub(crate) fn mailbox_frame_counts(&self) -> Vec<usize> {
        self.mailboxes
            .values()
            .map(|box_| box_.inboxes.iter().map(VecDeque::len).sum())
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn corrupt_queued_bytes(&mut self) {
        self.counts.queued_bytes = 0;
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::server::Shared;
    use ring::hmac;

    pub(crate) fn request(role: Role) -> Admission {
        let registration = [7; 32];
        let mut message = match role {
            Role::Gw => b"kordox-relay-v1\x1fgw\x1f".to_vec(),
            Role::Dev => b"kordox-relay-v1\x1fdev\x1f".to_vec(),
        };
        message.extend(0_u64.to_be_bytes());
        let tag = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, &registration), &message);
        Admission {
            id: [1; 16],
            role,
            minute: 0,
            proof: tag.as_ref().try_into().unwrap(),
            registration: (role == Role::Gw).then_some(registration),
        }
    }

    pub(crate) const SOURCE: Source = Source::Ip(Address::V4(1));

    fn table() -> Table {
        let config = Arc::new(Config::default());
        let budget = config.memory_budget().unwrap();
        let mut table = Table::new(config, budget, Arc::new(Stats::default()));
        assert!(table.reserve_source(SOURCE));
        table
    }

    fn assert_degraded(table: &mut Table) {
        assert!(table.counts.ledger_errors >= 1);
        assert_eq!(table.check_ledger(), Err(Close::Degraded));
        assert_eq!(table.check_ledger(), Err(Close::Degraded));
    }

    #[test]
    fn handshake_and_socket_underflow_clamp_to_zero() {
        let mut handshakes = table();
        handshakes.end_handshake(false);
        assert_eq!(handshakes.counts.handshakes, 0);
        assert_degraded(&mut handshakes);

        let mut sockets = table();
        sockets.end_socket(Peer::Direct(SOURCE), None);
        assert_eq!(sockets.counts.sockets, 0);
        assert_eq!(sockets.sources.get(SOURCE).unwrap().sockets, 0);
        assert_degraded(&mut sockets);
    }

    #[test]
    fn socket_release_flags_missing_and_zero_source_or_proxy_counts() {
        let address = Address::V4(2);
        for source in [SOURCE, Source::Ip(address)] {
            let mut table = table();
            table.sources.get(SOURCE).unwrap().sockets = 0;
            table.release_source(source);
            assert_eq!(table.sources.get(SOURCE).unwrap().sockets, 0);
            assert_degraded(&mut table);
        }
        for missing in [false, true] {
            let mut table = table();
            let peer = Peer::Proxy(address);
            assert!(table.begin_socket(peer));
            table.end_handshake(false);
            if missing {
                table.proxies.remove(&address);
            } else {
                table.proxies.insert(address, 0);
            }
            table.end_socket(peer, Some(SOURCE));
            assert!(!table.proxies.contains_key(&address));
            assert_eq!(table.counts.sockets, 0);
            assert_eq!(table.sources.get(SOURCE).unwrap().sockets, 0);
            assert_degraded(&mut table);
        }
    }

    #[test]
    fn sweep_flags_each_release_mismatch_and_still_reclaims() {
        let corruptions: [fn(&mut Table); 5] = [
            |table| table.counts.queue_slots_to_gw = 0,
            |table| table.counts.queue_slots_to_dev = 0,
            |table| table.counts.mailboxes = 0,
            |table| table.sources.get(SOURCE).unwrap().mailboxes = 0,
            |table| table.mailboxes.get_mut(&[1; 16]).unwrap().owner = Source::Ip(Address::V4(2)),
        ];
        for corrupt in corruptions {
            let mut table = table();
            let now = Duration::ZERO;
            for role in [Role::Gw, Role::Dev] {
                let session = table.admit(request(role), SOURCE, now, 0).unwrap();
                table
                    .enqueue(&session, Bytes::from_static(b"A"), now)
                    .unwrap();
                assert!(table.disconnect(&session, now));
            }
            corrupt(&mut table);
            table.sweep(2 * TTL);
            assert!(table.mailboxes.is_empty());
            assert_eq!(
                (
                    table.counts.mailboxes,
                    table.counts.queue_slots_to_gw,
                    table.counts.queue_slots_to_dev
                ),
                (0, 0, 0)
            );
            assert_degraded(&mut table);
        }
    }

    #[test]
    fn overflowing_handshake_and_connection_charges_do_not_install_leases() {
        let mut sockets = table();
        sockets.counts.handshakes = usize::MAX;
        assert!(!sockets.begin_socket(Peer::Direct(SOURCE)));
        assert_eq!(
            (sockets.counts.handshakes, sockets.counts.sockets),
            (usize::MAX, 0)
        );
        assert_eq!(sockets.sources.get(SOURCE).unwrap().sockets, 1);
        assert_degraded(&mut sockets);

        let mut connections = table();
        connections.counts.connections = usize::MAX;
        assert_eq!(
            connections
                .admit(request(Role::Gw), SOURCE, Duration::ZERO, 0)
                .err(),
            Some(Close::Degraded)
        );
        assert_eq!(
            (connections.counts.connections, connections.counts.mailboxes),
            (usize::MAX, 0)
        );
        assert!(connections.mailboxes.is_empty());
        assert_degraded(&mut connections);
    }

    #[test]
    fn overflowing_queue_charges_reject_without_queuing_a_frame() {
        let counters: [fn(&mut StatsSnapshot) -> &mut usize; 2] = [
            |counts| &mut counts.queued_frames,
            |counts| &mut counts.queue_slots_to_dev,
        ];
        for counter in counters {
            let mut table = table();
            let now = Duration::ZERO;
            let gw = table.admit(request(Role::Gw), SOURCE, now, 0).unwrap();
            *counter(&mut table.counts) = usize::MAX;
            assert_eq!(
                table.enqueue(&gw, Bytes::from_static(b"A"), now),
                Err(Close::Degraded)
            );
            assert_eq!(*counter(&mut table.counts), usize::MAX);
            assert_eq!(table.counts.queued_bytes, 0);
            assert_eq!(table.mailbox_frame_counts(), [0]);
            assert_degraded(&mut table);
        }
    }

    #[test]
    fn disconnect_and_inflight_release_underflow_clamp_to_zero() {
        let mut connections = table();
        let now = Duration::ZERO;
        let gw = connections
            .admit(request(Role::Gw), SOURCE, now, 0)
            .unwrap();
        connections.counts.connections = 0;
        assert!(connections.disconnect(&gw, now));
        assert_eq!(connections.counts.connections, 0);
        assert_degraded(&mut connections);

        let mut sends = table();
        sends.counts.inflight_bytes = 1;
        sends.end_send(2);
        assert_eq!(sends.counts.inflight_bytes, 0);
        assert_degraded(&mut sends);

        let mut sends = table();
        sends.counts.inflight_bytes = 1;
        assert!(!sends.begin_send(usize::MAX));
        assert_eq!(sends.counts.inflight_bytes, usize::MAX);
        assert_degraded(&mut sends);
    }

    #[tokio::test]
    async fn delivered_after_expiry_does_not_count_and_wakes_next_frame() {
        let mut table = table();
        let zero = Duration::ZERO;
        let later = Duration::from_secs(1);
        let gw = table.admit(request(Role::Gw), SOURCE, zero, 0).unwrap();
        table.enqueue(&gw, Bytes::from_static(b"A"), zero).unwrap();
        table.enqueue(&gw, Bytes::from_static(b"B"), later).unwrap();
        let dev = table.admit(request(Role::Dev), SOURCE, later, 0).unwrap();
        dev.wake.notified().await;
        let a = table.pending(&dev, later).unwrap().unwrap();
        table.sweep(TTL);
        table.delivered(&dev, &a);
        let woke = tokio::time::timeout(Duration::ZERO, dev.wake.notified())
            .await
            .is_ok();
        assert_eq!(
            (table.counts.forwarded != 0, woke),
            (false, true),
            "(false forward, wake permit)"
        );
        let b = table.pending(&dev, TTL).unwrap().unwrap();
        assert_eq!(b.bytes, "B");
        table.delivered(&dev, &b);
        table.delivered(&dev, &b);
        assert_eq!(
            (
                table.counts.enqueued,
                table.counts.forwarded,
                table.counts.dropped
            ),
            (2, 1, 1)
        );
        assert_eq!(table.counts.queued_frames, 0);
        assert_eq!(table.mailbox_frame_counts(), [0]);
    }

    #[test]
    fn replaced_session_cannot_dequeue_new_holders_frame() {
        let mut table = table();
        let now = Duration::ZERO;
        let gw = table.admit(request(Role::Gw), SOURCE, now, 0).unwrap();
        let dev = table.admit(request(Role::Dev), SOURCE, now, 0).unwrap();
        table.enqueue(&gw, Bytes::from_static(b"A"), now).unwrap();
        let a = table.pending(&dev, now).unwrap().unwrap();
        let new_dev = table.admit(request(Role::Dev), SOURCE, now, 0).unwrap();
        table.delivered(&dev, &a);
        assert_eq!(table.counts.forwarded, 0);
        assert!(Arc::ptr_eq(
            &a,
            &table.pending(&new_dev, now).unwrap().unwrap()
        ));
        table.delivered(&new_dev, &a);
        assert_eq!(table.counts.forwarded, 1);
        assert_eq!(table.counts.queued_frames, 0);
    }

    #[tokio::test]
    async fn first_proxy_admission_with_a_source_mismatch_is_counted_as_degraded() {
        let config = Arc::new(Config {
            trusted_proxies: vec!["127.0.0.1/32".parse().unwrap()],
            ..Config::default()
        });
        let stats = Arc::new(Stats::default());
        let state = Shared::new(
            config.clone(),
            config.memory_budget().unwrap(),
            crate::SystemClock::default(),
            stats.clone(),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        // A probe has no X-Forwarded-For, so its source is the proxy fallback.
        let source = Source::ProxyFallback(addr.ip().into());
        state.update(|table, _| {
            assert!(table.reserve_source(source));
            table.sources.get(source).unwrap().sockets = config.max_conns_per_ip + 1;
            assert_eq!(table.check_ledger(), Ok(()));
        });

        let task = tokio::spawn(crate::Relay::serve_state(listener, config, state));
        assert!(!crate::probe(addr).await);
        let snap = stats.snapshot();
        assert_eq!(
            (
                snap.ledger_errors,
                snap.rejected_degraded,
                snap.rate_limited_conns,
            ),
            (1, 1, 0)
        );
        task.abort();
        let _ = task.await;
    }

    #[tokio::test]
    async fn corrupt_ledger_drains_and_rejects_traffic_and_probe() {
        let config = Arc::new(Config::default());
        let stats = Arc::new(Stats::default());
        let state = Shared::new(
            config.clone(),
            config.memory_budget().unwrap(),
            crate::SystemClock::default(),
            stats.clone(),
        );
        state.update(|table, now| {
            assert!(table.reserve_source(SOURCE));
            let gw = table.admit(request(Role::Gw), SOURCE, now, 0).unwrap();
            let dev = table.admit(request(Role::Dev), SOURCE, now, 0).unwrap();
            table.enqueue(&gw, Bytes::from_static(b"A"), now).unwrap();
            table.enqueue(&gw, Bytes::from_static(b"B"), now).unwrap();
            table.corrupt_queued_bytes();
            let a = table.pending(&dev, now).unwrap().unwrap();
            table.delivered(&dev, &a);
            let b = table.pending(&dev, now).unwrap().unwrap();
            table.delivered(&dev, &b);
            assert_eq!(
                table.admit(request(Role::Gw), SOURCE, now, 0).err(),
                Some(Close::Degraded)
            );
            let close = table.binary(&gw, Bytes::new(), now).unwrap_err();
            assert_eq!(close, Close::Degraded);
            table.record_close(close);
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(crate::Relay::serve_state(listener, config, state));
        assert!(!crate::probe(addr).await);
        let snap = stats.snapshot();
        assert_eq!(
            (
                snap.ledger_errors,
                snap.rejected_degraded,
                snap.rejected_4400
            ),
            (1, 2, 0)
        );
        assert_eq!(
            snap.enqueued,
            snap.forwarded + snap.dropped + snap.queued_frames
        );
        task.abort();
    }
}
