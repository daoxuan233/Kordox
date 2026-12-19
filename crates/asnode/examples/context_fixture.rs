//! Test helper for the arr-kernel integration target, which cannot depend on L3.
use std::{io, path::PathBuf};

use arr_kernel_api::context::{
    AssembleRequest, ContextAssembler, ContextAudience, ContextBudget, ContextBundleProvider,
    ContextMaterial, EntryKind, MIN_CHUNK_BYTES,
};
use arr_mod_context::BundleStore;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args_os().skip(1);
    let root = PathBuf::from(
        args.next()
            .ok_or_else(|| io::Error::other("missing cache"))?,
    );
    let diff = std::fs::read(
        args.next()
            .ok_or_else(|| io::Error::other("missing diff"))?,
    )?;
    let store = BundleStore::new(&root, MIN_CHUNK_BYTES);
    let assembled = store.assemble(AssembleRequest {
        budget: ContextBudget {
            window_tokens: 8192,
            delivery_max_bytes: 4096,
            audience: ContextAudience::Reviewer,
        },
        task: "# Review task\nInspect the supplied patch and its final hunk.\n".into(),
        materials: vec![ContextMaterial {
            path: "changes/review.patch".into(),
            kind: EntryKind::Diff,
            bytes: diff,
            author: None,
            conversation: false,
        }],
        base_sha: None,
        rules: None,
    })?;
    let manifest = assembled
        .bundle
        .ok_or_else(|| io::Error::other("expected a bundle"))?;
    // Compare an independently imported materialized patch by using the same fixture
    // program in either direction. Rebuilding yields the same entry digest.
    for (hash, size) in manifest.chunk_sizes()? {
        store.compressed_chunk(hash, size)?;
    }
    serde_json::to_writer(std::io::stdout().lock(), &(manifest, assembled.inline))?;
    Ok(())
}
