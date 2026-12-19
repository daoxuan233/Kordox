use std::path::Path;

use crate::transport::wire::wire::{challenge, Session, Wire};
use arr_cnp::{
    crypto::{auth_error, valid_pair_code, verify, Identity},
    node::{PairRequest, PairResponse, NODE_PAIR},
    rpc::{check_protocol, protocol_at_least, version_unsupported, LEGACY_PROTOCOL_VERSION},
};
use arr_types::error::AppError;

use super::cnp::{node_info_record, CnpTransport};
use crate::{
    devices::DevicePairLanReq,
    storage::{
        repo::devices::{DeviceEndpoint, DeviceRecord},
        Storage,
    },
};

pub struct LanNodeTransport(pub(super) CnpTransport);

impl LanNodeTransport {
    pub fn with_exec(mut self, exec: arr_kernel_api::exec::ExecServices) -> Self {
        self.0.exec = std::sync::Arc::new(arc_swap::ArcSwap::from_pointee(exec));
        self
    }

    pub fn new(storage: Storage, data: &Path) -> Self {
        Self(CnpTransport::new(storage, data, super::cnp::Channel::Lan))
    }

    /// Deliver a bundle to a registered LAN device before starting a job.
    pub async fn transfer_context(
        &self,
        device_id: &str,
        span_id: &str,
        manifest: &arr_kernel_api::context::ContextManifest,
        provider: std::sync::Arc<dyn arr_kernel_api::context::ContextBundleProvider>,
    ) -> Result<usize, AppError> {
        self.0
            .transfer_context(device_id, span_id, manifest, provider)
            .await
    }

    pub async fn pair_device(&self, req: DevicePairLanReq) -> Result<DeviceRecord, AppError> {
        if !valid_pair_code(&req.pair_code) {
            return Err(auth_error());
        }
        let endpoint = DeviceEndpoint::Lan {
            address: req.address,
        };
        endpoint.validate()?;
        let identity = self.0.controller_identity()?;
        let floor = match req.fingerprint.as_deref() {
            Some(pin) => self.0.storage.cnp_protocol_floor(pin).await?,
            None => LEGACY_PROTOCOL_VERSION,
        };
        let (wire, peer) = Wire::connect_with_minimum(
            address(&endpoint)?,
            &identity,
            req.fingerprint.as_deref(),
            floor,
        )
        .await?;
        let mut session = Session::new(wire);
        let protocol = session.protocol();
        // An unpinned loopback connection still has a fingerprint after TLS.
        let floor = self
            .0
            .storage
            .cnp_protocol_floor(&peer.node.device_id)
            .await?;
        if !protocol_at_least(protocol, floor) {
            return Err(version_unsupported());
        }
        session.check_hello(&peer.node).await?;
        if !peer.paired {
            let pubkey = identity.public_key();
            let result: PairResponse = session
                .call(
                    NODE_PAIR,
                    PairRequest {
                        code: req.pair_code,
                        signature: identity.sign(&challenge(
                            protocol,
                            &[],
                            b"pair",
                            &peer.transcript,
                            &pubkey,
                        )),
                        pubkey: pubkey.clone(),
                    },
                )
                .await?;
            if result.controller_id != identity.fingerprint()
                || result.node.pubkey != peer.node.pubkey
                || result.node.device_id != peer.node.device_id
            {
                return Err(auth_error());
            }
            check_protocol(
                protocol,
                &result.node.protocol_version,
                &result.node.protocols,
            )?;
            verify(
                &peer.node.pubkey,
                &challenge(protocol, &[], b"paired", &peer.transcript, &pubkey),
                &result.signature,
            )?;
        }
        super::ssh::check(&mut session).await?;
        self.0
            .storage
            .record_cnp_protocol(&peer.node.device_id, protocol)
            .await?;
        let record = node_info_record(peer.node, endpoint);
        // Persist the pin first. A probe failure after a successful one-time
        // pairing can then be retried through the registered device.
        let record = self.0.storage.upsert_device(record, None).await?;
        let probes = self
            .0
            .refresh_probe(&mut session, &record.id, &record.id)
            .await?;
        self.0.storage.upsert_device(record, Some(probes)).await
    }
}

pub(super) async fn session(
    storage: &Storage,
    record: &DeviceRecord,
    identity: &Identity,
) -> Result<Session, AppError> {
    let (wire, peer) = Wire::connect_with_minimum(
        address(&record.endpoint)?,
        identity,
        Some(&record.id),
        storage.cnp_protocol_floor(&record.id).await?,
    )
    .await?;
    if !peer.paired || record.pubkey.as_deref() != Some(peer.node.pubkey.as_str()) {
        return Err(auth_error());
    }
    let mut session = Session::new(wire);
    session.check_hello(&peer.node).await?;
    super::ssh::check(&mut session).await?;
    super::cnp::grant(&mut session).await?;
    storage
        .record_cnp_protocol(&record.id, session.protocol())
        .await?;
    Ok(session)
}

fn address(endpoint: &DeviceEndpoint) -> Result<std::net::SocketAddr, AppError> {
    let DeviceEndpoint::Lan { address } = endpoint else {
        return Err(crate::transport::wire::wire::protocol_error());
    };
    address
        .parse()
        .map_err(|_| crate::transport::wire::wire::protocol_error())
}
