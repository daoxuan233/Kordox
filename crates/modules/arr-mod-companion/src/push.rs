use std::{
    fmt,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

use arr_kernel_api::companion::{
    PushOutcome, PushSender, PushTarget, TransportError, TransportErrorKind::*,
};
use base64::{
    engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD},
    Engine,
};
use http_body_util::Full;
use hyper::{
    body::Bytes,
    client::conn::http1,
    header::{HeaderValue, AUTHORIZATION, CONNECTION, CONTENT_ENCODING, CONTENT_TYPE},
    Method, StatusCode,
};
use hyper_util::rt::TokioIo;
use ring::{
    aead, agreement, hkdf,
    rand::{SecureRandom, SystemRandom},
    signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING},
};
use rustls::{ClientConfig, RootCertStore};
use tokio::time;
use url::Url;

use crate::{
    error,
    net::{self, IO_TIMEOUT},
};

const MAX_PAYLOAD: usize = 64;
const RECORD_SIZE: u32 = 4096;
const JWT_LIFETIME_SECS: u64 = 12 * 60 * 60;

/// HTTPS Web Push delivery using an in-memory VAPID signing key.
pub struct WebPushSender {
    signing: EcdsaKeyPair,
    subject: String,
    tls: Arc<ClientConfig>,
}

impl fmt::Debug for WebPushSender {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WebPushSender").finish_non_exhaustive()
    }
}

impl WebPushSender {
    /// Inject the VAPID key as PKCS#8 DER and a mailto or HTTPS contact URI.
    pub fn new(vapid_pkcs8: &[u8], subject: &str) -> Result<Self, TransportError> {
        let valid_contact = Url::parse(subject).is_ok_and(|uri| {
            uri.fragment().is_none()
                && match uri.scheme() {
                    "mailto" => uri.path().contains('@') && uri.query().is_none(),
                    "https" => {
                        uri.host().is_some()
                            && uri.username().is_empty()
                            && uri.password().is_none()
                    }
                    _ => false,
                }
        });
        if !valid_contact {
            return Err(error(ConfigInvalid, "invalid VAPID contact URI"));
        }
        let signing = EcdsaKeyPair::from_pkcs8(
            &ECDSA_P256_SHA256_FIXED_SIGNING,
            vapid_pkcs8,
            &SystemRandom::new(),
        )
        .map_err(|_| error(ConfigInvalid, "invalid VAPID P-256 key"))?;
        Ok(Self {
            signing,
            subject: subject.into(),
            tls: net::client_tls(net::default_roots()),
        })
    }

    /// Use a caller-provisioned trust store instead of the bundled public roots.
    pub fn with_roots(mut self, roots: RootCertStore) -> Self {
        self.tls = net::client_tls(roots);
        self
    }

    fn authorization(
        &self,
        endpoint: &Url,
        rng: &SystemRandom,
    ) -> Result<HeaderValue, TransportError> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| error(Unavailable, "system clock predates the Unix epoch"))?;
        let claims = serde_json::json!({
            "aud": endpoint.origin().ascii_serialization(),
            "exp": now.as_secs() + JWT_LIFETIME_SECS,
            "sub": self.subject,
        });
        let jwt_header = URL_SAFE_NO_PAD.encode(br#"{"typ":"JWT","alg":"ES256"}"#);
        let claims = URL_SAFE_NO_PAD.encode(claims.to_string());
        let jwt = format!("{jwt_header}.{claims}");
        let signature = self
            .signing
            .sign(rng, jwt.as_bytes())
            .map_err(|_| error(Unavailable, "VAPID signing failed"))?;
        let signature = URL_SAFE_NO_PAD.encode(signature.as_ref());
        let public = URL_SAFE_NO_PAD.encode(self.signing.public_key().as_ref());
        let mut header =
            HeaderValue::from_str(&format!("vapid t={jwt}.{signature}, k={public}"))
                .map_err(|_| error(Unavailable, "VAPID authorization could not be encoded"))?;
        header.set_sensitive(true);
        Ok(header)
    }
}

#[async_trait::async_trait]
impl PushSender for WebPushSender {
    async fn deliver(
        &self,
        target: PushTarget,
        payload: Vec<u8>,
        ttl_secs: u32,
    ) -> Result<PushOutcome, TransportError> {
        let endpoint = net::endpoint(&target.endpoint, &["https"], "push endpoint must be HTTPS")?;
        if net::port(&endpoint) == 0 {
            return Err(error(ConfigInvalid, "invalid push endpoint port"));
        }
        // Only L2 chooses the contents of this opaque notification payload.
        if payload.len() > MAX_PAYLOAD {
            return Err(error(FrameRejected, "push payload exceeds 64 bytes"));
        }
        let receiver = decode::<65>(&target.p256dh, "invalid push subscription public key")?;
        if receiver[0] != 0x04 {
            return Err(error(
                ConfigInvalid,
                "push subscription public key must be uncompressed",
            ));
        }
        let auth = decode::<16>(
            &target.auth,
            "invalid push subscription authentication value",
        )?;
        let rng = SystemRandom::new();
        let body = encrypt(payload, &receiver, &auth, &rng)?;
        let request = net::request(&endpoint)
            .method(Method::POST)
            .header(CONNECTION, "close")
            .header(CONTENT_ENCODING, "aes128gcm")
            .header(CONTENT_TYPE, "application/octet-stream")
            .header("ttl", ttl_secs.to_string())
            .header(AUTHORIZATION, self.authorization(&endpoint, &rng)?)
            .body(Full::new(Bytes::from(body)))
            .map_err(|_| error(ConfigInvalid, "invalid push request"))?;

        // Send once to the subscribed origin. Never follow redirects with the
        // subscription URL, encrypted body, or authorization.
        let response = time::timeout(IO_TIMEOUT, async {
            let stream = net::connect(&endpoint, &self.tls).await?;
            let (mut sender, connection) = http1::Builder::new()
                .max_buf_size(16 * 1024)
                .handshake(TokioIo::new(stream))
                .await
                .map_err(|_| push_unavailable())?;
            let mut response = std::pin::pin!(sender.send_request(request));
            let status = tokio::select! {
                result = &mut response => result,
                _ = connection => response.await,
            }
            .map_err(|_| push_unavailable())?
            .status();
            Ok::<_, TransportError>(status)
        })
        .await;
        match response {
            Ok(Ok(StatusCode::NOT_FOUND | StatusCode::GONE)) => Ok(PushOutcome::Gone),
            Ok(Ok(status)) if status.is_success() => Ok(PushOutcome::Delivered),
            Ok(Ok(status))
                if status.is_server_error()
                    || matches!(
                        status,
                        StatusCode::TOO_MANY_REQUESTS | StatusCode::REQUEST_TIMEOUT
                    ) =>
            {
                Ok(PushOutcome::Retry)
            }
            Ok(Ok(_)) => Err(error(Unavailable, "push service rejected the request")),
            Ok(Err(err)) if err.kind == ConfigInvalid => Err(err),
            _ => Ok(PushOutcome::Retry),
        }
    }
}

fn push_unavailable() -> TransportError {
    error(Unavailable, "push HTTP connection failed")
}

fn decode<const N: usize>(value: &str, detail: &'static str) -> Result<[u8; N], TransportError> {
    let mut output = [0; N];
    let unpadded = (N * 8).div_ceil(6);
    let engine = match value.len() {
        len if len == unpadded => URL_SAFE_NO_PAD,
        len if len == N.div_ceil(3) * 4 => URL_SAFE,
        _ => return Err(error(ConfigInvalid, detail)),
    };
    if matches!(engine.decode_slice(value, &mut output), Ok(len) if len == N) {
        Ok(output)
    } else {
        Err(error(ConfigInvalid, detail))
    }
}

fn encrypt(
    mut record: Vec<u8>,
    receiver: &[u8; 65],
    auth: &[u8; 16],
    rng: &SystemRandom,
) -> Result<Vec<u8>, TransportError> {
    let mut salt = [0; 16];
    rng.fill(&mut salt).map_err(|_| encryption_failed())?;
    let ephemeral = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, rng)
        .map_err(|_| encryption_failed())?;
    let sender = ephemeral
        .compute_public_key()
        .map_err(|_| encryption_failed())?;
    let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, receiver);
    let ikm = agreement::agree_ephemeral(ephemeral, &peer, |shared| {
        let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, auth).extract(shared);
        expand::<32>(&prk, &[b"WebPush: info\0", receiver, sender.as_ref()])
    })
    .map_err(|_| error(ConfigInvalid, "invalid push subscription public key"))??;
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, &salt).extract(&ikm);
    let key = expand::<16>(&prk, &[b"Content-Encoding: aes128gcm\0"])?;
    let nonce = expand::<12>(&prk, &[b"Content-Encoding: nonce\0"])?;
    let key = aead::UnboundKey::new(&aead::AES_128_GCM, &key).map_err(|_| encryption_failed())?;

    // The delimiter 2 marks the final (and only) record. The nonce uses index zero.
    record.push(2);
    aead::LessSafeKey::new(key)
        .seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(nonce),
            aead::Aad::empty(),
            &mut record,
        )
        .map_err(|_| encryption_failed())?;

    let mut body = Vec::with_capacity(86 + record.len());
    body.extend_from_slice(&salt);
    body.extend_from_slice(&RECORD_SIZE.to_be_bytes());
    body.push(65);
    body.extend_from_slice(sender.as_ref());
    body.extend_from_slice(&record);
    Ok(body)
}

struct KeyLen(usize);

impl hkdf::KeyType for KeyLen {
    fn len(&self) -> usize {
        self.0
    }
}

fn expand<const N: usize>(prk: &hkdf::Prk, info: &[&[u8]]) -> Result<[u8; N], TransportError> {
    let mut output = [0; N];
    prk.expand(info, KeyLen(N))
        .and_then(|output_key| output_key.fill(&mut output))
        .map_err(|_| encryption_failed())?;
    Ok(output)
}

fn encryption_failed() -> TransportError {
    error(Unavailable, "push message encryption failed")
}
