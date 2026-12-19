use ring::{hkdf, hmac};

struct Length(usize);
impl hkdf::KeyType for Length {
    fn len(&self) -> usize {
        self.0
    }
}

fn expand<const N: usize>(h: &[u8; 32], info: &[u8]) -> [u8; N] {
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, &[]).extract(h);
    let mut out = [0; N];
    prk.expand(&[info], Length(N))
        .expect("fixed HKDF length")
        .fill(&mut out)
        .expect("exact HKDF output buffer");
    out
}

pub fn sas_code(h: &[u8; 32]) -> String {
    format!(
        "{:06}",
        u32::from_be_bytes(expand(h, b"kordox-sas-v1")) % 1_000_000
    )
}

pub fn session_id(h: &[u8; 32]) -> [u8; 16] {
    expand(h, b"kordox-session-v1")
}

pub fn mailbox_auth_key(h_pair: &[u8; 32]) -> [u8; 32] {
    expand(h_pair, b"kordox-relay-mailbox-v1")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Gateway,
    Device,
}

pub fn role_proof(key: &[u8; 32], role: Role, minute: u64) -> [u8; 32] {
    let key = hmac::Key::new(hmac::HMAC_SHA256, key);
    let mut mac = hmac::Context::with_key(&key);
    mac.update(b"kordox-relay-v1\x1f");
    mac.update(match role {
        Role::Gateway => b"gw\x1f",
        Role::Device => b"dev\x1f",
    });
    mac.update(&minute.to_be_bytes());
    mac.sign().as_ref().try_into().expect("HMAC-SHA256")
}
