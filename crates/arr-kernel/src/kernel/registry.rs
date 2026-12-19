use std::{
    collections::{hash_map::Entry, HashMap},
    sync::Arc,
    time::Duration,
};

use arr_kernel_api::{
    AppError, CapabilityId, CapabilityLookup, CommandHandler, ErrorCode, EventSubscriber, Hook,
    HookPoint, KernelModule, ModuleManifest, Registrar, Service, TopicPattern,
};

use super::{bus::Subscription, HookRegistry, InMemoryCommandBus};

#[derive(Default)]
pub(super) struct Capabilities(HashMap<CapabilityId, Service>);

impl Capabilities {
    pub(super) fn contains(&self, cap: CapabilityId) -> bool {
        self.0.contains_key(cap)
    }
}

impl CapabilityLookup for Capabilities {
    fn get(&self, cap: CapabilityId) -> Option<Service> {
        self.0.get(cap).cloned()
    }
}

#[derive(Default)]
pub(super) struct Registry {
    pub(super) commands: InMemoryCommandBus,
    pub(super) subscribers: Vec<Subscription>,
    pub(super) hooks: HookRegistry,
    pub(super) capabilities: Capabilities,
}

impl Registry {
    pub(super) fn register_module(
        &mut self,
        manifest: &ModuleManifest,
        module: &dyn KernelModule,
    ) -> Result<(), AppError> {
        let mut registrar = ModuleRegistrar {
            registry: self,
            manifest,
            provide_error: None,
        };
        let result = module.register(&mut registrar);
        // A rejected capability must fail assembly even if the module ignores the error.
        registrar.provide_error.map_or(result, Err)
    }
}

struct ModuleRegistrar<'a> {
    registry: &'a mut Registry,
    manifest: &'a ModuleManifest,
    provide_error: Option<AppError>,
}

impl Registrar for ModuleRegistrar<'_> {
    fn command(&mut self, name: &'static str, h: Arc<dyn CommandHandler>) -> Result<(), AppError> {
        self.registry.commands.register(name, h)
    }

    fn subscribe(&mut self, topic: TopicPattern, s: Arc<dyn EventSubscriber>) {
        self.registry.subscribers.push((topic, s));
    }

    fn hook(&mut self, point: HookPoint, priority: i32, timeout: Duration, h: Arc<dyn Hook>) {
        self.registry.hooks.register(point, priority, timeout, h);
    }

    fn provide(&mut self, cap: CapabilityId, svc: Service) -> Result<(), AppError> {
        let reason = if !self.manifest.provides.contains(&cap) {
            "not declared in the manifest"
        } else if let Entry::Vacant(entry) = self.registry.capabilities.0.entry(cap) {
            entry.insert(svc);
            return Ok(());
        } else {
            "already registered"
        };
        let error = AppError::new(
            ErrorCode::InvalidArgument,
            format!(
                "Module {} cannot provide capability {cap}: {reason}",
                self.manifest.id
            ),
        );
        self.provide_error.get_or_insert_with(|| error.clone());
        Err(error)
    }
}
