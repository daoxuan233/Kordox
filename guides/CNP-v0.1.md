# CNP v0.1

CNP connects a Kordox controller to an `asnode` worker or a transport sidecar. The protocol identifier is `cnp/0.1`. Use the [JSON-RPC 2.0 specification](https://www.jsonrpc.org/specification) for the envelope and [the Rust DTOs](../crates/arr-cnp/src/node.rs) for CNP payload fields.

## Framing

Send one UTF-8 JSON object per line, terminated by LF. Node payloads are limited to 16 MiB before LF. For sidecar interoperability, keep the complete line including LF within 16 MiB. Standard output on stdio connections carries frames only. Use an unsigned 64-bit integer `id` for each request and match replies by `id`. Responses have exactly one of `result` or `error`. Notifications carry `method` and optional `params` with no `id`. Send requests individually.

```json
{"jsonrpc":"2.0","id":1,"method":"node.hello","params":{}}
```

`node.hello` returns `protocol`, `deviceId`, `pubkey`, `os`, `arch` and `agentVersion`. `node.info` returns `NodeInfo`, which includes the node's display name, protocol version and capabilities. Refuse a node whose protocol version differs from `cnp/0.1`. On node RPC, unknown methods return `-32601`, invalid arguments return `-32602`, and other application errors use `-32000` with an optional `AppError` payload in `error.data`.

## SSH and LAN handshake

**SSH stdio.** The controller authenticates the host through OpenSSH host-key verification and runs `asnode --stdio` on the worker. The first line from the controller is an RPC request. Use `node.hello` and `health.ping` to validate the session. SSH account access authorizes this session.

**LAN TLS.** Use TLS 1.3 with ALPN `cnp/0.1`. The node uses a self-signed Ed25519 certificate. The controller pins the SHA-256 fingerprint of the 32-byte public key, verified out of band during pairing. A pin is required for non-loopback connections. Both endpoints derive 32 bytes of TLS exporter material with label `EXPORTER-Arrangement-Studio-CNP-0.1` and no context.

The TLS handshake is followed by three newline-delimited JSON objects before RPC starts.

1. Node → controller sends `NodeInfo`. The controller verifies that `protocolVersion` is `cnp/0.1` and that the certificate fingerprint, `deviceId` and the fingerprint of `pubkey` agree.
2. Controller → node sends `{"pubkey":"…","signature":"…"}`. The signature proves possession of the controller key with purpose `client`.
3. Node → controller sends `{"paired":true}` or `{"paired":false}` from its persisted controller trust ledger.

Public keys and Ed25519 signatures on LAN use standard Base64. A proof signs the concatenation of the ASCII prefix `cnp/0.1 proof:`, the ASCII purpose, `:`, the 32 raw exporter bytes and the exact Base64 controller public key bytes.

### Pairing and consent

For an unpaired TLS session, `node.pair` accepts `{code, pubkey, signature}`, where the controller key matches the handshake and the proof purpose is `pair`. The code is a six-digit string valid for five minutes, with at most five incorrect code attempts. A successful pair consumes the code and saves the controller's key. The controller verifies `{node, controllerId, signature}` with proof purpose `paired` and the pinned node key.

After authorization, `consent.describe` describes PATH lookup, environment names and directories. `consent.grant` with `{"confirmed":true}` grants consent for the current LAN connection. Obtain consent before CLI probes, workspace operations or execution. `health.ping` reports `protocolVersion` and `activeRuns`.

## Execution and workspace sync

| Method | Request and result |
| --- | --- |
| `driver.probe` / `probe.passive` | Optional `driverId`, then detected drivers with versions, models and providers. |
| `probe.live` | `driverId`, `model` and `confirmed:true`, then an explicit live probe result. |
| `run.start` / `task.create` | `RunStart` with `spanId`, `driverId`, `model`, `effort`, `prompt`, `writeScope` and optional `allowedPaths` and `workspaceRef`. Returns `RunStatus`. |
| `run.event` | Notification carrying `spanId`, structured `events` and optional `raw`, `exit` or `error`. |
| `run.cancel` / `task.cancel` | `spanId` and `reason`. |
| `task.readback` / `task.events` | `spanId`, then the persisted `RunStatus`. |
| `workspace.sync_bundle` / `workspace.prepare` | `spanId`, Git `base`, byte `offset`, standard Base64 `data` and `done`. Returns `nextOffset` and `ready`. |
| `workspace.fetch_diff` | `spanId`, then `base`, `head`, `stat` and `patch`. |
| `workspace.harvest_bundle` / `workspace.collect` | `spanId` and byte `offset`, then `base`, `head`, `offset`, Base64 `data` and `done`. |
| `workspace.discard` | `spanId`. Removes the inactive task workspace. |

For `workspace-write`, prepare a Git bundle before starting the task. Use chunks of at most 256 KiB decoded and at most 128 MiB per bundle. Start at offset zero, advance only to the acknowledged `nextOffset`, and set `done` on the final upload. Wait for `ready:true` and pass the same `spanId` as `workspaceRef`. Paths in `allowedPaths` are relative to the workspace. The node stages a checkout and verifies the base before publishing it.

Task state is scoped to the authenticated peer and span. Reuse the span ID to read back a lost response. If the worker reports `result_unknown`, reconcile task and workspace state before retrying. Use `workspace.fetch_diff` to preview changes and `workspace.harvest_bundle` to collect Git objects. Apply changes through the controller's review and write-scope checks.

## Transport sidecars

Each plugin directory has a `manifest.json` and a relative executable entrypoint inside that directory. The manifest fields in signing order are `id`, `name`, `version`, `protocolVersion`, `minCoreVersion`, `entrypoint`, `args`, `transports`, `capabilities` and `sha256`. Versions use SemVer, except `protocolVersion`. The `capabilities` object contains `invoke`, `abort` and `remoteTasks`.

New manifests include `sha256` as 64 hexadecimal characters for the executable digest. To sign, serialize the manifest fields in the order above as compact JSON with the `signature` field omitted. Include `args` as an array, including when empty. Append the 32 raw bytes of the executable SHA-256 digest to that JSON. Set `signature` to the hex-encoded Ed25519 signature over the concatenated bytes.

Installed plugins require signatures from trusted public keys. A legacy signed manifest may omit `sha256` because its signature still authenticates the actual digest. If `sha256` is present, the controller verifies it independently of the signature. The controller rechecks the verified executable digest before starting a new sidecar process. Configure trusted Ed25519 public keys as comma-separated 32-byte hex values in `ARRANGEMENT_PLUGIN_PUBLIC_KEYS`. An explicitly configured `ARRANGEMENT_PLUGIN_DIR` may load unsigned plugins in debug builds.

The controller uses stdio JSON-RPC with `params:{transportId,request}`. It calls `transport.health` with `request:null` and expects an array of node statuses. `transport.invoke` streams `transport.event` notifications with `{requestId,event}` before its final response. `transport.abort` takes `{spanId,reason}`. A failed health probe appears in plugin status and a later successful probe clears it.

Advertise optional `remote_task.*` methods by their exact names in `remoteTasks`. CNP v0.1 defines `inspect`, `diff`, `review`, `merge`, `discard`, `cancel`, `iso_gc`, `route_preview` and `legacy_sync_pause` under that namespace. Gate optional calls on the advertised methods and return a method error for unsupported operations. Custom transport IDs must be unique and cannot replace built-in transports. See [RPC envelopes and plugin manifest types](../crates/arr-cnp/src/rpc.rs) and [request and result types](../crates/arr-cnp/src/types.rs).
