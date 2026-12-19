use std::{fs, path::Path};

use arr_kernel_api::companion::{FrameKind, CCP_FRAME_VERSION, CCP_MAX_FRAME_BYTES};
use arr_mod_companion::{validate_frame, FrameError};
use serde::Deserialize;

#[derive(Deserialize)]
struct Vectors {
    schema: String,
    frames: Vec<Vector>,
}

#[derive(Deserialize)]
struct Vector {
    name: String,
    valid: bool,
    #[serde(flatten)]
    input: Input,
    kind: Option<String>,
    error: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Input {
    Literal {
        hex: String,
    },
    Filled {
        prefix_hex: String,
        fill_hex: String,
        len: usize,
    },
}

#[test]
fn validates_repository_frame_vectors() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../arr-ccp/vectors/frame-v1.json");
    let vectors: Vectors = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(vectors.schema, "kordox.ccp-frame/1");

    let mut boundaries = [false; 2];
    let mut kinds = [false; 3];
    for vector in vectors.frames {
        let bytes = match vector.input {
            Input::Literal { hex } => hex::decode(hex).unwrap(),
            Input::Filled {
                prefix_hex,
                fill_hex,
                len,
            } => {
                let mut bytes = hex::decode(prefix_hex).unwrap();
                let fill = hex::decode(fill_hex).unwrap();
                assert_eq!(fill.len(), 1);
                assert!(bytes.len() <= len);
                bytes.resize(len, fill[0]);
                bytes
            }
        };
        let expected = match (
            vector.valid,
            vector.kind.as_deref(),
            vector.error.as_deref(),
        ) {
            (true, Some("noise_handshake"), None) => Ok(FrameKind::NoiseHandshake),
            (true, Some("noise_transport"), None) => Ok(FrameKind::NoiseTransport),
            (true, Some("close"), None) => Ok(FrameKind::Close),
            (false, None, Some("Empty")) => Err(FrameError::Empty),
            (false, None, Some("Short")) => Err(FrameError::Short),
            (false, None, Some("TooLarge")) => Err(FrameError::TooLarge),
            (false, None, Some("BadVersion")) => Err(FrameError::BadVersion),
            (false, None, Some("UnknownKind")) => Err(FrameError::UnknownKind),
            _ => panic!("invalid vector metadata: {}", vector.name),
        };
        match vector.name.as_str() {
            "max-frame" => {
                assert_eq!(bytes.len(), CCP_MAX_FRAME_BYTES);
                assert!(expected.is_ok());
                boundaries[0] = true;
            }
            "oversize-frame" => {
                assert_eq!(bytes.len(), CCP_MAX_FRAME_BYTES + 1);
                assert_eq!(expected, Err(FrameError::TooLarge));
                boundaries[1] = true;
            }
            _ => {}
        }
        if let Ok(kind) = expected {
            assert_eq!(bytes[..2], [CCP_FRAME_VERSION, kind as u8]);
            kinds[match kind {
                FrameKind::NoiseHandshake => 0,
                FrameKind::NoiseTransport => 1,
                FrameKind::Close => 2,
            }] = true;
        }
        assert_eq!(validate_frame(&bytes), expected, "{}", vector.name);
    }
    assert_eq!(boundaries, [true; 2]);
    assert_eq!(kinds, [true; 3]);
}
