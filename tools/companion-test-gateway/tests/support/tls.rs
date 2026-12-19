use std::sync::Arc;

use anyhow::Result;
use rustls::{pki_types::ServerName, ClientConfig, RootCertStore, ServerConfig};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;

pub fn identity() -> Result<(Arc<ServerConfig>, RootCertStore)> {
    let (cert, key) = companion_test_gateway::tls::generate()?;
    let mut roots = RootCertStore::empty();
    roots.add(cert.clone())?;
    let server =
        ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)?;
    Ok((Arc::new(server), roots))
}

pub async fn connect(
    addr: std::net::SocketAddr,
    roots: RootCertStore,
) -> Result<tokio_rustls::client::TlsStream<TcpStream>> {
    let client =
        ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()?
            .with_root_certificates(roots)
            .with_no_client_auth();
    let tcp = TcpStream::connect(addr).await?;
    tcp.set_nodelay(true)?;
    Ok(TlsConnector::from(Arc::new(client))
        .connect(ServerName::from(addr.ip()), tcp)
        .await?)
}
