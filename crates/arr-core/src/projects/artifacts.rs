use std::{
    borrow::Cow,
    fs::{self, File},
    io::{BufRead, BufReader, Read},
    path::Path,
};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use sha2::{Digest, Sha256};

use crate::{
    error::{AppError, ErrorCode},
    ipc::dto::{
        ArtifactContent, ArtifactEncoding, ArtifactKind, ArtifactReadReq,
        ARTIFACT_IMAGE_INLINE_MAX, ARTIFACT_TEXT_PREVIEW_MAX,
    },
    storage::Storage,
};

use super::{filesystem, path_guard, registry::active_project, ProjectService};

const SNIFF_BYTES: u64 = 8 * 1024;
const UTF8_LOOKAHEAD: usize = 3;

impl ProjectService {
    pub async fn read_artifact(
        &self,
        storage: &Storage,
        req: ArtifactReadReq,
    ) -> Result<ArtifactContent, AppError> {
        if req.max_preview_bytes == Some(0) {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "maxPreviewBytes must be positive",
            ));
        }
        let project = active_project(storage, &req.project_id).await?;
        filesystem(move || read_artifact(Path::new(&project.root_path), req)).await
    }
}

fn read_artifact(root: &Path, req: ArtifactReadReq) -> Result<ArtifactContent, AppError> {
    let (path, rel_path) = path_guard::resolve(root, &req.rel_path)?;
    if !fs::metadata(&path)
        .map_err(path_guard::file_error)?
        .is_file()
    {
        return Err(AppError::new(
            ErrorCode::InvalidArgument,
            "Artifact must be a regular file",
        ));
    }
    let file = File::open(path).map_err(path_guard::file_error)?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut preview = Vec::new();
    reader
        .by_ref()
        .take(SNIFF_BYTES)
        .read_to_end(&mut preview)
        .map_err(path_guard::file_error)?;

    let guessed = mime_guess::from_path(&rel_path).first_raw();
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
        _ if preview.contains(&0) => ArtifactKind::Binary,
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
    hash.update(&preview);
    let mut bytes = preview.len() as u64;
    preview.truncate(capture);
    loop {
        let chunk = reader.fill_buf().map_err(path_guard::file_error)?;
        if chunk.is_empty() {
            break;
        }
        hash.update(chunk);
        preview.extend_from_slice(&chunk[..chunk.len().min(capture - preview.len())]);
        let count = chunk.len();
        bytes += count as u64;
        reader.consume(count);
    }

    let mut result = ArtifactContent {
        project_id: req.project_id,
        rel_path,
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
            let prefix = text_prefix(&preview, cap);
            let text =
                String::from_utf8_lossy(prefix.strip_prefix(b"\xef\xbb\xbf").unwrap_or(prefix));
            result.utf8_lossy = matches!(&text, Cow::Owned(_));
            result.content = Some(text.into_owned());
            result.encoding = Some(ArtifactEncoding::Utf8);
        }
        ArtifactKind::Image => {
            result.truncated = bytes > cap as u64;
            if !result.truncated {
                result.content = Some(STANDARD.encode(&preview));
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
    // Use the lookahead to distinguish a split valid character from malformed input at the cap.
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
