use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{self, Read},
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use arr_cnp::rpc::{advertised_protocol, PluginManifest};
use arr_types::{
    redact::Redactor,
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
                            .with_exec(registry.exec().clone())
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
                .chain(&mut status.capabilities.remote_jobs)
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
    advertised_protocol(&manifest.protocol_version, &manifest.protocols)
        .ok_or("Unsupported CNP protocol version")?;
    // Package versions are metadata; only the CNP version controls compatibility.
    semver::Version::parse(&manifest.min_core_version)
        .map_err(|_| "Invalid minimum core version")?;
    semver::Version::parse(&manifest.version).map_err(|_| "Invalid plugin version")?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::wire::wire::{value, Session, Wire};
    use crate::{runner::local_only, transport::ssh};
    use arr_cnp::{
        node::{HealthPong, NodeFeatures, NodeHello, NodeInfo, HEALTH_PING, NODE_HELLO, NODE_INFO},
        rpc::{CnpRequest, LEGACY_PROTOCOL_VERSION, PROTOCOL_VERSION},
    };

    #[test]
    fn verifies_v01_manifest_signature() -> Result<(), Box<dyn std::error::Error>> {
        use ring::signature::{Ed25519KeyPair, KeyPair};

        let root = tempfile::tempdir()?;
        let binary = b"legacy sidecar fixture";
        fs::write(root.path().join("legacy.exe"), binary)?;
        let unsigned = concat!(
            r#"{"id":"legacy","name":"Legacy","version":"1.0.0","protocolVersion":"cnp/0.1","#,
            r#""minCoreVersion":"1.0.0","entrypoint":"legacy.exe","args":[],"transports":["legacy"],"#,
            r#""capabilities":{"invoke":true,"abort":false,"remoteJobs":["remote_job.discard"]}}"#,
        );
        let hash = digest::digest(&digest::SHA256, binary);
        let mut payload = unsigned.as_bytes().to_vec();
        payload.extend_from_slice(hash.as_ref());
        let key = Ed25519KeyPair::from_seed_unchecked(&[7; 32])
            .map_err(|_| io::Error::other("invalid fixture key"))?;
        let mut wire: serde_json::Value = serde_json::from_str(unsigned)?;
        wire["signature"] = hex::encode(key.sign(&payload)).into();
        let mut manifest: PluginManifest = serde_json::from_value(wire)?;
        assert_eq!(manifest.signing_payload(hash.as_ref())?, payload);
        let trust = [key.public_key().as_ref().to_vec()];
        assert!(validate(root.path(), "legacy", &manifest, false, &trust).is_ok());
        manifest.capabilities.abort = true;
        assert!(validate(root.path(), "legacy", &manifest, false, &trust).is_err());
        Ok(())
    }

    #[tokio::test]
    async fn cnp_handshake_independent_of_pkg_version() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let package = semver::Version::parse(env!("CARGO_PKG_VERSION"))?;
        let identity = crate::transport::wire::load_identity(&root.join("node.pkcs8"))?;
        let info = NodeInfo {
            device_id: identity.fingerprint(),
            pubkey: identity.public_key(),
            display_name: "Version fixture".into(),
            os: std::env::consts::OS.into(),
            arch: std::env::consts::ARCH.into(),
            protocol_version: PROTOCOL_VERSION.into(),
            protocols: vec![PROTOCOL_VERSION.into(), LEGACY_PROTOCOL_VERSION.into()],
            capabilities: NodeFeatures {
                drivers: vec![],
                workspace_write: true,
                max_concurrent: 1,
            },
        };

        // LAN protocol version checks run against the real node in v12_m4_cnp_nodes.
        check_ssh(&info).await?;

        let paths = AppPaths {
            data_dir: root.to_owned(),
            db_path: root.join("test.db"),
            log_dir: root.join("logs"),
            config_dir: root.join("config"),
            aliases_path: root.join("aliases.json"),
            temp_dir: root.join("temp"),
            sandbox_work_dir: root.join("work"),
        };
        let plugins = root.join("plugins");
        let plugin = plugins.join("fixture");
        fs::create_dir_all(&plugin)?;
        let entrypoint = format!("fixture{}", std::env::consts::EXE_SUFFIX);
        fs::write(
            plugin.join(&entrypoint),
            b"discovery does not execute the entrypoint",
        )?;
        let manifest = PluginManifest {
            id: "fixture".into(),
            name: "Version fixture".into(),
            version: "1.0.0-rc.1+fixture".into(),
            protocol_version: PROTOCOL_VERSION.into(),
            protocols: vec![PROTOCOL_VERSION.into(), LEGACY_PROTOCOL_VERSION.into()],
            min_core_version: format!("{}.0.0", package.major + 1),
            entrypoint,
            args: vec![],
            transports: vec!["fixture-transport".into()],
            capabilities: Default::default(),
            sha256: None,
            signature: None,
        };
        fs::write(plugin.join("manifest.json"), serde_json::to_vec(&manifest)?)?;
        let mut registry = local_only();
        SidecarManager::default().scan(&plugins, true, &[], &paths, &mut registry);
        assert!(registry.contains("fixture-transport"));
        Ok(())
    }

    async fn check_ssh(info: &NodeInfo) -> Result<(), arr_types::error::AppError> {
        let (client, server) = tokio::io::duplex(4096);
        let (read, write) = tokio::io::split(client);
        let mut session = Session::new(Wire::new(read, write));
        let (read, write) = tokio::io::split(server);
        let mut server = Wire::new(read, write);
        tokio::try_join!(
            async {
                let peer = ssh::checked_info(&mut session, Some(&info.pubkey)).await?;
                assert_eq!(peer.device_id, info.device_id);
                assert_eq!(session.protocol(), info.protocol_version);
                session.check_hello(&peer).await?;
                ssh::check(&mut session).await
            },
            async {
                let req: CnpRequest = server.reader.required().await?;
                assert_eq!(req.method, NODE_INFO);
                server.writer.response(req.id, value(info)).await?;
                let req: CnpRequest = server.reader.required().await?;
                assert_eq!(req.method, NODE_HELLO);
                let hello = NodeHello {
                    protocol: info.protocol_version.clone(),
                    protocols: info.protocols.clone(),
                    device_id: info.device_id.clone(),
                    pubkey: info.pubkey.clone(),
                    os: info.os.clone(),
                    arch: info.arch.clone(),
                    agent_version: "999.9.0".into(),
                };
                server.writer.response(req.id, value(hello)).await?;
                let req: CnpRequest = server.reader.required().await?;
                assert_eq!(req.method, HEALTH_PING);
                let pong = HealthPong {
                    protocol_version: info.protocol_version.clone(),
                    protocols: info.protocols.clone(),
                    active_runs: 0,
                };
                server.writer.response(req.id, value(pong)).await
            },
        )?;
        Ok(())
    }
}
