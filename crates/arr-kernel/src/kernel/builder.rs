use std::{collections::HashSet, sync::Arc};

use arr_kernel_api::{
    isolation::{IsolationProvider, CAP_ISOLATION},
    AppError, CapabilityId, ErrorCode, KernelModule, ModuleContext, ModuleManifest,
};
use tokio::sync::watch;

use crate::storage::Storage;

use super::{
    registry::{Capabilities, Registry},
    HookRegistry, InMemoryCommandBus, InMemoryEventBus,
};

pub struct KernelBuilder {
    store: Storage,
    modules: Vec<Arc<dyn KernelModule>>,
}

impl KernelBuilder {
    pub fn new(store: Storage) -> Self {
        Self {
            store,
            modules: Vec::new(),
        }
    }

    pub fn with_module(mut self, module: Arc<dyn KernelModule>) -> Self {
        self.modules.push(module);
        self
    }

    pub fn build(self) -> Result<Kernel, AppError> {
        let api_version = semver::Version::parse(arr_kernel_api::API_VERSION);
        let mut ids = HashSet::new();
        let mut pending = Vec::with_capacity(self.modules.len());
        for module in self.modules {
            let manifest = module.manifest();
            // Reject the entire set before any registration, even for unsatisfied modules.
            if !matches!(
                (&api_version, semver::VersionReq::parse(manifest.api)),
                (Ok(version), Ok(req)) if req.matches(version)
            ) {
                return Err(AppError::new(
                    ErrorCode::InvalidArgument,
                    format!(
                        "Module {} requires kernel API '{}', provided {}",
                        manifest.id,
                        manifest.api,
                        arr_kernel_api::API_VERSION
                    ),
                ));
            }
            if !ids.insert(manifest.id) {
                return Err(AppError::new(
                    ErrorCode::InvalidArgument,
                    format!("Duplicate module ID {}", manifest.id),
                ));
            }
            pending.push((manifest, module));
        }
        let mut registry = Registry::default();
        let mut active = Vec::new();

        // Retry after registering providers, regardless of their position in the builder.
        // Only services actually provided by active modules can satisfy a requirement.
        let disabled = loop {
            let before = active.len();
            let mut waiting = Vec::new();
            for (manifest, module) in pending {
                if manifest
                    .requires
                    .iter()
                    .all(|cap| registry.capabilities.contains(cap))
                {
                    registry.register_module(&manifest, module.as_ref())?;
                    active.push((manifest, module));
                } else {
                    waiting.push((manifest, module));
                }
            }
            if active.len() == before || waiting.is_empty() {
                break waiting
                    .into_iter()
                    .map(|(manifest, _)| DisabledModule {
                        id: manifest.id,
                        missing: manifest
                            .requires
                            .iter()
                            .copied()
                            .filter(|cap| !registry.capabilities.contains(cap))
                            .collect(),
                    })
                    .collect();
            }
            pending = waiting;
        };

        Ok(Kernel {
            store: self.store,
            commands: registry.commands,
            events: InMemoryEventBus::new(registry.subscribers),
            hooks: Arc::new(registry.hooks),
            capabilities: Arc::new(registry.capabilities),
            modules: active,
            disabled,
            started: 0,
            shutdown: watch::Sender::new(false),
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct DisabledModule {
    pub id: &'static str,
    pub missing: Vec<CapabilityId>,
}

pub struct Kernel {
    store: Storage,
    commands: InMemoryCommandBus,
    events: InMemoryEventBus,
    hooks: Arc<HookRegistry>,
    capabilities: Arc<Capabilities>,
    modules: Vec<(ModuleManifest, Arc<dyn KernelModule>)>,
    disabled: Vec<DisabledModule>,
    started: usize,
    shutdown: watch::Sender<bool>,
}

impl Kernel {
    pub fn context(&self) -> Option<Arc<arr_kernel_api::context::ContextServices>> {
        arr_kernel_api::context::ContextServices::from_capabilities(self.capabilities())
    }

    pub fn capabilities(&self) -> &dyn arr_kernel_api::CapabilityLookup {
        self.capabilities.as_ref()
    }

    pub fn store(&self) -> &Storage {
        &self.store
    }

    pub fn commands(&self) -> &InMemoryCommandBus {
        &self.commands
    }

    pub fn events(&self) -> &InMemoryEventBus {
        &self.events
    }

    pub fn hooks(&self) -> &HookRegistry {
        &self.hooks
    }

    pub fn isolation_provider(&self) -> Option<Arc<dyn IsolationProvider>> {
        self.capabilities()
            .get(CAP_ISOLATION)?
            .downcast_ref::<Arc<dyn IsolationProvider>>()
            .cloned()
    }

    pub fn execution_hooks(&self) -> Arc<HookRegistry> {
        self.hooks.clone()
    }

    pub(crate) fn verifier_provider(&self) -> Option<Arc<dyn arr_kernel_api::VerifierProvider>> {
        self.capabilities()
            .get(arr_kernel_api::verify::CAP_VERIFIER)?
            .downcast_ref::<Arc<dyn arr_kernel_api::VerifierProvider>>()
            .cloned()
    }

    pub fn active_modules(&self) -> impl Iterator<Item = &ModuleManifest> {
        self.modules.iter().map(|(manifest, _)| manifest)
    }

    pub fn disabled_modules(&self) -> &[DisabledModule] {
        &self.disabled
    }

    /// Start modules in dependency order. A stopped kernel must be rebuilt before restarting.
    pub async fn start(&mut self) -> Result<(), AppError> {
        if *self.shutdown.borrow() {
            return Err(AppError::new(
                ErrorCode::InvalidArgument,
                "Kernel is shut down",
            ));
        }
        while let Some((_, module)) = self.modules.get(self.started) {
            let ctx = ModuleContext::new(self.shutdown.subscribe(), self.capabilities.clone());
            if let Err(error) = module.start(ctx).await {
                if let Err(cleanup) = self.stop().await {
                    tracing::warn!(code = ?cleanup.code, "Module cleanup after startup error failed");
                }
                return Err(error);
            }
            self.started += 1;
        }
        Ok(())
    }

    /// Signal shutdown, then stop all started modules in reverse order.
    pub async fn stop(&mut self) -> Result<(), AppError> {
        self.shutdown.send_replace(true);
        let mut first_error = None;
        while self.started > 0 {
            self.started -= 1;
            if let Err(error) = self.modules[self.started].1.stop().await {
                first_error.get_or_insert(error);
            }
        }
        first_error.map_or(Ok(()), Err)
    }
}
