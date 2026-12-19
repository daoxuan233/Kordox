use super::DenyReason;
use arr_kernel_api::sandbox::{normalize_proxy_host as normalize, OPEN_PROXY_RULE};
use std::{
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr},
};

/// Exact DNS names, or strict subdomains for ".domain" and "*.domain".
/// No rule can contain a port, address literal, URL or path.
#[derive(Default)]
pub struct ConnectPolicy {
    open: bool,
    exact: Vec<String>,
    suffixes: Vec<String>,
    exceptions: Vec<(String, SocketAddr)>,
}

fn invalid_rule() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "Invalid CONNECT allow rule")
}

impl ConnectPolicy {
    /// Decode a prepared sandbox policy, including the kernel-only open mode.
    pub fn new(allow_hosts: &[String]) -> io::Result<Self> {
        if matches!(allow_hosts, [rule] if rule == OPEN_PROXY_RULE) {
            return Ok(Self {
                open: true,
                ..Self::default()
            });
        }
        Self::allowlist(allow_hosts)
    }

    /// User-supplied rules cannot opt into open mode.
    pub fn allowlist(allow_hosts: &[String]) -> io::Result<Self> {
        let mut policy = Self::default();
        for rule in allow_hosts {
            if let Some(suffix) = rule.strip_prefix("*.").or_else(|| rule.strip_prefix('.')) {
                let name = normalize(suffix).ok_or_else(invalid_rule)?;
                policy.suffixes.push(format!(".{name}"));
            } else {
                policy.exact.push(normalize(rule).ok_or_else(invalid_rule)?);
            }
        }
        Ok(policy)
    }

    pub fn allows_host(&self, host: &str) -> bool {
        normalize(host).is_some_and(|host| self.listed(&host))
    }

    fn listed(&self, host: &str) -> bool {
        self.open
            || self.exact.iter().any(|name| name == host)
            || self.suffixes.iter().any(|suffix| host.ends_with(suffix))
    }

    /// Explicit exception for one already-listed name and one private socket.
    /// A suffix, alternate port or different DNS answer never inherits it.
    pub fn allow_private_endpoint(&mut self, host: &str, addr: SocketAddr) -> io::Result<()> {
        let host = normalize(host).ok_or_else(invalid_rule)?;
        let ip = addr.ip().to_canonical();
        if self.open
            || !self.listed(&host)
            || addr.port() == 0
            || public(ip)
            || ip.is_unspecified()
            || ip.is_multicast()
        {
            return Err(invalid_rule());
        }
        self.exceptions.push((host, addr));
        Ok(())
    }

    pub(super) fn check_target(&self, host: &str, port: u16) -> Result<(), DenyReason> {
        if !self.listed(host) {
            return Err(DenyReason::Host);
        }
        if port != 443
            && !self
                .exceptions
                .iter()
                .any(|(name, addr)| name == host && addr.port() == port)
        {
            return Err(DenyReason::Port);
        }
        Ok(())
    }

    /// Reject mixed DNS answers as a whole. The caller must connect to these
    /// checked addresses, never pass the hostname to the connector again.
    pub fn allows_answers(&self, host: &str, port: u16, answers: &[SocketAddr]) -> bool {
        let Some(host) = normalize(host) else {
            return false;
        };
        self.check_target(&host, port).is_ok()
            && !answers.is_empty()
            && answers.iter().all(|answer| {
                answer.port() == port
                    && ((port == 443 && public(answer.ip().to_canonical()))
                        || self
                            .exceptions
                            .iter()
                            .any(|(name, addr)| name == &host && addr == answer))
            })
    }
}

fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => public_v4(ip),
        IpAddr::V6(ip) => {
            // Only global unicast; exclude transition addresses which may
            // tunnel back into an otherwise forbidden IPv4 destination.
            let [first, second, ..] = ip.segments();
            first & 0xe000 == 0x2000
                && first != 0x2002
                && !(first == 0x2001 && (second < 0x0200 || second == 0x0db8))
        }
    }
}

fn public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !ip.is_private()
        && !ip.is_loopback()
        && !ip.is_link_local()
        && !ip.is_documentation()
        && a != 0
        && a < 224
        && !(a == 100 && (64..=127).contains(&b))
        && !(a == 198 && matches!(b, 18 | 19))
        && !(a == 192 && b == 0 && c == 0)
}

pub(super) fn authority(text: &str) -> Result<(String, u16), DenyReason> {
    let (name, port) = text.split_once(':').ok_or(DenyReason::Target)?;
    let name = normalize(name).ok_or(DenyReason::Target)?;
    if port.starts_with('0') || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit()) {
        return Err(DenyReason::Target);
    }
    Ok((name, port.parse().map_err(|_| DenyReason::Target)?))
}
