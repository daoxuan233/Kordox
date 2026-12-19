#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

//! Syntactic public contracts of harvested source blobs, without I/O.
//! Names are resolved only within a blob. Explicit re-exports are indexed
//! without reading their target module, and implementation bodies are excluded.

mod ecmascript;
mod python;
mod rust;
mod syntax;

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

use arr_kernel_api::{
    contracts::{
        ContractDelta, ContractIndex, ContractIndexer, ContractInput, ContractLanguage, Coverage,
        FileStatus, SymbolChange, SymbolKind, CAP_CONTRACTS_INDEX,
    },
    AppError, KernelModule, ModuleManifest, Registrar,
};
use arr_types::jcs::{canonical_json, JcsError};
use serde_json::json;
use sha2::{Digest, Sha256};
use tree_sitter::{ParseOptions, ParseState, Parser};

use syntax::Source;

const MAX_FILES: usize = 256;
const MAX_FILE_BYTES: usize = 1_048_576;
const MAX_SURFACE_BYTES: usize = 4 * MAX_FILE_BYTES;
const MAX_OUTPUT_BYTES: usize = 64 * MAX_FILE_BYTES;
// 0.25 checks the progress callback every 100 parser operations. A count,
// unlike a wall clock timeout, gives repeatable results for adversarial input.
const MAX_PARSE_CHECKS: usize = 100_000;

pub struct ContractsModule;

impl KernelModule for ContractsModule {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "contracts",
            version: env!("CARGO_PKG_VERSION"),
            api: arr_kernel_api::API_REQ,
            provides: &[CAP_CONTRACTS_INDEX],
            requires: &[],
        }
    }

    fn register(&self, registrar: &mut dyn Registrar) -> Result<(), AppError> {
        let indexer: Arc<dyn ContractIndexer> = Arc::new(Indexer);
        registrar.provide_typed(CAP_CONTRACTS_INDEX, Arc::new(indexer))?;
        Ok(())
    }
}

struct Indexer;

impl ContractIndexer for Indexer {
    fn index(&self, inputs: &[ContractInput]) -> ContractIndex {
        let mut reasons = BTreeSet::new();
        let mut deltas = Vec::new();
        let mut remaining = MAX_OUTPUT_BYTES;
        if inputs.len() > MAX_FILES {
            reasons.insert(format!("too_many_files:{}:limit:{MAX_FILES}", inputs.len()));
        }
        for input in inputs.iter().take(MAX_FILES) {
            let before = input.before.as_deref();
            let after = input.after.as_deref();
            let mut oversized = false;
            for (side, blob) in [("before", before), ("after", after)] {
                if let Some(bytes) = blob.filter(|bytes| bytes.len() > MAX_FILE_BYTES) {
                    reasons.insert(format!(
                        "file_too_large:{}:{side}:{}",
                        input.path,
                        bytes.len()
                    ));
                    oversized = true;
                }
            }
            if oversized {
                continue;
            }
            let (before, after) = match input.status {
                FileStatus::Added => (None, after),
                FileStatus::Deleted => (before, None),
                FileStatus::Modified | FileStatus::TypeChanged => (before, after),
            };
            if before.is_none() && after.is_none() {
                reasons.insert(format!("parse_error:{}:missing_blob", input.path));
                continue;
            }

            let before = extract(input, before, "before", &mut reasons);
            let after = extract(input, after, "after", &mut reasons);
            if !diff(
                input,
                before,
                after,
                &mut deltas,
                &mut remaining,
                &mut reasons,
            ) {
                reasons.insert(format!(
                    "output_limit:{}:limit:{MAX_OUTPUT_BYTES}",
                    input.path
                ));
                break;
            }
        }
        deltas.sort_by(|a, b| a.symbol.cmp(&b.symbol));
        ContractIndex {
            coverage: if reasons.is_empty() {
                Coverage::Full
            } else {
                Coverage::Partial
            },
            partial_reasons: reasons.into_iter().collect(),
            deltas,
        }
    }
}

fn lang_name(lang: ContractLanguage) -> &'static str {
    match lang {
        ContractLanguage::Rust => "rust",
        ContractLanguage::TypeScript => "typescript",
        ContractLanguage::JavaScript => "javascript",
        ContractLanguage::Python => "python",
    }
}

#[derive(PartialEq, Eq)]
struct Symbol {
    kind: SymbolKind,
    signature: String,
}

#[derive(Default)]
struct Surface {
    symbols: BTreeMap<String, Symbol>,
    size: usize,
    incomplete: bool,
}

struct SurfaceLimit;
type Extracted = Result<(), SurfaceLimit>;

impl Surface {
    fn insert(&mut self, name: String, kind: SymbolKind, signature: String) -> Extracted {
        // Qualified names and repeated aliases can be larger than their source.
        self.size += name.len() + signature.len() + 128;
        if self.size > MAX_SURFACE_BYTES {
            return Err(SurfaceLimit);
        }
        use std::collections::btree_map::Entry;
        match self.symbols.entry(name) {
            Entry::Vacant(entry) => {
                entry.insert(Symbol { kind, signature });
            }
            Entry::Occupied(mut entry) => {
                // One stable key can have multiple overloads or accessors.
                let existing = entry.get_mut();
                existing.signature.push_str("; ");
                existing.signature.push_str(&signature);
            }
        }
        Ok(())
    }
}

fn extract(
    input: &ContractInput,
    blob: Option<&[u8]>,
    side: &str,
    reasons: &mut BTreeSet<String>,
) -> Surface {
    let mut surface = Surface::default();
    let Some(bytes) = blob else { return surface };
    let mut partial = |reason| {
        reasons.insert(format!("{reason}:{}:{side}", input.path));
    };
    let Ok(text) = std::str::from_utf8(bytes) else {
        partial("parse_error:invalid_utf8");
        surface.incomplete = true;
        return surface;
    };
    let language = match input.lang {
        ContractLanguage::Rust => tree_sitter_rust::LANGUAGE,
        ContractLanguage::TypeScript
            if input
                .path
                .rsplit_once('.')
                .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("tsx")) =>
        {
            tree_sitter_typescript::LANGUAGE_TSX
        }
        ContractLanguage::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT,
        ContractLanguage::JavaScript => tree_sitter_javascript::LANGUAGE,
        ContractLanguage::Python => tree_sitter_python::LANGUAGE,
    };
    let mut parser = Parser::new();
    // ContractLanguage is closed; an incompatible parser grammar is the only
    // unsupported language that can reach this typed boundary.
    if parser.set_language(&language.into()).is_err() {
        partial("unsupported_lang");
        surface.incomplete = true;
        return surface;
    }
    let mut checks = 0;
    let mut progress = |_: &ParseState| {
        checks += 1;
        checks >= MAX_PARSE_CHECKS
    };
    let options = ParseOptions::new().progress_callback(&mut progress);
    let Some(tree) = parser.parse_with_options(
        &mut |offset, _| bytes.get(offset..).unwrap_or_default(),
        None,
        Some(options),
    ) else {
        partial("parse_error:parser_budget");
        surface.incomplete = true;
        return surface;
    };
    let root = tree.root_node();
    if root.has_error() {
        partial("parse_error:syntax");
        surface.incomplete = true;
    }
    if !syntax::within_depth(root) {
        partial("parse_error:syntax_depth_limit");
        surface.incomplete = true;
        return surface;
    }
    let source = Source(text);
    let extracted = match input.lang {
        ContractLanguage::Rust => rust::extract(source, root, &mut surface),
        ContractLanguage::TypeScript | ContractLanguage::JavaScript => {
            ecmascript::extract(source, root, &mut surface)
        }
        ContractLanguage::Python => python::extract(source, root, &mut surface),
    };
    if extracted.is_err() {
        partial("parse_error:surface_budget");
        surface.incomplete = true;
    }
    surface
}

fn diff(
    input: &ContractInput,
    before: Surface,
    mut after: Surface,
    deltas: &mut Vec<ContractDelta>,
    remaining: &mut usize,
    reasons: &mut BTreeSet<String>,
) -> bool {
    let mut emit = |name: String, old: Option<Symbol>, new: Option<Symbol>| {
        let delta = match delta(input, name, old, new) {
            Ok(Some(delta)) => delta,
            Ok(None) => return true,
            Err(_) => {
                reasons.insert(format!("parse_error:canonical_json:{}", input.path));
                return true;
            }
        };
        let cost = delta.path.len()
            + delta.symbol.len()
            + delta.signature_after.as_ref().map_or(0, String::len)
            + 256;
        let Some(left) = remaining.checked_sub(cost) else {
            return false;
        };
        *remaining = left;
        deltas.push(delta);
        true
    };
    for (name, old) in before.symbols {
        let new = after.symbols.remove(&name);
        // A failed or recovered parse can prove presence, but not absence.
        if (new.is_some() || !after.incomplete) && !emit(name, Some(old), new) {
            return false;
        }
    }
    before.incomplete
        || after
            .symbols
            .into_iter()
            .all(|(name, new)| emit(name, None, Some(new)))
}

fn symbol_hash(input: &ContractInput, name: &str, symbol: &Symbol) -> Result<String, JcsError> {
    let canonical = canonical_json(&json!({
        "lang": input.lang,
        "path": input.path,
        "kind": symbol.kind,
        "name": name,
        "signature": symbol.signature,
    }))?;
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut encoded = String::with_capacity(64);
    for byte in Sha256::digest(canonical.as_bytes()) {
        encoded.push(char::from(HEX[usize::from(byte >> 4)]));
        encoded.push(char::from(HEX[usize::from(byte & 0xf)]));
    }
    Ok(encoded)
}

fn delta(
    input: &ContractInput,
    name: String,
    before: Option<Symbol>,
    after: Option<Symbol>,
) -> Result<Option<ContractDelta>, JcsError> {
    let (kind, change) = match (&before, &after) {
        (None, Some(new)) => (
            new.kind,
            SymbolChange::Added {
                after_sha256: symbol_hash(input, &name, new)?,
            },
        ),
        (Some(old), None) => (
            old.kind,
            SymbolChange::Removed {
                before_sha256: symbol_hash(input, &name, old)?,
            },
        ),
        (Some(old), Some(new)) if old != new => {
            let before_sha256 = symbol_hash(input, &name, old)?;
            let after_sha256 = symbol_hash(input, &name, new)?;
            if old.kind == new.kind && before_sha256 == after_sha256 {
                return Ok(None);
            }
            (
                new.kind,
                SymbolChange::Changed {
                    before_sha256,
                    after_sha256,
                },
            )
        }
        _ => return Ok(None),
    };
    Ok(Some(ContractDelta {
        lang: input.lang,
        path: input.path.clone(),
        symbol: format!("{}:{}#{name}", lang_name(input.lang), input.path),
        kind,
        change,
        signature_after: after.map(|symbol| symbol.signature),
    }))
}
