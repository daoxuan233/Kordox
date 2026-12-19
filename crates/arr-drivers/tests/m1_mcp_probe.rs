#[path = "fixtures/mcp_cli.rs"]
mod mcp_cli;

use arr_drivers::runner::probe::mcp_probe;
use arr_types::{
    drivers::{McpInjection, McpProbe},
    execution::{EnvPlan, LaunchPlan, PromptDelivery, ARGV_POINTER_MAX},
    runner::contract::{ParserId, ResolvedInvocation},
    types::{Effort, Role},
    ExeCaps, RunnerKind,
};

#[tokio::test]
async fn mcp_requires_both_read_range_and_the_fresh_token() -> Result<(), Box<dyn std::error::Error>>
{
    let program = std::env::current_exe()?;
    let invocation = ResolvedInvocation {
        role: Role::Controller,
        provider: "custom".into(),
        alias: "fixture".into(),
        effort: Effort::Medium,
        cli_model: "model".into(),
        executable: "fixture".into(),
        runner: RunnerKind::Local,
        node: "local".into(),
        program_kind: arr_kernel_api::exec::program_kind(&program),
        program,
        args: vec![],
        prompt_delivery: PromptDelivery::Stdin { arg_marker: None },
        prompt_suffix: None,
        env: EnvPlan {
            inherit: true,
            remove: vec![],
            set: Default::default(),
        },
        timeout: std::time::Duration::from_secs(30),
        parser: ParserId::PlainText,
        aliases_revision: "test".into(),
    };
    let mut unprobed = ExeCaps::default();
    unprobed.supports_mcp.declared = Some(true);
    assert!(!unprobed.mcp_verified());
    for case in ["discovery", "audit-only", "token-only", "both"] {
        let probe = McpProbe {
            invocation: invocation.clone(),
            injection: McpInjection {
                config_flag: "--mcp-config".into(),
                server_name: "kordox".into(),
            },
            max_response_bytes: 4096,
            sidecar: mcp_cli::binary()?,
            challenge: arr_types::ids::new_id().parse()?,
        };
        let mut caps = mcp_probe(mcp_cli::services(case), probe).await?;
        if case == "both" {
            assert!(caps.mcp_verified());
            let proof = caps
                .supports_mcp
                .verified
                .as_mut()
                .ok_or("missing MCP proof")?;
            assert_eq!(proof.via, "probe:mcp");
            assert_eq!(proof.probe_version, ExeCaps::PROBE_VERSION);
            assert!(proof.at > 0);
            proof.probe_version += 1;
            assert!(!caps.mcp_verified());
        } else {
            assert!(caps.supports_mcp.verified.is_none(), "{case}");
            assert!(!caps.mcp_verified());
        }
    }
    Ok(())
}

#[test]
fn registration_shares_the_prompt_budget_and_rejects_batch_metacharacters() {
    let template = McpInjection {
        config_flag: "--mcp-config".into(),
        server_name: "kordox".into(),
    };
    let path = std::path::Path::new("C:/test (1)/mcp.json");
    let long = "a".repeat(ARGV_POINTER_MAX);
    assert!(template.config_args(&LaunchPlan::Direct, path, []).is_ok());
    assert!(template
        .config_args(&LaunchPlan::Direct, path, [long.as_str()])
        .is_err());
    assert!(template
        .config_args(&LaunchPlan::BatchFallback, path, [])
        .is_err());
}
