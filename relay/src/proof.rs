use ring::hmac;

#[derive(Clone, Copy, Eq, PartialEq)]
pub enum Role {
    Gw,
    Dev,
}

impl Role {
    pub(crate) fn index(self) -> usize {
        match self {
            Self::Gw => 0,
            Self::Dev => 1,
        }
    }
}

fn message(role: Role, minute: u64) -> ([u8; 28], usize) {
    let prefix: &[u8] = match role {
        Role::Gw => b"kordox-relay-v1\x1fgw\x1f",
        Role::Dev => b"kordox-relay-v1\x1fdev\x1f",
    };
    let mut message = [0; 28];
    let len = prefix.len() + 8;
    message[..prefix.len()].copy_from_slice(prefix);
    message[prefix.len()..len].copy_from_slice(&minute.to_be_bytes());
    (message, len)
}

pub fn verify(auth: &[u8; 32], role: Role, minute: u64, now: u64, proof: &[u8; 32]) -> bool {
    let (message, len) = message(role, minute);
    minute.abs_diff(now) <= 1
        && hmac::verify(
            &hmac::Key::new(hmac::HMAC_SHA256, auth),
            &message[..len],
            proof,
        )
        .is_ok()
}

pub(crate) fn same_registration(stored: &[u8; 32], offered: &[u8; 32]) -> bool {
    let label = b"kordox-relay-registration-v1";
    let tag = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, offered), label);
    hmac::verify(
        &hmac::Key::new(hmac::HMAC_SHA256, stored),
        label,
        tag.as_ref(),
    )
    .is_ok()
}
