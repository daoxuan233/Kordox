use std::{
    borrow::Cow,
    fs::File,
    io::{BufRead, BufReader, Read},
};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use sha2::{Digest, Sha256};

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{
        ArtifactContent, ArtifactEncoding, ArtifactKind, SandboxArtifactReadReq, SandboxChangeKind,
        ARTIFACT_IMAGE_INLINE_MAX, ARTIFACT_TEXT_PREVIEW_MAX,
    },
    storage::{
        repo::sandbox_outputs::{find_sync, StoredSandboxOutput},
        Storage,
    },
};

use super::{file_error, path, violation, Attempt, FilesystemSandboxStore};

const SNIFF_BYTES: u64 = 8 * 1024;
const UTF8_LOOKAHEAD: usize = 3;

impl FilesystemSandboxStore {
    pub async fn read_with_storage(
        self,
        storage: &Storage,
        req: SandboxArtifactReadReq,
    ) -> Result<ArtifactContent, AppError> {
        check_request(&req)?;
        let output = storage
            .find_output(&req.run_id, &req.task_card_id, &req.rel_path, req.attempt)
            .await?;
        tokio::task::spawn_blocking(move || self.read_output(&req, output))
            .await
            .map_err(|_| AppError::new(ErrorCode::InvalidArgument, "Sandbox read task failed"))?
    }

    pub(super) fn read_sync(
        &self,
        req: &SandboxArtifactReadReq,
    ) -> Result<ArtifactContent, AppError> {
        check_request(req)?;
        let output = find_sync(
            &self.db_path,
            &req.run_id,
            &req.task_card_id,
            &req.rel_path,
            req.attempt,
        )?;
        self.read_output(req, output)
    }

    fn read_output(
        &self,
        req: &SandboxArtifactReadReq,
        output: Option<StoredSandboxOutput>,
    ) -> Result<ArtifactContent, AppError> {
        let output = output.ok_or_else(not_found)?;
        if output.view.change_kind == SandboxChangeKind::Deleted {
            return Err(not_found());
        }
        let attempt = Attempt::new(&req.run_id, &output.card_key, output.view.attempt)?;
        let expected = format!(
            "{}/files/{}",
            attempt.relative(attempt.number),
            req.rel_path
        );
        if output.stored_rel.as_deref() != Some(&expected) {
            return Err(violation(
                "Sandbox archive path does not match its manifest",
            ));
        }
        let base = self.archives(false)?.ok_or_else(not_found)?;
        let (disk, metadata) = path::existing(&base, &expected)?.ok_or_else(not_found)?;
        if !metadata.is_file() {
            return Err(violation("Sandbox artifact is not a regular file"));
        }
        let result = preview(
            File::open(disk).map_err(file_error)?,
            output.project_id,
            req,
        )?;
        if output.view.sha256.as_deref() != Some(&result.sha256)
            || output.view.bytes != Some(result.bytes)
        {
            return Err(violation(
                "Sandbox artifact no longer matches its recorded SHA-256 or size",
            ));
        }
        Ok(result)
    }
}

fn check_request(req: &SandboxArtifactReadReq) -> Result<(), AppError> {
    path::relative(&req.rel_path)?;
    path::run_id(&req.run_id)?;
    if req.max_preview_bytes == Some(0) || req.attempt == Some(0) {
        return Err(AppError::new(
            ErrorCode::InvalidArgument,
            "maxPreviewBytes and attempt must be positive",
        ));
    }
    Ok(())
}

fn not_found() -> AppError {
    AppError::new(
        ErrorCode::NotFound,
        "Sandbox artifact was deleted, expired or not found",
    )
}

// Keep M1 artifact_read's preview rules while hashing all bytes, not only the preview.
fn preview(
    file: File,
    project_id: String,
    req: &SandboxArtifactReadReq,
) -> Result<ArtifactContent, AppError> {
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut prefix = Vec::new();
    reader
        .by_ref()
        .take(SNIFF_BYTES)
        .read_to_end(&mut prefix)
        .map_err(file_error)?;
    let guessed = mime_guess::from_path(&req.rel_path).first_raw();
    let kind = match guessed {
        Some(
            "image/png"
            | "image/jpeg"
            | "image/gif"
            | "image/webp"
            | "image/bmp"
            | "image/x-icon"
            | "image/vnd.microsoft.icon"
            | "image/svg+xml",
        ) => ArtifactKind::Image,
        _ if prefix.contains(&0) => ArtifactKind::Binary,
        _ => ArtifactKind::Text,
    };
    let mime = guessed.unwrap_or(if kind == ArtifactKind::Text {
        "text/plain"
    } else {
        "application/octet-stream"
    });
    let max = match kind {
        ArtifactKind::Text => ARTIFACT_TEXT_PREVIEW_MAX,
        ArtifactKind::Image => ARTIFACT_IMAGE_INLINE_MAX,
        ArtifactKind::Binary => 0,
    };
    let cap = req.max_preview_bytes.unwrap_or(max).min(max) as usize;
    let capture = cap
        + if kind == ArtifactKind::Text {
            UTF8_LOOKAHEAD
        } else {
            0
        };
    let mut hash = Sha256::new();
    hash.update(&prefix);
    let mut bytes = prefix.len() as u64;
    prefix.truncate(capture);
    loop {
        let chunk = reader.fill_buf().map_err(file_error)?;
        if chunk.is_empty() {
            break;
        }
        hash.update(chunk);
        prefix.extend_from_slice(&chunk[..chunk.len().min(capture - prefix.len())]);
        let len = chunk.len();
        bytes += len as u64;
        reader.consume(len);
    }

    let mut result = ArtifactContent {
        project_id,
        rel_path: req.rel_path.clone(),
        bytes,
        sha256: hex::encode(hash.finalize()),
        mime: mime.into(),
        kind,
        content: None,
        encoding: None,
        truncated: false,
        utf8_lossy: false,
    };
    match kind {
        ArtifactKind::Text => {
            result.truncated = bytes > cap as u64;
            let prefix = text_prefix(&prefix, cap);
            let text =
                String::from_utf8_lossy(prefix.strip_prefix(b"\xef\xbb\xbf").unwrap_or(prefix));
            result.utf8_lossy = matches!(&text, Cow::Owned(_));
            result.content = Some(text.into_owned());
            result.encoding = Some(ArtifactEncoding::Utf8);
        }
        ArtifactKind::Image => {
            result.truncated = bytes > cap as u64;
            if !result.truncated {
                result.content = Some(STANDARD.encode(prefix));
                result.encoding = Some(ArtifactEncoding::Base64);
            }
        }
        ArtifactKind::Binary => {}
    }
    Ok(result)
}

fn text_prefix(preview: &[u8], cap: usize) -> &[u8] {
    if preview.len() <= cap {
        return preview;
    }
    let mut start = cap;
    while start > 0 && cap - start < UTF8_LOOKAHEAD && preview[start] & 0xc0 == 0x80 {
        start -= 1;
    }
    if start < cap
        && preview[start..]
            .utf8_chunks()
            .next()
            .is_some_and(|chunk| chunk.valid().len() > cap - start)
    {
        &preview[..start]
    } else {
        &preview[..cap]
    }
}
