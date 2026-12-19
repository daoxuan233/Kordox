#![forbid(unsafe_code)]

use kordox_relay::{
    frame::{self, FrameError, Kind},
    proof::{self, Role},
};
use ring::hkdf;
use std::collections::BTreeMap;

const VECTORS: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/tests/fixtures/frame-v1.json"
));

// The golden file uses flat objects with ASCII strings, booleans and integers.
// Reject any unsupported syntax rather than silently dropping a vector.
struct Reader<'a>(&'a str);

impl<'a> Reader<'a> {
    fn eat(&mut self, token: &str) -> bool {
        self.0 = self.0.trim_start();
        if let Some(rest) = self.0.strip_prefix(token) {
            self.0 = rest;
            true
        } else {
            false
        }
    }

    fn expect(&mut self, token: &str) {
        assert!(self.eat(token), "expected {token}");
    }

    fn string(&mut self) -> &'a str {
        self.expect("\"");
        let (text, rest) = self.0.split_once('"').expect("terminated string");
        assert!(text
            .bytes()
            .all(|byte| (0x20..=0x7e).contains(&byte) && byte != b'\\'));
        self.0 = rest;
        text
    }

    fn scalar(&mut self) -> &'a str {
        self.0 = self.0.trim_start();
        if self.0.starts_with('"') {
            return self.string();
        }
        let len = self
            .0
            .find(|ch: char| !ch.is_ascii_alphanumeric())
            .expect("scalar delimiter");
        let (value, rest) = self.0.split_at(len);
        assert!(matches!(value, "true" | "false") || value.parse::<u64>().is_ok());
        self.0 = rest;
        value
    }

    fn records(&mut self) -> Vec<BTreeMap<&'a str, &'a str>> {
        self.expect("[");
        let mut records = Vec::new();
        loop {
            self.expect("{");
            let mut record = BTreeMap::new();
            loop {
                let name = self.string();
                self.expect(":");
                assert!(record.insert(name, self.scalar()).is_none());
                if !self.eat(",") {
                    break;
                }
            }
            self.expect("}");
            records.push(record);
            if !self.eat(",") {
                break;
            }
        }
        self.expect("]");
        records
    }
}

fn hex(input: &str) -> Vec<u8> {
    assert!(input.len().is_multiple_of(2));
    (0..input.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&input[index..index + 2], 16).unwrap())
        .collect()
}

#[test]
fn frame_and_role_proof_vectors() {
    let mut input = Reader(VECTORS);
    input.expect("{");
    let mut seen = std::collections::BTreeSet::new();
    loop {
        let field = input.string();
        assert!(seen.insert(field));
        input.expect(":");
        match field {
            "schema" => assert_eq!(input.string(), "kordox.ccp-frame/1"),
            "frames" => {
                for record in input.records() {
                    let bytes = if let Some(encoded) = record.get("hex") {
                        hex(encoded)
                    } else {
                        let mut bytes = hex(record["prefix_hex"]);
                        let [fill]: [u8; 1] = hex(record["fill_hex"]).try_into().unwrap();
                        let len = record["len"].parse().unwrap();
                        assert!(len >= bytes.len());
                        bytes.resize(len, fill);
                        bytes
                    };
                    let expected = match record["valid"] {
                        "true" => Ok(match record["kind"] {
                            "noise_handshake" => Kind::NoiseHandshake,
                            "noise_transport" => Kind::NoiseTransport,
                            "close" => Kind::Close,
                            other => panic!("unexpected kind: {other}"),
                        }),
                        "false" => Err(match record["error"] {
                            "Empty" => FrameError::Empty,
                            "Short" => FrameError::Short,
                            "BadVersion" => FrameError::BadVersion,
                            "UnknownKind" => FrameError::UnknownKind,
                            "TooLarge" => FrameError::TooLarge,
                            other => panic!("unexpected error: {other}"),
                        }),
                        other => panic!("unexpected validity: {other}"),
                    };
                    assert_eq!(frame::validate(&bytes), expected, "{}", record["name"]);
                }
            }
            "role_proof" => {
                for record in input.records() {
                    let prk =
                        hkdf::Salt::new(hkdf::HKDF_SHA256, &[]).extract(&hex(record["h_pair_hex"]));
                    let mut auth = [0; 32];
                    prk.expand(&[b"kordox-relay-mailbox-v1"], hkdf::HKDF_SHA256)
                        .unwrap()
                        .fill(&mut auth)
                        .unwrap();
                    assert_eq!(
                        auth.as_slice(),
                        hex(record["mailbox_auth_hex"]),
                        "{}",
                        record["name"]
                    );
                    let role = match record["role"] {
                        "gw" => Role::Gw,
                        "dev" => Role::Dev,
                        other => panic!("unexpected role: {other}"),
                    };
                    let minute = record["minute"].parse().unwrap();
                    let tag = hex(record["role_proof_hex"]).try_into().unwrap();
                    assert!(
                        proof::verify(&auth, role, minute, minute, &tag),
                        "{}",
                        record["name"]
                    );
                }
            }
            other => panic!("unexpected field: {other}"),
        }
        if !input.eat(",") {
            break;
        }
    }
    input.expect("}");
    assert!(input.0.trim().is_empty());
    assert_eq!(seen.len(), 3);
}
