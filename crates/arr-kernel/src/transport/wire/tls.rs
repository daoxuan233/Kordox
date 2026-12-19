// Controller-side copy of arr-node-wire/src/tls.rs; kept in sync by tests/v12_m3_wire_parity.rs.
use std::sync::Arc;

use arr_cnp::{
    crypto::{auth_error, sha256},
    error::AppError,
    rpc::{negotiate_protocol, version_unsupported, PROTOCOL_VERSION, SUPPORTED_PROTOCOLS},
};
use tokio_rustls::rustls::{
    self,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{ring, verify_tls13_signature_with_raw_key},
    pki_types::{
        CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, SubjectPublicKeyInfoDer,
        UnixTime,
    },
    server::AlwaysResolvesServerRawPublicKeys,
    sign::CertifiedKey,
    version::TLS13,
    ClientConfig, DigitallySignedStruct, ServerConfig, SignatureScheme,
};

// RFC 8410 Ed25519 SubjectPublicKeyInfo, followed by the 32 raw key bytes.
const ED25519_PREFIX: &[u8] = &[
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0,
];
pub(crate) fn exporter(protocol: &str) -> &[u8] {
    if protocol == PROTOCOL_VERSION {
        b"EXPORTER-Arrangement-Studio-CNP-0.2"
    } else {
        b"EXPORTER-Arrangement-Studio-CNP-0.1"
    }
}

pub(crate) fn protocol(alpn: Option<&[u8]>) -> Result<&'static str, AppError> {
    alpn.and_then(|value| std::str::from_utf8(value).ok())
        .and_then(|version| negotiate_protocol(SUPPORTED_PROTOCOLS, &[version]))
        .ok_or_else(version_unsupported)
}

fn alpn() -> Vec<Vec<u8>> {
    SUPPORTED_PROTOCOLS
        .iter()
        .map(|version| version.as_bytes().to_vec())
        .collect()
}

pub(crate) fn peer_fingerprint(cert: &CertificateDer<'_>) -> Result<String, rustls::Error> {
    let raw = cert
        .as_ref()
        .strip_prefix(ED25519_PREFIX)
        .filter(|raw| raw.len() == 32)
        .ok_or_else(tls_error)?;
    Ok(sha256(raw))
}

pub fn server_config(key: Vec<u8>) -> Result<Arc<ServerConfig>, AppError> {
    let provider = Arc::new(ring::default_provider());
    let key = provider
        .key_provider
        .load_private_key(PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key)))
        .map_err(|_| auth_error())?;
    let public = key.public_key().ok_or_else(auth_error)?;
    let cert = CertifiedKey::new(vec![CertificateDer::from(public.as_ref().to_vec())], key);
    let mut config = ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&TLS13])
        .map_err(|_| auth_error())?
        .with_no_client_auth()
        .with_cert_resolver(Arc::new(AlwaysResolvesServerRawPublicKeys::new(Arc::new(
            cert,
        ))));
    config.alpn_protocols = alpn();
    config.send_tls13_tickets = 0;
    Ok(Arc::new(config))
}

pub(crate) fn client_config(expected: Option<&str>) -> Result<Arc<ClientConfig>, AppError> {
    let mut config = ClientConfig::builder_with_provider(Arc::new(ring::default_provider()))
        .with_protocol_versions(&[&TLS13])
        .map_err(|_| auth_error())?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(PinnedKey(expected.map(str::to_owned))))
        .with_no_client_auth();
    config.alpn_protocols = alpn();
    Ok(Arc::new(config))
}

#[derive(Debug)]
struct PinnedKey(Option<String>);

impl ServerCertVerifier for PinnedKey {
    fn verify_server_cert(
        &self,
        cert: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        _name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let actual = peer_fingerprint(cert)?;
        if !chain.is_empty() || self.0.as_ref().is_some_and(|expected| *expected != actual) {
            return Err(tls_error());
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature_with_raw_key(
            message,
            &SubjectPublicKeyInfoDer::from(cert.as_ref()),
            signature,
            &ring::default_provider().signature_verification_algorithms,
        )
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(tls_error())
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        vec![SignatureScheme::ED25519]
    }

    fn requires_raw_public_keys(&self) -> bool {
        true
    }
}

fn tls_error() -> rustls::Error {
    rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer)
}
