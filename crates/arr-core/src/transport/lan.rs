use std::path::Path;

use arr_cnp::{
    crypto::{auth_error, valid_pair_code, verify, Identity},
    error::AppError,
    node::{PairRequest, PairResponse, NODE_PAIR},
};
use asnode::wire::{challenge, Session, Wire};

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
    pub fn new(storage: Storage, data: &Path) -> Self {
        Self(CnpTransport::new(storage, data, super::cnp::Channel::Lan))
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
        let (wire, peer) =
            Wire::connect(address(&endpoint)?, &identity, req.fingerprint.as_deref()).await?;
        let mut session = Session::new(wire);
        if !peer.paired {
            let pubkey = identity.public_key();
            let result: PairResponse = session
                .call(
                    NODE_PAIR,
                    PairRequest {
                        code: req.pair_code,
                        signature: identity.sign(&challenge(b"pair", &peer.transcript, &pubkey)),
                        pubkey: pubkey.clone(),
                    },
                )
                .await?;
            if result.controller_id != identity.fingerprint()
                || result.node.pubkey != peer.node.pubkey
            {
                return Err(auth_error());
            }
            verify(
                &peer.node.pubkey,
                &challenge(b"paired", &peer.transcript, &pubkey),
                &result.signature,
            )?;
        }
        let record = node_info_record(peer.node, endpoint);
        // Persist the pin first. A probe failure after a successful one-time
        // pairing can then be retried through the registered device.
        let record = self.0.storage.upsert_device(record, None).await?;
        let probes = super::cnp::probe(&mut session).await?;
        self.0.storage.upsert_device(record, Some(probes)).await
    }
}

pub(super) async fn session(
    record: &DeviceRecord,
    identity: &Identity,
) -> Result<Session, AppError> {
    let (wire, peer) =
        Wire::connect(address(&record.endpoint)?, identity, Some(&record.id)).await?;
    if !peer.paired || record.pubkey.as_deref() != Some(peer.node.pubkey.as_str()) {
        return Err(auth_error());
    }
    let mut session = Session::new(wire);
    super::cnp::grant(&mut session).await?;
    Ok(session)
}

fn address(endpoint: &DeviceEndpoint) -> Result<std::net::SocketAddr, AppError> {
    let DeviceEndpoint::Lan { address } = endpoint else {
        return Err(asnode::wire::protocol_error());
    };
    address.parse().map_err(|_| asnode::wire::protocol_error())
}
