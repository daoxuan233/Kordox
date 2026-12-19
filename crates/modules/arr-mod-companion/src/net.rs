use std::{io, net::IpAddr, sync::Arc, time::Duration};

use arr_kernel_api::companion::{TransportError, TransportErrorKind::*};
use hyper::{header::HOST, Request};
use rustls::{pki_types::ServerName, ClientConfig, RootCertStore};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
};
use tokio_rustls::TlsConnector;
use url::{Host, Position, Url};

use crate::error;

pub(crate) const IO_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}
pub(crate) type BoxStream = Box<dyn Stream>;

pub(crate) fn endpoint(
    value: &str,
    schemes: &[&str],
    detail: &'static str,
) -> Result<Url, TransportError> {
    Url::parse(value)
        .ok()
        .filter(|url| {
            schemes.contains(&url.scheme())
                && url.host().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.fragment().is_none()
        })
        .ok_or_else(|| error(ConfigInvalid, detail))
}

pub(crate) fn loopback_ip(url: &Url) -> Option<IpAddr> {
    match url.host()? {
        Host::Domain("localhost") => Some(std::net::Ipv4Addr::LOCALHOST.into()),
        Host::Ipv4(ip) if ip.is_loopback() => Some(ip.into()),
        Host::Ipv6(ip) if ip.is_loopback() => Some(ip.into()),
        _ => None,
    }
}

pub(crate) fn host(url: &Url) -> &str {
    url.host_str()
        .expect("validated endpoint")
        .trim_matches(['[', ']'])
}

pub(crate) fn port(url: &Url) -> u16 {
    url.port_or_known_default()
        .expect("validated endpoint scheme")
}

pub(crate) fn default_roots() -> RootCertStore {
    RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned())
}

pub(crate) fn client_tls(roots: RootCertStore) -> Arc<ClientConfig> {
    Arc::new(
        ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .expect("ring supports the default TLS versions")
            .with_root_certificates(roots)
            .with_no_client_auth(),
    )
}

pub(crate) async fn connect(
    url: &Url,
    tls: &Arc<ClientConfig>,
) -> Result<BoxStream, TransportError> {
    if url.scheme() == "ws" {
        let ip = loopback_ip(url)
            .ok_or_else(|| error(ConfigInvalid, "plaintext WebSocket is loopback-only"))?;
        let stream = TcpStream::connect((ip, port(url)))
            .await
            .map_err(|_| error(Unavailable, "loopback connection failed"))?;
        let _ = stream.set_nodelay(true);
        return Ok(Box::new(stream));
    }

    let name = ServerName::try_from(host(url).to_owned())
        .map_err(|_| error(ConfigInvalid, "invalid TLS server name"))?;
    let stream = TcpStream::connect((host(url), port(url)))
        .await
        .map_err(|_| error(Unavailable, "TCP connection failed"))?;
    let _ = stream.set_nodelay(true);
    let stream = TlsConnector::from(tls.clone())
        .connect(name, stream)
        .await
        .map_err(tls_error)?;
    Ok(Box::new(stream))
}

fn tls_error(err: io::Error) -> TransportError {
    let cause = err
        .get_ref()
        .and_then(|cause| cause.downcast_ref::<rustls::Error>());
    match cause {
        Some(rustls::Error::InvalidCertificate(_) | rustls::Error::NoCertificatesPresented) => {
            error(ConfigInvalid, "TLS server certificate validation failed")
        }
        _ => error(Unavailable, "TLS connection failed"),
    }
}

pub(crate) fn path_and_query(url: &Url) -> &str {
    &url[Position::BeforePath..Position::AfterQuery]
}

pub(crate) fn request(url: &Url) -> hyper::http::request::Builder {
    Request::builder()
        .uri(path_and_query(url))
        .header(HOST, &url[Position::BeforeHost..Position::AfterPort])
}
