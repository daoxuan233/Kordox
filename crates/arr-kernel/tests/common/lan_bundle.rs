//! Real paired node, interrupted CNP transfer and independent BLAKE3 rebuild.
#[path = "cnp_relay.rs"]
mod cnp_relay;

use super::nested_target;
use std::{
    io,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use arr_cnp::rpc::SANDBOX_PROTOCOL_VERSION;
use arr_kernel::transport::wire as controller_wire;
use arr_kernel::{
    devices::DevicePairLanReq,
    storage::{repo::context_bundles::TransferState, repo::devices::DeviceEndpoint, Storage},
    transport::LanNodeTransport,
};
use arr_kernel_api::{
    context::{
        incomplete, BundleInput, ContextBundleProvider, ContextManifest, EntryKind, MIN_CHUNK_BYTES,
    },
    AppError,
};
use cnp_relay::Trace;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
};

// Reads the real module's cache without introducing a forbidden L2 -> L3 dev edge.
struct FixtureCache(PathBuf);

impl ContextBundleProvider for FixtureCache {
    fn build(&self, _: Option<String>, _: Vec<BundleInput>) -> Result<ContextManifest, AppError> {
        Err(incomplete())
    }

    fn compressed_chunk(&self, hash: &str, _: usize) -> Result<Vec<u8>, AppError> {
        std::fs::read(
            self.0
                .join("bundles/chunks")
                .join(&hash[..2])
                .join(format!("{hash}.zst")),
        )
        .map_err(controller_wire::io_error("Could not read fixture chunk"))
    }

    fn materialize(
        &self,
        _: &ContextManifest,
        _: &Path,
        _: &str,
        _: &Path,
    ) -> Result<arr_kernel_api::context::MaterializeReceipt, AppError> {
        Err(incomplete())
    }
    fn release(
        &self,
        _: &Path,
        _: &arr_kernel_api::context::MaterializeReceipt,
    ) -> Result<(), AppError> {
        Err(incomplete())
    }
}

pub const SPAN: &str = "m1-large-diff";

type Transfer = (
    tokio::process::Child,
    std::net::SocketAddr,
    String,
    PathBuf,
    String,
);

pub async fn transfer(
    root: &Path,
    storage: Storage,
    diff: Vec<u8>,
    review_driver: Option<&Path>,
) -> Result<Transfer, Box<dyn std::error::Error>> {
    let data = root.join("data");
    let target = nested_target::directory()?;
    let profile = target.join("debug");
    let suffix = std::env::consts::EXE_SUFFIX;
    let example = profile
        .join("examples")
        .join(format!("context_fixture{suffix}"));
    let node = profile.join(format!("asnode{suffix}"));
    let status = Command::new(env!("CARGO"))
        .env("CARGO_TARGET_DIR", &target)
        .args(["build", "--target-dir"])
        .arg(target)
        .args([
            "--offline",
            "--locked",
            "-p",
            "asnode",
            "--bin",
            "asnode",
            "--example",
            "context_fixture",
        ])
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .status()
        .await?;
    assert!(status.success(), "build real asnode and L4 fixture helper");
    let input = root.join("original.patch");
    tokio::fs::write(&input, &diff).await?;
    let make_bundle = |source: &Path| {
        let mut cmd = Command::new(&example);
        cmd.arg(&data).arg(source);
        cmd
    };
    let prepared = make_bundle(&input).output().await?;
    assert!(
        prepared.status.success(),
        "{}",
        String::from_utf8_lossy(&prepared.stderr)
    );
    let (manifest, inline): (ContextManifest, String) = serde_json::from_slice(&prepared.stdout)?;
    assert!(!inline.contains("sha256="));
    assert!(inline.contains("2 files, 2 hunks"));
    let sizes = manifest.chunk_sizes()?;
    let hashes: Vec<_> = sizes.keys().map(|hash| (*hash).to_owned()).collect();
    let diff_entry = manifest
        .entries
        .iter()
        .find(|entry| entry.kind == EntryKind::Diff)
        .ok_or_else(incomplete)?;
    assert_eq!(diff_entry.size, diff.len() as u64);
    if review_driver.is_some() {
        assert_eq!(diff_entry.chunks.len(), 2);
        assert!(diff_entry
            .chunks
            .iter()
            .all(|h| sizes[h.as_str()] == MIN_CHUNK_BYTES));
    }
    let (resume_index, resumed_hash) = hashes
        .iter()
        .enumerate()
        .find(|(_, hash)| {
            diff_entry.chunks.contains(hash) && sizes[hash.as_str()] >= MIN_CHUNK_BYTES
        })
        .ok_or_else(incomplete)?;
    assert!(
        resume_index + 1 < hashes.len(),
        "another chunk must follow the acknowledged diff chunk"
    );

    let work = root.join("node");
    if let Some(driver) = review_driver {
        std::fs::create_dir(&work)?;
        std::fs::write(
            work.join("drivers.json"),
            serde_json::to_vec(&serde_json::json!({"codex": {"command":driver}}))?,
        )?;
    }
    let mut child = Command::new(node)
        .env("ARR_FAKE_SCENARIO", root)
        .args([
            "--listen",
            "127.0.0.1:0",
            "--pair-code",
            "654321",
            "--work-root",
        ])
        .arg(&work)
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let pipe = child
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("missing node output"))?;
    let mut ready = String::new();
    tokio::time::timeout(
        Duration::from_secs(30),
        BufReader::new(pipe).read_line(&mut ready),
    )
    .await??;
    let fields: Vec<_> = ready.split_whitespace().collect();
    let ["CNP_LISTEN", address, pin] = fields.as_slice() else {
        return Err(io::Error::other("node did not listen").into());
    };
    let lan = LanNodeTransport::new(storage.clone(), &data);
    let mut device = lan
        .pair_device(DevicePairLanReq {
            address: (*address).into(),
            pair_code: "654321".into(),
            fingerprint: Some((*pin).into()),
        })
        .await?;
    let controller = controller_wire::load_identity(&data.join("cnp/controller.pkcs8"))?;
    let owner = controller.fingerprint();
    let endpoint = address.parse()?;
    let (address, trace) = cnp_relay::relay(
        endpoint,
        &work,
        controller,
        (*pin).into(),
        Some(resumed_hash),
    )
    .await?;
    device.endpoint = DeviceEndpoint::Lan {
        address: address.to_string(),
    };
    storage.upsert_device(device, None).await?;

    let span = SPAN;
    assert_eq!(SANDBOX_PROTOCOL_VERSION, "cnp/0.3");
    let count = lan
        .transfer_context(pin, span, &manifest, Arc::new(FixtureCache(data.clone())))
        .await?;
    assert_eq!(count, hashes.len());
    let mut expected = vec![
        Trace::Protocol(SANDBOX_PROTOCOL_VERSION),
        Trace::Bitmap(vec![false; hashes.len()]),
    ];
    expected.extend(hashes[..=resume_index].iter().cloned().map(Trace::Part));
    expected.push(Trace::Dropped(hashes[resume_index + 1].clone()));
    expected.push(Trace::Protocol(SANDBOX_PROTOCOL_VERSION));
    expected.push(Trace::Bitmap(
        (0..hashes.len()).map(|i| i <= resume_index).collect(),
    ));
    expected.extend(hashes[resume_index + 1..].iter().cloned().map(Trace::Part));
    let seen = tokio::time::timeout(Duration::from_secs(20), trace).await???;
    assert_eq!(seen, expected);
    assert_eq!(
        seen.iter()
            .filter(|event| **event == Trace::Part(resumed_hash.clone()))
            .count(),
        1
    );
    let row = storage
        .bundle_transfer(&manifest.bundle_id, pin)
        .await?
        .ok_or_else(incomplete)?;
    assert_eq!(row.state, TransferState::Committed);
    assert_eq!(row.acked, vec![true; hashes.len()]);
    assert_eq!(
        storage.context_bundle(&manifest.bundle_id).await?,
        Some(manifest.clone())
    );

    let materialized = work
        .join("tasks")
        .join(owner)
        .join(span)
        .join("work/.kordox/ctx")
        .join(&manifest.bundle_id);
    let output = materialized.join("changes/review.patch");
    assert_eq!(tokio::fs::read(&output).await?, diff);
    let rebuilt = make_bundle(&output).output().await?;
    assert!(
        rebuilt.status.success(),
        "{}",
        String::from_utf8_lossy(&rebuilt.stderr)
    );
    let (verified, _): (ContextManifest, String) = serde_json::from_slice(&rebuilt.stdout)?;
    assert_eq!(verified, manifest, "original and restored BLAKE3 manifest");
    let node_manifest: ContextManifest =
        serde_json::from_slice(&tokio::fs::read(materialized.join("manifest.json")).await?)?;
    assert_eq!(node_manifest, manifest);
    assert!(tokio::fs::read_to_string(materialized.join("MANIFEST.md"))
        .await?
        .contains("changes/review.patch"));
    assert_eq!(
        tokio::fs::read_to_string(materialized.join("TASK.md")).await?,
        "# Review task\nInspect the supplied patch and its final hunk.\n"
    );
    Ok((child, endpoint, (*pin).into(), materialized, inline))
}
