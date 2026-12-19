//! In-process module assembly and dispatch for the M0 kernel.

mod builder;
mod bus;
mod hooks;
mod registry;

pub use builder::{DisabledModule, Kernel, KernelBuilder};
pub use bus::{InMemoryCommandBus, InMemoryEventBus};
pub use hooks::{HookEvaluation, HookRegistry, MAX_HOOK_TIMEOUT};

#[cfg(test)]
mod tests {
    use std::{
        error::Error,
        sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        },
        time::Duration,
    };

    use arr_kernel_api::{
        ActorContext, AppError, CapabilityId, CommandBus, CommandHandler, Envelope, ErrorCode,
        EventBus, EventSubscriber, GuardedAction, Hook, HookCtx, HookOutcome, HookPoint,
        KernelEvent, KernelModule, ModuleContext, ModuleManifest, Registrar, Tier, TopicPattern,
        TxScope,
    };
    use async_trait::async_trait;
    use serde_json::{json, Value};

    use crate::{paths::AppPaths, storage::Storage};

    use super::*;

    type TestResult = Result<(), Box<dyn Error>>;

    fn store(dir: &tempfile::TempDir) -> Result<Storage, AppError> {
        let base = dir.path();
        Storage::init(&AppPaths {
            data_dir: base.to_owned(),
            db_path: base.join("test.sqlite"),
            log_dir: base.join("logs"),
            config_dir: base.join("config"),
            aliases_path: base.join("aliases.toml"),
            temp_dir: base.join("temp"),
            sandbox_work_dir: base.join("work"),
        })
    }

    fn envelope<P>(topic: &str, payload: P) -> Envelope<P> {
        Envelope {
            topic: topic.into(),
            schema: 1,
            run_id: Some("run".into()),
            seq: None,
            idempotency_key: Some("request".into()),
            actor: ActorContext::system(),
            occurred_at: 0,
            payload,
        }
    }

    struct Echo(Tier);

    #[async_trait]
    impl CommandHandler for Echo {
        fn guarded_action(&self, cmd: &Envelope<Value>) -> Result<GuardedAction, AppError> {
            Ok(GuardedAction {
                name: "noop.echo",
                tier: self.0,
                target_id: cmd.run_id.clone().unwrap_or_default(),
                capability: "noop.echo",
                confirm: None,
                external_approval_only: false,
                desktop_only: false,
                dispatch: None,
                confirm_code: false,
                factors: None,
            })
        }

        async fn handle(
            &self,
            cmd: Envelope<Value>,
            _tx: &mut dyn TxScope,
        ) -> Result<Value, AppError> {
            Ok(cmd.payload)
        }
    }

    #[derive(Default)]
    struct Probe {
        events: AtomicUsize,
        hooks: AtomicUsize,
    }

    #[async_trait]
    impl EventSubscriber for Probe {
        async fn on_event(&self, e: &Envelope<KernelEvent>) -> Result<(), AppError> {
            assert_eq!(e.seq, Some(1));
            self.events.fetch_add(1, Ordering::Relaxed);
            Ok(())
        }
    }

    #[async_trait]
    impl Hook for Probe {
        fn id(&self) -> &'static str {
            "noop.hook"
        }

        async fn call(&self, _ctx: &mut HookCtx<'_>) -> Result<HookOutcome, AppError> {
            self.hooks.fetch_add(1, Ordering::Relaxed);
            Ok(HookOutcome::Continue)
        }
    }

    struct NoopModule(&'static str, &'static [CapabilityId], Arc<Probe>);

    impl KernelModule for NoopModule {
        fn manifest(&self) -> ModuleManifest {
            ModuleManifest {
                id: self.0,
                version: "0.1.0",
                api: arr_kernel_api::API_REQ,
                provides: &[],
                requires: self.1,
            }
        }

        fn register(&self, r: &mut dyn Registrar) -> Result<(), AppError> {
            r.command("noop.echo", Arc::new(Echo(Tier::T0)))?;
            r.subscribe(TopicPattern::new("mod.noop.*"), self.2.clone());
            r.hook(
                HookPoint::BeforeDispatch,
                0,
                Duration::from_secs(1),
                self.2.clone(),
            );
            Ok(())
        }
    }

    #[tokio::test]
    async fn noop_module_registers_command_hook_subscriber() -> TestResult {
        let dir = tempfile::tempdir()?;
        let probe = Arc::new(Probe::default());
        let kernel = KernelBuilder::new(store(&dir)?)
            .with_module(Arc::new(NoopModule("noop", &[], probe.clone())))
            .build()?;
        let cmd = envelope("noop.echo", json!({"ping": true}));
        assert_eq!(
            kernel.commands().dispatch("noop.echo", cmd.clone()).await?,
            cmd.payload
        );
        let ctx = HookCtx::BeforeDispatch {
            run_id: "run",
            step_id: "step",
            task_card_id: Some("card"),
        };
        assert_eq!(
            kernel.hooks().run(ctx, HookOutcome::Continue).await.outcome,
            HookOutcome::Continue
        );
        assert_eq!(probe.hooks.load(Ordering::Relaxed), 1);

        let bus = kernel.events();
        let mut stream = bus.subscribe(TopicPattern::new("mod.noop.*"));
        let mut unrelated = bus.subscribe(TopicPattern::new("mod.noopish.*"));
        let mut event = envelope(
            "mod.noop.notice",
            KernelEvent::Extension {
                module_id: "noop".into(),
                kind: "notice".into(),
                payload: json!({"value": [1, null]}),
            },
        );
        let seq = bus.publish(event.clone()).await?;
        assert_eq!(seq, 1);
        event.seq = Some(seq);
        assert_eq!(stream.try_recv()?, event);
        assert!(matches!(
            unrelated.try_recv(),
            Err(tokio::sync::mpsc::error::TryRecvError::Empty)
        ));
        assert_eq!(probe.events.load(Ordering::Relaxed), 1);
        Ok(())
    }

    #[test]
    fn duplicate_command_rejected() -> TestResult {
        let dir = tempfile::tempdir()?;
        let result = KernelBuilder::new(store(&dir)?)
            .with_module(Arc::new(NoopModule("first", &[], Arc::default())))
            .with_module(Arc::new(NoopModule("second", &[], Arc::default())))
            .build();
        assert!(
            matches!(result, Err(error) if error.code == ErrorCode::InvalidArgument && error.message.contains("noop.echo"))
        );
        Ok(())
    }

    #[test]
    fn duplicate_module_id_rejected_even_if_one_is_disabled() -> TestResult {
        let dir = tempfile::tempdir()?;
        let result = KernelBuilder::new(store(&dir)?)
            .with_module(Arc::new(NoopModule("noop", &["missing"], Arc::default())))
            .with_module(Arc::new(NoopModule("noop", &[], Arc::default())))
            .build();
        assert!(
            matches!(result, Err(error) if error.code == ErrorCode::InvalidArgument
                && error.message.contains("Duplicate module ID noop"))
        );
        Ok(())
    }

    #[tokio::test]
    async fn missing_required_capability_disables_module_only() -> TestResult {
        let dir = tempfile::tempdir()?;
        let kernel = KernelBuilder::new(store(&dir)?)
            // Both would register the same command if the missing requirement were ignored.
            .with_module(Arc::new(NoopModule(
                "disabled",
                &["missing"],
                Arc::default(),
            )))
            .with_module(Arc::new(NoopModule("active", &[], Arc::default())))
            .build()?;
        assert_eq!(
            kernel.disabled_modules(),
            [DisabledModule {
                id: "disabled",
                missing: vec!["missing"]
            }]
        );
        assert_eq!(
            kernel
                .active_modules()
                .map(|module| module.id)
                .collect::<Vec<_>>(),
            ["active"]
        );
        let cmd = envelope("noop.echo", json!("still running"));
        assert_eq!(
            kernel.commands().dispatch("noop.echo", cmd.clone()).await?,
            cmd.payload
        );
        Ok(())
    }

    struct CapabilityModule(ModuleManifest, bool);

    #[async_trait]
    impl KernelModule for CapabilityModule {
        fn manifest(&self) -> ModuleManifest {
            self.0
        }

        fn register(&self, registrar: &mut dyn Registrar) -> Result<(), AppError> {
            if self.1 {
                for cap in self.0.provides {
                    registrar.provide_typed(cap, Arc::new(17_u32))?;
                }
            }
            Ok(())
        }

        async fn start(&self, ctx: ModuleContext) -> Result<(), AppError> {
            assert!(!*ctx.shutdown.borrow());
            for cap in self.0.requires {
                assert_eq!(ctx.service::<u32>(cap).as_deref(), Some(&17));
                assert!(ctx.service::<String>(cap).is_none());
            }
            Ok(())
        }
    }

    fn capability_module(
        id: &'static str,
        provides: &'static [CapabilityId],
        requires: &'static [CapabilityId],
        installs: bool,
    ) -> Arc<CapabilityModule> {
        Arc::new(CapabilityModule(
            ModuleManifest {
                id,
                version: "0.1.0",
                api: arr_kernel_api::API_REQ,
                provides,
                requires,
            },
            installs,
        ))
    }

    #[test]
    fn undeclared_capability_provide_rejected() -> TestResult {
        struct UndeclaredProvider;

        impl KernelModule for UndeclaredProvider {
            fn manifest(&self) -> ModuleManifest {
                ModuleManifest {
                    id: "undeclared-provider",
                    version: "0.1.0",
                    api: arr_kernel_api::API_REQ,
                    provides: &["metrics"],
                    requires: &[],
                }
            }

            fn register(&self, registrar: &mut dyn Registrar) -> Result<(), AppError> {
                assert!(matches!(
                    registrar.provide("storage", Arc::new(17_u32)),
                    Err(error) if error.code == ErrorCode::InvalidArgument
                ));
                Ok(())
            }
        }

        let dir = tempfile::tempdir()?;
        let result = KernelBuilder::new(store(&dir)?)
            .with_module(Arc::new(UndeclaredProvider))
            .build();
        assert!(
            matches!(result, Err(error) if error.code == ErrorCode::InvalidArgument
                && error.message.contains("undeclared-provider cannot provide capability storage")
                && error.message.contains("not declared"))
        );
        Ok(())
    }

    #[test]
    fn duplicate_capability_provide_rejected() -> TestResult {
        let dir = tempfile::tempdir()?;
        let result = KernelBuilder::new(store(&dir)?)
            .with_module(capability_module("first", &["storage"], &[], true))
            .with_module(capability_module("second", &["storage"], &[], true))
            .build();
        assert!(
            matches!(result, Err(error) if error.code == ErrorCode::InvalidArgument
                && error.message.contains("second cannot provide capability storage")
                && error.message.contains("already registered"))
        );
        Ok(())
    }

    #[tokio::test]
    async fn requires_use_live_providers_even_if_registered_later() -> TestResult {
        let dir = tempfile::tempdir()?;
        let mut kernel = KernelBuilder::new(store(&dir)?)
            .with_module(capability_module("consumer", &[], &["storage"], false))
            .with_module(capability_module(
                "blocked-provider",
                &["other"],
                &["absent"],
                true,
            ))
            .with_module(capability_module("transitive", &[], &["other"], false))
            .with_module(capability_module(
                "advertised-only",
                &["absent"],
                &[],
                false,
            ))
            .with_module(capability_module("real-provider", &["storage"], &[], true))
            .build()?;
        assert_eq!(
            kernel
                .active_modules()
                .map(|module| module.id)
                .collect::<Vec<_>>(),
            ["advertised-only", "real-provider", "consumer"]
        );
        assert_eq!(
            kernel.disabled_modules(),
            [
                DisabledModule {
                    id: "blocked-provider",
                    missing: vec!["absent"]
                },
                DisabledModule {
                    id: "transitive",
                    missing: vec!["other"]
                },
            ]
        );
        kernel.start().await?;
        kernel.stop().await?;
        Ok(())
    }

    #[tokio::test]
    async fn command_shell_does_not_handle_guarded_writes() -> TestResult {
        let mut bus = InMemoryCommandBus::default();
        bus.register("noop.write", Arc::new(Echo(Tier::T1)))?;
        let result = bus
            .dispatch("noop.write", envelope("noop.write", Value::Null))
            .await;
        assert!(matches!(result, Err(error) if error.code == ErrorCode::NotImplemented));
        Ok(())
    }

    #[tokio::test]
    async fn full_event_stream_backpressures_without_partial_delivery() -> TestResult {
        let bus = InMemoryEventBus::default();
        let event = envelope(
            "kernel.run.started",
            KernelEvent::RunStarted {
                run_id: "run".into(),
            },
        );
        let mut full = bus.subscribe(TopicPattern::new("kernel.run.*"));
        let capacity = full.max_capacity() as u64;
        for seq in 1..=capacity {
            assert_eq!(bus.publish(event.clone()).await?, seq);
        }
        let mut empty = bus.subscribe(TopicPattern::new("kernel.run.started"));
        assert!(matches!(bus.publish(event.clone()).await, Err(error) if error.retryable));
        assert!(matches!(
            empty.try_recv(),
            Err(tokio::sync::mpsc::error::TryRecvError::Empty)
        ));
        assert_eq!(full.try_recv()?.seq, Some(1));
        assert_eq!(bus.publish(event).await?, capacity + 1);
        assert_eq!(empty.try_recv()?.seq, Some(capacity + 1));
        Ok(())
    }
}
