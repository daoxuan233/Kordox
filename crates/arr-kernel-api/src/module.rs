use std::{any::Any, sync::Arc, time::Duration};

use async_trait::async_trait;
use tokio::sync::watch;

use crate::{AppError, CommandHandler, EventSubscriber, Hook, HookPoint, TopicPattern};

pub type CapabilityId = &'static str;
pub type Service = Arc<dyn Any + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModuleManifest {
    pub id: &'static str,
    pub version: &'static str,
    /// Semver range of the kernel API targeted by this module.
    pub api: &'static str,
    pub provides: &'static [CapabilityId],
    pub requires: &'static [CapabilityId],
}

pub trait CapabilityLookup: Send + Sync {
    fn get(&self, cap: CapabilityId) -> Option<Service>;
}

#[derive(Clone)]
pub struct ModuleContext {
    pub shutdown: watch::Receiver<bool>,
    services: Arc<dyn CapabilityLookup>,
}

impl ModuleContext {
    pub fn new(shutdown: watch::Receiver<bool>, services: Arc<dyn CapabilityLookup>) -> Self {
        Self { shutdown, services }
    }

    pub fn service<T: Any + Send + Sync>(&self, cap: CapabilityId) -> Option<Arc<T>> {
        self.services.get(cap)?.downcast().ok()
    }
}

#[async_trait]
pub trait KernelModule: Send + Sync + 'static {
    fn manifest(&self) -> ModuleManifest;
    fn register(&self, r: &mut dyn Registrar) -> Result<(), AppError>;

    async fn start(&self, _ctx: ModuleContext) -> Result<(), AppError> {
        Ok(())
    }

    async fn stop(&self) -> Result<(), AppError> {
        Ok(())
    }
}

pub trait Registrar {
    /// Register `<module>.<verb>` (or `kernel.<verb>` for a kernel command). Names are unique.
    fn command(&mut self, name: &'static str, h: Arc<dyn CommandHandler>) -> Result<(), AppError>;
    fn subscribe(&mut self, topic: TopicPattern, s: Arc<dyn EventSubscriber>);
    fn hook(&mut self, point: HookPoint, priority: i32, timeout: Duration, h: Arc<dyn Hook>);
    /// Register a capability declared by this module. Capability IDs are unique.
    fn provide(&mut self, cap: CapabilityId, svc: Service) -> Result<(), AppError>;
}

impl dyn Registrar + '_ {
    /// Type erase a service without adding a generic method to the object-safe trait.
    pub fn provide_typed<T: Any + Send + Sync>(
        &mut self,
        cap: CapabilityId,
        svc: Arc<T>,
    ) -> Result<(), AppError> {
        self.provide(cap, svc)
    }
}
