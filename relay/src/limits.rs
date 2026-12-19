use crate::{frame::MAX_FRAME_SIZE, mailbox::MAX_FRAMES, Config};
use std::{collections::HashMap, fmt, net::IpAddr, str::FromStr, time::Duration};
use tokio_tungstenite::tungstenite::http::HeaderMap;

pub(crate) const READ_BUFFER: usize = 16 * 1024;
pub(crate) const WRITE_BUFFER: usize = 16 * 1024;
pub(crate) const MAX_WRITE_BUFFER: usize = 96 * 1024;
pub(crate) const MAX_HANDSHAKE: usize = 8 * 1024;

const RUNTIME_BASE: usize = 32 * 1024 * 1024;
const ALLOCATOR_RESERVE: usize = 32 * 1024 * 1024;
const FRAME_ALLOC: usize = 192;
const ALLOC_HEADER: usize = 64;
const PER_CONN: usize = 768 * 1024;
const PER_HANDSHAKE: usize = 128 * 1024;
const PER_MAILBOX_TABLE: usize = 1_024;
const PER_LIMITER_ENTRY: usize = 512;

macro_rules! budget_fields {
    ($($field:ident),+ $(,)?) => {
        #[derive(Clone, Copy, Debug)]
        pub struct MemoryBudget { $(pub $field: usize,)+ }

        impl fmt::Display for MemoryBudget {
            fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(out, "relay budget")?;
                $(write!(out, " {}={}", stringify!($field), self.$field)?;)+
                Ok(())
            }
        }
    };
}

budget_fields!(
    queue_cap_bytes,
    memory_budget_bytes,
    runtime_base_cap_bytes,
    inflight_cap_bytes,
    frame_alloc_cap_bytes,
    queue_slots_cap_bytes,
    per_conn_bytes,
    connections_cap_bytes,
    handshake_cap_bytes,
    table_cap_bytes,
    limiter_cap_bytes,
    allocator_reserve_bytes,
    max_connections,
    max_conns_per_proxy,
    read_buffer_bytes,
    write_buffer_bytes,
    max_write_buffer_bytes,
    handshake_read_cap_bytes,
);

impl MemoryBudget {
    pub(crate) fn calculate(config: &Config) -> Option<Self> {
        let m = config.max_mailboxes;
        let c = match config.max_connections {
            Some(value) => value,
            None => m.checked_mul(4)?,
        };
        let proxy = config.max_conns_per_proxy.unwrap_or(c);
        if [
            m,
            c,
            proxy,
            config.max_queued_bytes,
            config.max_conns_per_ip,
            config.admits_per_ip_per_min,
            config.new_mailboxes_per_ip_per_min,
            config.mailboxes_per_source,
            config.idle_timeout_secs,
            config.mailbox_frames_per_sec,
            config.mailbox_bytes_per_sec,
            config.stats_interval_secs,
        ]
        .contains(&0)
        {
            return None;
        }

        let frame_count = m.checked_mul(MAX_FRAMES)?;
        let queue_cap_bytes = config
            .max_queued_bytes
            .min(frame_count.checked_mul(MAX_FRAME_SIZE)?);
        let inflight_cap_bytes = c.checked_mul(MAX_FRAME_SIZE)?;
        let frame_alloc_cap_bytes = frame_count.checked_add(c)?.checked_mul(FRAME_ALLOC)?;
        let queue_slots_cap_bytes =
            m.checked_mul(2 * (MAX_FRAMES * size_of::<usize>() + ALLOC_HEADER))?;
        let connections_cap_bytes = c.checked_mul(PER_CONN)?;
        let handshake_cap_bytes = c.checked_mul(PER_HANDSHAKE)?;
        let table_cap_bytes = m.checked_mul(PER_MAILBOX_TABLE)?;
        // The additional C entries cover TCP peers of trusted proxies.
        let limiter_cap_bytes = c
            .checked_add(m)?
            .checked_add(c)?
            .checked_mul(PER_LIMITER_ENTRY)?
            .checked_add(
                config
                    .trusted_proxies
                    .capacity()
                    .checked_mul(size_of::<Cidr>())?,
            )?;
        let memory_budget_bytes = [
            queue_cap_bytes,
            inflight_cap_bytes,
            frame_alloc_cap_bytes,
            queue_slots_cap_bytes,
            connections_cap_bytes,
            handshake_cap_bytes,
            table_cap_bytes,
            limiter_cap_bytes,
            ALLOCATOR_RESERVE,
        ]
        .into_iter()
        .try_fold(RUNTIME_BASE, usize::checked_add)?;

        Some(Self {
            queue_cap_bytes,
            memory_budget_bytes,
            runtime_base_cap_bytes: RUNTIME_BASE,
            inflight_cap_bytes,
            frame_alloc_cap_bytes,
            queue_slots_cap_bytes,
            per_conn_bytes: PER_CONN,
            connections_cap_bytes,
            handshake_cap_bytes,
            table_cap_bytes,
            limiter_cap_bytes,
            allocator_reserve_bytes: ALLOCATOR_RESERVE,
            max_connections: c,
            max_conns_per_proxy: proxy,
            read_buffer_bytes: READ_BUFFER,
            write_buffer_bytes: WRITE_BUFFER,
            max_write_buffer_bytes: MAX_WRITE_BUFFER,
            handshake_read_cap_bytes: MAX_HANDSHAKE,
        })
    }
}

#[derive(Clone, Copy)]
pub struct Cidr {
    network: IpAddr,
    prefix: u8,
}

#[derive(Debug)]
pub struct InvalidCidr;

impl FromStr for Cidr {
    type Err = InvalidCidr;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        let (network, prefix) = value.split_once('/').ok_or(InvalidCidr)?;
        let network: IpAddr = network.parse().map_err(|_| InvalidCidr)?;
        let prefix: u8 = prefix.parse().map_err(|_| InvalidCidr)?;
        if prefix > if network.is_ipv4() { 32 } else { 128 } {
            return Err(InvalidCidr);
        }
        Ok(Self { network, prefix })
    }
}

impl Cidr {
    pub(crate) fn contains(self, addr: IpAddr) -> bool {
        match (self.network, addr) {
            (IpAddr::V4(a), IpAddr::V4(b)) => {
                (u32::from(a) ^ u32::from(b))
                    .checked_shr(32 - u32::from(self.prefix))
                    .unwrap_or(0)
                    == 0
            }
            (IpAddr::V6(a), IpAddr::V6(b)) => {
                (u128::from(a) ^ u128::from(b))
                    .checked_shr(128 - u32::from(self.prefix))
                    .unwrap_or(0)
                    == 0
            }
            _ => false,
        }
    }
}

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
pub(crate) enum Address {
    V4(u32),
    V6(u64),
}

impl From<IpAddr> for Address {
    fn from(addr: IpAddr) -> Self {
        match addr.to_canonical() {
            IpAddr::V4(v4) => Self::V4(v4.into()),
            IpAddr::V6(v6) => Self::V6((u128::from(v6) >> 64) as u64),
        }
    }
}

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
pub(crate) enum Source {
    Ip(Address),
    ProxyFallback(Address),
}

pub(crate) fn forwarded_source(headers: &HeaderMap, proxy: Address) -> Source {
    let values = headers.get_all("x-forwarded-for");
    forwarded_ip(values.iter().map(|value| value.as_bytes()))
        .map_or(Source::ProxyFallback(proxy), |ip| Source::Ip(ip.into()))
}

fn forwarded_ip<'a>(values: impl IntoIterator<Item = &'a [u8]>) -> Option<IpAddr> {
    let mut last = None;
    for value in values {
        if value
            .iter()
            .any(|&byte| (byte < 0x20 && byte != b'\t') || byte == 0x7f)
        {
            return None;
        }
        last = Some(std::str::from_utf8(value).ok()?);
    }
    // The last value's last element is the rightmost hop in the combined header.
    last?.rsplit(',').next()?.trim_ascii().parse().ok()
}

pub(crate) struct Bucket {
    balance: u128,
    last: Duration,
}

impl Default for Bucket {
    fn default() -> Self {
        Self {
            balance: u128::MAX,
            last: Duration::ZERO,
        }
    }
}

impl Bucket {
    pub(crate) fn take(
        &mut self,
        now: Duration,
        period: Duration,
        rate: usize,
        burst: usize,
        amount: usize,
    ) -> bool {
        let unit = period.as_nanos();
        let refill = now
            .saturating_sub(self.last)
            .as_nanos()
            .saturating_mul(rate as u128);
        self.last = self.last.max(now);
        self.balance = self
            .balance
            .saturating_add(refill)
            .min(unit * burst as u128);
        let Some(left) = self.balance.checked_sub(unit * amount as u128) else {
            return false;
        };
        self.balance = left;
        true
    }
}

#[derive(Default)]
pub(crate) struct SourceEntry {
    pub sockets: usize,
    pub mailboxes: usize,
    pub admit: Bucket,
    pub create: Bucket,
    touched: u128,
}

pub(crate) struct Sources {
    entries: HashMap<Source, SourceEntry>,
    capacity: usize,
    order: u128,
}

impl Sources {
    pub(crate) fn new(capacity: usize) -> Self {
        Self {
            entries: HashMap::new(),
            capacity,
            order: 0,
        }
    }

    pub(crate) fn get(&mut self, key: Source) -> Option<&mut SourceEntry> {
        self.entries.get_mut(&key)
    }

    pub(crate) fn get_or_insert(
        &mut self,
        key: Source,
        evictions: &mut usize,
    ) -> Option<&mut SourceEntry> {
        if !self.entries.contains_key(&key) && self.entries.len() == self.capacity {
            let (&victim, _) = self
                .entries
                .iter()
                .filter(|(_, entry)| entry.sockets == 0 && entry.mailboxes == 0)
                .min_by_key(|(_, entry)| entry.touched)?;
            self.entries.remove(&victim);
            *evictions = evictions.saturating_add(1);
        }
        self.order = self.order.saturating_add(1);
        let entry = self.entries.entry(key).or_default();
        entry.touched = self.order;
        Some(entry)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_tungstenite::tungstenite::http::HeaderValue;

    #[test]
    fn forwarded_hops_reject_control_bytes_before_selecting_the_last_ip() {
        let good = b"unknown, \t192.0.2.1\t " as &[u8];
        assert_eq!(forwarded_ip([good]), Some("192.0.2.1".parse().unwrap()));
        // HeaderValue rejects these controls at construction; test the byte parser directly.
        for bad in [
            b"unknown\n, 192.0.2.1" as &[u8],
            b"192.0.2.1\r",
            b"\x00",
            b"\x1f",
            b"\x7f",
        ] {
            assert_eq!(forwarded_ip([bad, good]), None);
            assert_eq!(forwarded_ip([good, bad]), None);
        }
    }

    #[test]
    fn forwarded_headers_fall_back_if_any_value_is_not_utf8() {
        let proxy = Address::V4(1);
        let mut headers = HeaderMap::new();
        headers.append(
            "x-forwarded-for",
            HeaderValue::from_bytes(b"\xff, 192.0.2.9").unwrap(),
        );
        headers.append("x-forwarded-for", HeaderValue::from_static("192.0.2.1"));
        assert!(forwarded_source(&headers, proxy) == Source::ProxyFallback(proxy));
    }

    #[test]
    fn refill_has_no_clock_rounding_or_overburst() {
        let mut bucket = Bucket::default();
        let minute = Duration::from_secs(60);
        assert!(bucket.take(Duration::ZERO, minute, 60, 2, 2));
        assert!(!bucket.take(Duration::from_millis(999), minute, 60, 2, 1));
        assert!(bucket.take(Duration::from_secs(1), minute, 60, 2, 1));
        assert!(!bucket.take(Duration::from_secs(1), minute, 60, 2, 1));
        assert!(bucket.take(Duration::from_secs(100), minute, 60, 2, 2));
        assert!(!bucket.take(Duration::from_secs(100), minute, 60, 2, 1));
    }

    #[test]
    fn eviction_only_selects_the_oldest_unpinned_source() {
        let key = |n| Source::Ip(Address::V4(n));
        let mut sources = Sources::new(4);
        let mut evictions = 0;
        sources
            .get_or_insert(key(0), &mut evictions)
            .unwrap()
            .sockets = 1;
        sources
            .get_or_insert(key(1), &mut evictions)
            .unwrap()
            .mailboxes = 1;
        sources.get_or_insert(key(2), &mut evictions).unwrap();
        sources.get_or_insert(key(3), &mut evictions).unwrap();
        for n in 4..100 {
            sources.get_or_insert(key(n), &mut evictions).unwrap();
            assert_eq!(sources.entries.len(), 4);
            assert_eq!(sources.get(key(0)).unwrap().sockets, 1);
            assert_eq!(sources.get(key(1)).unwrap().mailboxes, 1);
            assert!(sources.get(key(n - 1)).is_some());
            assert!(sources.get(key(n - 2)).is_none());
        }
        assert_eq!(evictions, 96);
    }

    #[test]
    fn cidrs_match_full_tcp_addresses_before_ipv6_source_aggregation() {
        let cidr: Cidr = "2001:db8:0:1::/96".parse().unwrap();
        assert!(cidr.contains("2001:db8:0:1::1".parse().unwrap()));
        assert!(!cidr.contains("2001:db8:0:1:1::1".parse().unwrap()));
        let all: Cidr = "0.0.0.0/0".parse().unwrap();
        assert!(all.contains("192.0.2.10".parse().unwrap()));
        assert!(!all.contains("2001:db8::1".parse().unwrap()));
        assert!("2001:db8::/129".parse::<Cidr>().is_err());
    }
}
