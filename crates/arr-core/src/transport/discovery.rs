use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{self, Read},
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use arr_cnp::{
    redact::Redactor,
    rpc::{PluginManifest, PROTOCOL_VERSION},
    types::{PluginState, PluginStatusView},
};
use ring::{digest, signature};

use crate::{
    paths::AppPaths,
    transport::{valid_id, PluginTransport, TransportRegistry},
};

#[derive(Default)]
pub struct SidecarManager {
    statuses: Vec<PluginStatusView>,
    transports: BTreeMap<String, Arc<PluginTransport>>,
}

impl SidecarManager {
    pub fn discover(paths: &AppPaths, registry: &mut TransportRegistry) -> Self {
        let installed = paths.data_dir.join("plugins");
        let development = std::env::var_os("ARRANGEMENT_PLUGIN_DIR");
        let installed_keys =
            option_env!("ARRANGEMENT_BUILTIN_PLUGIN_PUBLIC_KEYS").unwrap_or_default();
        let configured_keys = std::env::var("ARRANGEMENT_PLUGIN_PUBLIC_KEYS").unwrap_or_default();
        let keys: Vec<_> = [installed_keys, configured_keys.as_str()]
            .into_iter()
            .flat_map(|keys| keys.split(','))
            .filter_map(|key| hex::decode(key.trim()).ok())
            .filter(|key| key.len() == 32)
            .collect();
        let mut manager = Self::default();
        manager.scan(&installed, false, &keys, paths, registry);
        if let Some(dir) = development {
            manager.scan(
                Path::new(&dir),
                cfg!(debug_assertions),
                &keys,
                paths,
                registry,
            );
        }
        manager
    }

    pub fn scan(
        &mut self,
        root: &Path,
        allow_unsigned: bool,
        trust: &[Vec<u8>],
        paths: &AppPaths,
        registry: &mut TransportRegistry,
    ) {
        let redact = Redactor::diagnostics();
        let dirs = match fs::read_dir(root) {
            Ok(dirs) => dirs,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
            Err(error) => {
                let id = root
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or("plugins");
                self.statuses.push(failed(
                    id,
                    format!("Could not read the plugin directory: {}", error.kind()),
                ));
                return;
            }
        };
        let mut dirs: Vec<_> = dirs
            .filter_map(Result::ok)
            .filter(|dir| dir.file_type().is_ok_and(|kind| kind.is_dir()))
            .collect();
        dirs.sort_by_key(fs::DirEntry::file_name);
        for dir in dirs {
            let name = dir.file_name();
            let id = name.to_string_lossy();
            let mut status = failed(&id, "Plugin manifest is unavailable".into());
            let checked = (|| {
                let root = dir.path();
                let bytes = fs::read(root.join("manifest.json"))
                    .map_err(|_| "Could not read plugin manifest")?;
                let manifest: PluginManifest =
                    serde_json::from_slice(&bytes).map_err(|_| "Invalid plugin manifest")?;
                status.name = redact.text(&manifest.name);
                status.transports = manifest
                    .transports
                    .iter()
                    .filter(|id| valid_id(id))
                    .cloned()
                    .collect();
                let (binary, verified_digest) =
                    validate(&root, &id, &manifest, allow_unsigned, trust)?;
                if manifest.transports.iter().any(|id| registry.contains(id)) {
                    return Err("A transport ID is already registered");
                }
                for transport in &manifest.transports {
                    let plugin = Arc::new(
                        PluginTransport::new(transport.clone(), &manifest, binary.clone(), paths)
                            .with_verified_digest(verified_digest),
                    );
                    registry
                        .register(plugin.clone())
                        .map_err(|_| "Could not register plugin transport")?;
                    self.transports.insert(transport.clone(), plugin);
                }
                status.capabilities.clone_from(&manifest.capabilities);
                Ok::<_, &str>(())
            })();
            match checked {
                Ok(()) => {
                    status.state = PluginState::Loaded;
                    status.detail = None;
                }
                Err(reason) => {
                    let reason = redact.text(reason);
                    tracing::warn!(plugin_id = %status.id, reason, "Plugin could not be loaded");
                    status.detail = Some(reason);
                }
            }
            self.statuses.push(status);
        }
    }

    pub fn list(
        &self,
        expected: impl IntoIterator<Item = impl AsRef<str>>,
    ) -> Vec<PluginStatusView> {
        let mut statuses = self.statuses.clone();
        for status in &mut statuses {
            if status.state == PluginState::Loaded {
                if let Some(failure) = status
                    .transports
                    .iter()
                    .filter_map(|id| self.transports.get(id))
                    .find_map(|plugin| plugin.health_failure())
                {
                    status.state = PluginState::Failed;
                    status.detail = Some(failure);
                }
            }
        }
        for id in expected {
            let id = id.as_ref();
            if id == "local"
                || statuses.iter().any(|status| {
                    status.id == id || status.transports.iter().any(|transport| transport == id)
                })
            {
                continue;
            }
            statuses.push(PluginStatusView {
                id: id.into(),
                name: id.into(),
                state: PluginState::NotInstalled,
                transports: vec![id.into()],
                capabilities: Default::default(),
                detail: None,
            });
        }
        let redact = Redactor::diagnostics();
        for status in &mut statuses {
            status.id = redact.text(&status.id);
            status.name = redact.text(&status.name);
            for item in status
                .transports
                .iter_mut()
                .chain(&mut status.capabilities.remote_tasks)
            {
                *item = redact.text(item);
            }
        }
        statuses
    }
}

fn failed(id: &str, detail: String) -> PluginStatusView {
    let redact = Redactor::diagnostics();
    PluginStatusView {
        id: redact.text(id),
        name: redact.text(id),
        state: PluginState::Failed,
        transports: vec![],
        capabilities: Default::default(),
        detail: Some(redact.text(&detail)),
    }
}

fn validate(
    root: &Path,
    id: &str,
    manifest: &PluginManifest,
    allow_unsigned: bool,
    trust: &[Vec<u8>],
) -> Result<(PathBuf, Option<digest::Digest>), &'static str> {
    if !valid_id(id) || manifest.id != id || manifest.name.trim().is_empty() {
        return Err("Invalid plugin identity");
    }
    if manifest.protocol_version != PROTOCOL_VERSION {
        return Err("Unsupported CNP protocol version");
    }
    let min = semver::Version::parse(&manifest.min_core_version)
        .map_err(|_| "Invalid minimum core version")?;
    let current =
        semver::Version::parse(env!("CARGO_PKG_VERSION")).map_err(|_| "Invalid core version")?;
    if min > current || semver::Version::parse(&manifest.version).is_err() {
        return Err("Incompatible plugin version");
    }
    let transports: BTreeSet<_> = manifest.transports.iter().collect();
    if transports.is_empty()
        || transports.len() != manifest.transports.len()
        || transports
            .iter()
            .any(|id| !valid_id(id) || id.as_str() == "local")
    {
        return Err("Invalid transport IDs");
    }
    let entry = Path::new(&manifest.entrypoint);
    if !matches!(entry.components().next(), Some(Component::Normal(_)))
        || entry
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err("Invalid plugin entrypoint");
    }
    let binary = fs::canonicalize(root.join(entry)).map_err(|_| "Plugin executable is missing")?;
    let root = fs::canonicalize(root).map_err(|_| "Plugin path is unavailable")?;
    if !binary.starts_with(&root) || !binary.is_file() {
        return Err("Plugin entrypoint must resolve inside its directory");
    }
    if cfg!(windows)
        && !binary
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return Err("Plugin entrypoint must be a Windows executable");
    }
    if manifest.signature.is_none() && !allow_unsigned {
        return Err("Plugin manifest is unsigned");
    }
    let verified_digest = if manifest.sha256.is_some() || manifest.signature.is_some() {
        let hash = executable_sha256(&binary).map_err(|_| "Could not read plugin executable")?;
        if let Some(expected) = &manifest.sha256 {
            let mut decoded = [0; 32];
            hex::decode_to_slice(expected, &mut decoded)
                .map_err(|_| "Invalid plugin SHA-256: expected 64 hexadecimal digits")?;
            if decoded != hash.as_ref() {
                return Err("Plugin executable SHA-256 did not match the manifest");
            }
        }
        if let Some(encoded) = &manifest.signature {
            let sig = hex::decode(encoded).map_err(|_| "Invalid Ed25519 signature encoding")?;
            let payload = manifest
                .signing_payload(hash.as_ref())
                .map_err(|_| "Could not encode manifest for signature verification")?;
            if !trust.iter().any(|key| {
                signature::UnparsedPublicKey::new(&signature::ED25519, key)
                    .verify(&payload, &sig)
                    .is_ok()
            }) {
                return Err("Plugin signature did not match a trusted Ed25519 key");
            }
        }
        Some(hash)
    } else {
        None
    };
    Ok((binary, verified_digest))
}

pub(super) fn executable_sha256(path: &Path) -> io::Result<digest::Digest> {
    let mut file = fs::File::open(path)?;
    let mut context = digest::Context::new(&digest::SHA256);
    let mut bytes = [0; 16 * 1024];
    loop {
        let count = file.read(&mut bytes)?;
        if count == 0 {
            return Ok(context.finish());
        }
        context.update(&bytes[..count]);
    }
}
