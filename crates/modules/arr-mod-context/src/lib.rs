#![deny(clippy::unwrap_used, clippy::expect_used)]
#![deny(unsafe_code)]

mod assembler;
mod bundle;
pub mod secure_fs;

use std::{path::Path, sync::Arc};

use arr_kernel_api::{
    context::{ContextServices, CONTEXT, MIN_CHUNK_BYTES},
    AppError, KernelModule, ModuleContext, ModuleManifest, Registrar,
};
use async_trait::async_trait;

pub use bundle::{compressed_limit, validate_manifest, BundleStore, MAX_COMPRESSED_BYTES};

pub struct ContextModule(Arc<BundleStore>);

impl ContextModule {
    pub fn new(data_dir: &Path) -> Self {
        Self(Arc::new(BundleStore::new(data_dir, MIN_CHUNK_BYTES)))
    }
}

#[async_trait]
impl KernelModule for ContextModule {
    fn manifest(&self) -> ModuleManifest {
        ModuleManifest {
            id: "context",
            version: env!("CARGO_PKG_VERSION"),
            api: arr_kernel_api::API_REQ,
            provides: &[CONTEXT],
            requires: &[],
        }
    }

    fn register(&self, registrar: &mut dyn Registrar) -> Result<(), AppError> {
        registrar.provide(
            CONTEXT,
            Arc::new(ContextServices {
                assembler: self.0.clone(),
                bundles: self.0.clone(),
            }),
        )
    }

    async fn start(&self, _: ModuleContext) -> Result<(), AppError> {
        self.0.prune_if_due()
    }
}
