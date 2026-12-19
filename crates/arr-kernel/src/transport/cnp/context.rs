use std::sync::Arc;

use arr_cnp::{
    node::{BUNDLE_COMMIT, BUNDLE_PUT},
    rpc::{protocol_at_least, version_unsupported, MAX_FRAME_BYTES, PROTOCOL_VERSION},
};
use arr_kernel_api::context::{
    incomplete, ContextAck, ContextBundleProvider, ContextManifest, ContextOffer, ContextPart,
    ContextTransferKey,
};
use base64::{prelude::BASE64_STANDARD, Engine};

use super::{AppError, CnpTransport, DeviceRecord, ErrorCode, Session};
use crate::storage::repo::context_bundles::TransferState;

impl CnpTransport {
    pub(in crate::transport) async fn deliver_context(
        &self,
        device: &DeviceRecord,
        session: &mut Session,
        span_id: &str,
        run_id: Option<&str>,
        manifest: &ContextManifest,
        provider: Arc<dyn ContextBundleProvider>,
    ) -> Result<usize, AppError> {
        if !protocol_at_least(session.protocol(), PROTOCOL_VERSION) {
            return Err(version_unsupported());
        }
        let key = ContextTransferKey {
            span_id: crate::transport::wire::span_id(span_id)?,
            bundle_id: manifest.bundle_id.clone(),
        };
        let sizes = manifest.chunk_sizes()?;
        let transfer = (key.bundle_id.clone(), device.id.clone());
        let lock = {
            let mut locks = self.bundle_locks.lock().await;
            locks.retain(|_, lock| lock.strong_count() > 0);
            if let Some(lock) = locks.get(&transfer).and_then(std::sync::Weak::upgrade) {
                lock
            } else {
                let lock = Arc::new(tokio::sync::Mutex::new(()));
                locks.insert(transfer, Arc::downgrade(&lock));
                lock
            }
        };
        let _guard = lock.lock().await;
        self.storage
            .remember_context_bundle(manifest, run_id)
            .await?;
        let mut acked = self
            .storage
            .bundle_transfer(&key.bundle_id, &device.id)
            .await?
            .map_or_else(|| vec![false; sizes.len()], |transfer| transfer.acked);
        self.storage
            .save_bundle_transfer(&key.bundle_id, &device.id, &acked, TransferState::Sending)
            .await?;
        let mut sent = 0;
        let result = async {
            for attempt in 0..2 {
                let transfer = async {
                    let ack: ContextAck = session
                        .call(
                            BUNDLE_PUT,
                            ContextOffer {
                                key: key.clone(),
                                manifest: manifest.clone(),
                            },
                        )
                        .await?;
                    if ack.received.len() != sizes.len() {
                        return Err(incomplete());
                    }
                    acked = ack.received;
                    self.storage
                        .save_bundle_transfer(
                            &key.bundle_id,
                            &device.id,
                            &acked,
                            TransferState::Sending,
                        )
                        .await?;
                    tracing::debug!(
                        bundle_id = key.bundle_id,
                        ?acked,
                        attempt,
                        protocol = session.protocol(),
                        "Context bundle resume bitmap"
                    );
                    for (index, (hash, size)) in sizes.iter().enumerate() {
                        if acked[index] {
                            continue;
                        }
                        let id = (*hash).to_owned();
                        let provider = provider.clone();
                        let size = *size;
                        let data = tokio::task::spawn_blocking(move || {
                            provider.compressed_chunk(&id, size)
                        })
                        .await
                        .map_err(|_| incomplete())??;
                        send_chunk(session, &key, hash, &data, MAX_FRAME_BYTES).await?;
                        sent += 1;
                        acked[index] = true;
                        self.storage
                            .save_bundle_transfer(
                                &key.bundle_id,
                                &device.id,
                                &acked,
                                TransferState::Sending,
                            )
                            .await?;
                        tracing::debug!(
                            bundle_id = key.bundle_id,
                            hash,
                            attempt,
                            sent,
                            "Context bundle chunk acknowledged"
                        );
                    }
                    let committed: String = session.call(BUNDLE_COMMIT, &key).await?;
                    if committed != key.bundle_id {
                        return Err(incomplete());
                    }
                    Ok(())
                }
                .await;
                match transfer {
                    Err(error) if error.code == ErrorCode::RemoteNodeOffline && attempt == 0 => {
                        *session = self.session(device).await?;
                        if !protocol_at_least(session.protocol(), PROTOCOL_VERSION) {
                            return Err(version_unsupported());
                        }
                    }
                    result => return result,
                }
            }
            Err(incomplete())
        }
        .await;
        let state = if result.is_ok() {
            TransferState::Committed
        } else {
            TransferState::Failed
        };
        self.storage
            .save_bundle_transfer(&key.bundle_id, &device.id, &acked, state)
            .await?;
        result.map(|()| sent)
    }
}

async fn send_chunk(
    session: &mut Session,
    key: &ContextTransferKey,
    hash: &str,
    data: &[u8],
    frame_limit: usize,
) -> Result<(), AppError> {
    if data.is_empty() {
        return Err(incomplete());
    }
    let mut part = ContextPart {
        key: key.clone(),
        hash: hash.to_owned(),
        offset: 0,
        done: false,
        data: String::new(),
    };
    let overhead = serde_json::to_vec(&part).map_err(|_| incomplete())?.len();
    let limit = part_capacity(frame_limit.min(MAX_FRAME_BYTES), overhead).ok_or_else(incomplete)?;
    for (index, bytes) in data.chunks(limit).enumerate() {
        part.offset = index * limit;
        part.done = part.offset + bytes.len() == data.len();
        part.data = BASE64_STANDARD.encode(bytes);
        let ack: Option<String> = session.call(BUNDLE_PUT, &part).await?;
        if ack.as_deref() != part.done.then_some(hash) {
            return Err(incomplete());
        }
    }
    Ok(())
}

fn part_capacity(frame: usize, params_overhead: usize) -> Option<usize> {
    // Reserve the JSON-RPC envelope (including the request ID) before base64 expansion.
    frame
        .checked_sub(params_overhead.checked_add(256)?)
        .map(|bytes| bytes / 4 * 3)
        .filter(|bytes| *bytes > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::wire::wire::{parse, value, Wire};
    use arr_cnp::rpc::CnpRequest;

    #[test]
    fn frame_budget_accounts_for_base64_and_envelope() {
        assert_eq!(part_capacity(1024, 255), Some(384));
        assert_eq!(part_capacity(258, 0), None);
        assert_eq!(
            [0u8; 1000].chunks(384).map(<[u8]>::len).collect::<Vec<_>>(),
            [384, 384, 232]
        );
    }

    #[tokio::test]
    async fn actual_sender_splits_frames_and_waits_for_final_ack() -> Result<(), AppError> {
        let (controller, target) = tokio::io::duplex(1024);
        let (read, write) = tokio::io::split(controller);
        let mut session = Session::new(Wire::new(read, write));
        let (read, write) = tokio::io::split(target);
        let mut receiver = Wire::new(read, write);
        let key = ContextTransferKey {
            span_id: "subframes".into(),
            bundle_id: "b".repeat(64),
        };
        let hash = "a".repeat(64);
        let payload: Vec<_> = (0..1800).map(|n| (n % 251) as u8).collect();
        let frame_limit = 700;
        let read_frames = async {
            let mut received = Vec::new();
            let mut frames = 0;
            loop {
                let req: CnpRequest = receiver.reader.recv().await?.ok_or_else(incomplete)?;
                assert_eq!(req.method, BUNDLE_PUT);
                assert!(serde_json::to_vec(&req).map_err(|_| incomplete())?.len() < frame_limit);
                let part: ContextPart = parse(req.params)?;
                assert_eq!(part.offset, received.len());
                assert_eq!(part.hash, hash);
                assert_eq!(part.key.bundle_id, key.bundle_id);
                received.extend(
                    BASE64_STANDARD
                        .decode(&part.data)
                        .map_err(|_| incomplete())?,
                );
                frames += 1;
                assert_eq!(part.done, received.len() == payload.len());
                receiver
                    .writer
                    .response(req.id, value(part.done.then_some(&hash)))
                    .await?;
                if part.done {
                    break;
                }
            }
            assert!(frames > 2);
            assert_eq!(received, payload);
            Ok(())
        };
        tokio::try_join!(
            send_chunk(&mut session, &key, &hash, &payload, frame_limit),
            read_frames
        )?;
        Ok(())
    }
}
