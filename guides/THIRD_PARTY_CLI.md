# Third-party CLI drivers

A DriverSpec v1 describes how Kordox probes a CLI and supplies prompts, models, execution profiles and credentials. Install a CLI that supports noninteractive execution and complete any login on the device that runs it.

## Add a CLI

1. Open **设备状态 → 添加自定义 CLI**. Choose a unique ID and a display name, and enter a command on PATH or an absolute executable path.
2. Set the probe arguments. Start with `--version`. If the CLI exposes a noninteractive model or login-status command, supply it as the optional model-list or auth-check probe.
3. Enter the invocation arguments, prompt delivery and parser. Save and check the passive probe output for the executable path, version and model list. Use an explicit live probe to test a real model request.

This example describes a hypothetical `example-cli` that reads a prompt from stdin and writes plain text. Set the flags and default model to the values supported by your program.

```json
{
  "version": 1,
  "id": "example-cli",
  "displayName": "Example CLI",
  "source": "user",
  "command": "example-cli",
  "probe": {
    "versionArgs": ["--version"],
    "listModelsArgs": ["models", "--json"]
  },
  "invoke": {
    "baseArgs": ["run", "--model", "{cliModel}"],
    "promptDelivery": { "mode": "stdin" },
    "effortDelivery": { "mode": "none" },
    "outputParser": "plain-text",
    "capabilities": []
  },
  "profiles": {
    "readonly": { "extraArgs": [] }
  },
  "defaultModel": "example-model",
  "credentialPassthrough": { "allowEnvNames": [] },
  "timeoutSec": 300,
  "maxConcurrent": 1
}
```

## DriverSpec v1 fields

| Fields | Behavior |
| --- | --- |
| `version`, `id`, `displayName`, `source` | Use version `1`, a unique lowercase driver ID and source `user`. Built-in driver IDs are reserved. |
| `command`, `probe` | The executable and its argument vectors. `listModelsArgs` and `authCheckArgs` are optional. |
| `invoke.baseArgs` | Each array item is one argv token. Supported substitutions include `{cliModel}`, `{effort}` and `{promptFile}` in file-ref mode. Shell launchers, shell pipelines and unsafe flags are rejected. |
| `invoke.promptDelivery` | Use `stdin`, `arg` or `file-ref` and an optional `flag` for argument and file delivery. Argument delivery has a 24 KiB prompt limit. |
| `invoke.effortDelivery` | Use `none`, `args` with an argument vector, `model-suffix` with a separator, or `env` with a name ending in `_EFFORT`. |
| `invoke.outputParser` | Use `plain-text` for lines of text or a parser matching the CLI's structured JSON/JSONL protocol. `transport-events` is reserved for transport adapters. |
| `profiles` | `readonly.extraArgs` is required. Optional `workspace_write.extraArgs` documents the CLI's workspace-write profile. The desktop only routes user-defined drivers through the read-only profile in V1.2. |
| `credentialPassthrough.allowEnvNames` | Lists requested environment variable **names**. Grant passthrough in the active security policy for that driver. Keep values in the CLI's own credential store or its authorized environment. |
| `defaultModel`, `timeoutSec`, `maxConcurrent` | Default model, timeout from 1 to 7200 seconds, and concurrency from 1 to 8. |

The [Rust DriverSpec](../crates/arr-drivers/src/drivers.rs) is the field and validation reference. Driver configuration stays on the controller. For remote runs choose a driver advertised by the paired CNP node.

## Bind a driver to a workflow

1. In **画布**, select a workflow under **编排模板**. Use **复制定制** to start from the built-in flow, or **新建空白流程** to start a new one.
2. Edit a node and use **执行器与设备** to choose your CLI, device, model and effort. For a first run, bind your custom CLI to a read-only proposal or summary node. Leave **跨厂商回退** disabled if the workflow must stay with the selected vendor.
3. Connect the nodes in execution order and configure any review gate and its approve, reject or dispute edges. Keep write steps on an executor that supports an isolated workspace and grant the required write scope.
4. Save the workflow and select it before launching a new run in the project. Start with a small planning request, review its decisions in the board, and export a replay to inspect the selected routes and outputs.

The workflow model stores a snapshot per run, so later edits to the saved template affect subsequent runs. See [workflow template types and validation](../crates/arr-kernel/src/orchestrator/workflow.rs).
