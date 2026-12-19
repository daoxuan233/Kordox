use std::{path::Path, sync::Arc};

use anyhow::{anyhow, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use ring::{
    digest::{digest, SHA256},
    rand::SystemRandom,
    signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING},
};
use rustls::{
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer},
    ServerConfig,
};

pub struct Identity {
    pub server: Arc<ServerConfig>,
    pub spki: String,
}

pub fn load(dir: &Path, name: &str, generate_missing: bool) -> Result<Option<Identity>> {
    let cert = dir.join(format!("{name}.cert.der"));
    let key = dir.join(format!("{name}.key.der"));
    let (cert, key) = if cert.try_exists()? || key.try_exists()? {
        (
            CertificateDer::from(std::fs::read(cert)?),
            PrivateKeyDer::try_from(std::fs::read(key)?).map_err(|_| anyhow!("invalid TLS key"))?,
        )
    } else if generate_missing {
        generate()?
    } else {
        return Ok(None);
    };
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let signing = provider.key_provider.load_private_key(key.clone_key())?;
    let public = signing
        .public_key()
        .ok_or_else(|| anyhow!("missing TLS public key"))?;
    let spki = STANDARD.encode(digest(&SHA256, public.as_ref()));
    // with_single_cert also checks that the certificate matches the signing key.
    let server = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(vec![cert], key)?;
    Ok(Some(Identity {
        server: Arc::new(server),
        spki,
    }))
}

// Fixture-only certificate envelope. ring generates the key and signs the TBS
// sequence; no private test key or certificate is checked in.
fn der(tag: u8, fields: &[&[u8]]) -> Vec<u8> {
    let size = fields.iter().map(|field| field.len()).sum::<usize>();
    let mut out = vec![tag];
    if size < 128 {
        out.push(size as u8);
    } else if size < 256 {
        out.extend([0x81, size as u8]);
    } else {
        out.extend([0x82, (size >> 8) as u8, size as u8]);
    }
    for field in fields {
        out.extend_from_slice(field);
    }
    out
}

pub fn generate() -> Result<(CertificateDer<'static>, PrivateKeyDer<'static>)> {
    let rng = SystemRandom::new();
    let algorithm = &ECDSA_P256_SHA256_ASN1_SIGNING;
    let key = EcdsaKeyPair::generate_pkcs8(algorithm, &rng)
        .map_err(|_| anyhow!("could not generate fixture identity"))?;
    let identity = EcdsaKeyPair::from_pkcs8(algorithm, key.as_ref(), &rng)
        .map_err(|_| anyhow!("could not open fixture identity"))?;
    let signing = b"\x30\x0a\x06\x08\x2a\x86\x48\xce\x3d\x04\x03\x02";
    let name = b"\x30\x14\x31\x12\x30\x10\x06\x03\x55\x04\x03\x0c\x09localhost";
    let validity = b"\x30\x1e\x17\x0d240101000000Z\x17\x0d490101000000Z";
    // SAN extnValue contains a GeneralNames sequence with one iPAddress.
    let san = der(0x30, &[b"\x87\x04\x7f\x00\x00\x01"]);
    let ext = der(0x30, &[b"\x06\x03\x55\x1d\x11", &der(0x04, &[&san])]);
    let extensions = der(0xa3, &[&der(0x30, &[&ext])]);
    let spki = der(
        0x30,
        &[
            b"\x30\x13\x06\x07\x2a\x86\x48\xce\x3d\x02\x01\x06\x08\x2a\x86\x48\xce\x3d\x03\x01\x07",
            &der(0x03, &[&[0], identity.public_key().as_ref()]),
        ],
    );
    let tbs = der(
        0x30,
        &[
            b"\xa0\x03\x02\x01\x02",
            b"\x02\x01\x01",
            signing,
            name,
            validity,
            name,
            &spki,
            &extensions,
        ],
    );
    let signature = identity
        .sign(&rng, &tbs)
        .map_err(|_| anyhow!("could not sign fixture certificate"))?;
    let cert = CertificateDer::from(der(
        0x30,
        &[&tbs, signing, &der(0x03, &[&[0], signature.as_ref()])],
    ));
    Ok((
        cert,
        PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key.as_ref().to_vec())),
    ))
}
