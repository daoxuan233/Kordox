use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::Read,
    path::Path,
};

use sha2::{Digest, Sha256};

use crate::error::{AppError, ErrorCode};

use super::{
    file_error, path, violation, Attempt, FilesystemSandboxStore, Overlay, SandboxSeed, SeedEntry,
    SeedReport,
};

const MAX_FILE: usize = 2 * 1024 * 1024;
const MAX_TOTAL: usize = 32 * 1024 * 1024;
pub(super) const MAX_OVERLAY: usize = 1024 * 1024;
pub(super) const OVERLAY_FILE: &str = "overlay.json";

impl FilesystemSandboxStore {
    pub(crate) fn stage_seed(
        &self,
        seed: &SandboxSeed,
        work_dir: &Path,
        reuse_overlay: bool,
    ) -> Result<SeedReport, AppError> {
        let identity = Attempt::new(&seed.run_id, &seed.card_key, seed.attempt)?;
        let project = path::root(&seed.project_root)?;
        let work = self.work(work_dir)?;
        let archive = path::root(&self.data_dir)?.join("sandboxes");
        if path::within(&work, &project)
            || path::within(&project, &work)
            || path::within(&archive, &project)
            || path::within(&project, &archive)
        {
            return Err(violation(
                "Sandbox work or archive directory overlaps the project",
            ));
        }
        if fs::read_dir(&work).map_err(file_error)?.next().is_some() {
            return Err(violation("Sandbox seed requires a fresh work directory"));
        }

        let mut scope = BTreeMap::new();
        for rel in &seed.write_scope {
            path::project_file(rel)?;
            if scope.insert(path::scope_key(rel), rel.clone()).is_some() {
                return Err(violation("Sandbox write scope contains duplicate paths"));
            }
        }

        let archives = if reuse_overlay && identity.number > 1 {
            self.archives(false)?
        } else {
            None
        };
        let overlay = match &archives {
            Some(base) => load_overlay(base, &identity)?,
            None => Overlay::new(),
        };
        let previous: BTreeMap<_, _> = overlay
            .iter()
            .map(|(rel, version)| (path::scope_key(rel), (rel, version)))
            .collect();
        if previous.len() != overlay.len() {
            return Err(violation(
                "Sandbox archive contains duplicate overlay paths",
            ));
        }
        let mut remaining = MAX_TOTAL;
        let mut baseline = BTreeMap::new();
        let mut seed_manifest = Vec::new();
        for (key, rel) in &scope {
            let project_file = path::existing(&project, rel)?;
            let cap = remaining.min(MAX_FILE);
            let bytes = match previous.get(key) {
                Some((_, None)) => continue,
                Some((name, Some(attempt))) => {
                    let base = archives
                        .as_ref()
                        .ok_or_else(|| violation("Sandbox retry archive is missing"))?;
                    let stored = format!("{}/files/{name}", identity.relative(*attempt));
                    let (file, metadata) = path::existing(base, &stored)?
                        .filter(|(_, metadata)| metadata.is_file())
                        .ok_or_else(|| violation("Sandbox retry file is missing"))?;
                    read_bounded(&file, metadata.len(), cap)?
                }
                None => match project_file {
                    Some((file, metadata)) if metadata.is_file() => {
                        read_bounded(&file, metadata.len(), cap)?
                    }
                    _ => continue,
                },
            };
            remaining -= bytes.len();
            seed_manifest.push(SeedEntry {
                rel_path: rel.clone(),
                sha256: hex::encode(Sha256::digest(&bytes)),
                bytes: bytes.len() as u64,
            });
            baseline.insert(rel.clone(), bytes);
        }

        for (rel, bytes) in &baseline {
            path::write_new(&work, rel, bytes)?;
        }
        Ok(SeedReport {
            seed_manifest,
            baseline,
            overlay,
            identity,
            work,
            archives: archive,
            scope,
        })
    }
}

fn load_overlay(base: &Path, attempt: &Attempt) -> Result<Overlay, AppError> {
    let prev = attempt.relative(attempt.number - 1);
    if path::existing(base, &prev)?.is_none() {
        return Ok(Overlay::new());
    }
    let (manifest, metadata) = path::existing(base, &format!("{prev}/{OVERLAY_FILE}"))?
        .filter(|(_, metadata)| metadata.is_file())
        .ok_or_else(|| violation("Sandbox retry manifest is missing"))?;
    let raw = read_bounded(&manifest, metadata.len(), MAX_OVERLAY)?;
    let overlay: Overlay =
        serde_json::from_slice(&raw).map_err(|_| violation("Invalid sandbox retry manifest"))?;
    for (rel, version) in &overlay {
        path::relative(rel)?;
        if version.is_some_and(|version| version == 0 || version >= attempt.number) {
            return Err(violation(
                "Sandbox retry manifest references an invalid attempt",
            ));
        }
    }
    Ok(overlay)
}

fn read_bounded(path: &Path, size: u64, cap: usize) -> Result<Vec<u8>, AppError> {
    let too_large = || {
        AppError::new(
            ErrorCode::FileTooLarge,
            "Sandbox seed exceeds the copy budget",
        )
    };
    if size > cap as u64 {
        return Err(too_large());
    }
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(file_error)?
        .take(cap as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(file_error)?;
    if bytes.len() > cap {
        return Err(too_large());
    }
    Ok(bytes)
}
