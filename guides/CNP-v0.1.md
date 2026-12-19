# CNP v0.1

CNP connects a Kordox controller to an `asnode` worker or a transport sidecar. This guide describes the legacy `cnp/0.1` profile. Current controllers prefer `cnp/0.2` and still support `cnp/0.1` peers. Use the [JSON-RPC 2.0 specification](https://www.jsonrpc.org/specification) for the envelope and [the Rust DTOs](../crates/arr-cnp/src/node.rs) for CNP payload fields.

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

Each plugin directory has a `manifest.json` and a relative executable entrypoint inside that directory. The manifest fields in signing order are `id`, `name`, `version`, `protocolVersion`, `minCoreVersion`, `entrypoint`, `args`, `transports`, `capabilities` and `sha256`. Versions use SemVer, except `protocolVersion`. The `capabilities` object contains `invoke`, `abort` and `remoteJobs`.

New manifests include `sha256` as 64 hexadecimal characters for the executable digest. To sign, serialize the manifest fields in the order above as compact JSON with the `signature` field omitted. Include `args` as an array, including when empty. Append the 32 raw bytes of the executable SHA-256 digest to that JSON. Set `signature` to the hex-encoded Ed25519 signature over the concatenated bytes.

Installed plugins require signatures from trusted public keys. A legacy signed manifest may omit `sha256` because its signature still authenticates the actual digest. If `sha256` is present, the controller verifies it independently of the signature. The controller rechecks the verified executable digest before starting a new sidecar process. Configure trusted Ed25519 public keys as comma-separated 32-byte hex values in `ARRANGEMENT_PLUGIN_PUBLIC_KEYS`. An explicitly configured `ARRANGEMENT_PLUGIN_DIR` may load unsigned plugins in debug builds.

The controller uses stdio JSON-RPC with `params:{transportId,request}`. It calls `transport.health` with `request:null` and expects an array of node statuses. `transport.invoke` streams `transport.event` notifications with `{requestId,event}` before its final response. `transport.abort` takes `{spanId,reason}`. A failed health probe appears in plugin status and a later successful probe clears it.

Advertise optional `remote_job.*` methods by their exact names in `remoteJobs`. CNP v0.1 defines `inspect`, `diff`, `review`, `merge`, `discard`, `cancel`, `iso_gc` and `route_preview` under that namespace. Gate optional calls on the advertised methods and return a method error for unsupported operations. Custom transport IDs must be unique and cannot replace built-in transports. See [RPC envelopes and plugin manifest types](../crates/arr-cnp/src/rpc.rs) and [request and result types](../crates/arr-cnp/src/types.rs).

Each `remote_job.discard` target uses `remoteJobId`. The JSON-RPC error `data` is an `AppError`:

```json
{"code":"CONFIRMATION_REQUIRED","message":"Confirm at the remote provider","retryable":false,"detail":{"reason":"remote_redispatch","tier":"t2"}}
```

`detail.reason = "remote_redispatch"` requests external approval. It does not authorize a desktop confirmation digest or an automatic redispatch.

## CNP v0.2 negotiation

LAN TLS advertises `cnp/0.2`, then `cnp/0.1`. The `0.2` exporter label ends in `CNP-0.2`, and proofs start with `cnp/0.2 proof:`. After that prefix, encode the offered-list count, each offered protocol and the selected protocol (unsigned 32-bit big-endian counts and UTF-8 byte lengths). The client proof includes its `offered` list; pairing proofs use the empty list and the same selected version and exporter. The legacy exporter, proof and JSON shape are unchanged.

For SSH, send `node.info` with `params:{"protocols":["cnp/0.2","cnp/0.1"]}` before other requests. A legacy server replies with only `protocolVersion`; a current server selects the highest common version. `node.hello` and `health.ping` must agree with the selection. The controller rejects a lower version for a fingerprint it has already authenticated with `0.2`. Include `protocols`, when nonempty, directly after `protocolVersion` in a signed plugin manifest.

`job.create`, `job.events` (stream notifications and status query), `job.cancel`, `job.readback` and `caps.report` replace the corresponding legacy execution and passive probe calls on `0.2`. For a Git workspace, start with `bundle.put` carrying a `manifest` (`spanId`, `base`, `bytes` and the ordered `sha256` list). `bundle.ack` takes the manifest and returns a `received` bitmap of revalidated chunks. Send missing chunks using `bundle.put` with the same manifest and `chunk:{index,data}` (zero-based index, standard Base64, 4 MiB maximum decoded). `bundle.commit` revalidates every chunk and checks out the declared Git base before returning `ready:true`. Reconnect and submit the identical manifest to resume an interrupted upload; a changed manifest for the same span is rejected. Context Bundle compression and hashing are separate from this Git workspace transfer.
