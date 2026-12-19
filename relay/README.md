# Kordox Relay

Kordox Relay is licensed under [FSL-1.1-ALv2](LICENSE.md). It builds as a single
binary from a standalone Cargo workspace and is not part of the root workspace.

From the repository root, with Rust 1.94.1:

```sh
cargo build --locked --release --manifest-path relay/Cargo.toml
cargo run --locked --release --manifest-path relay/Cargo.toml -- --help
cargo test --locked --manifest-path relay/Cargo.toml
```

Run `kordox-relay` without arguments to listen on `127.0.0.1:8787`. Use
`--listen ADDR`, `--max-mailboxes N` (default 1024), or `--max-queued-bytes N`
(default 268435456) to override these defaults. The relay serves plain WebSocket;
terminate TLS in front of it for `wss://relay.example.com`. Do not log upgrade
URLs, headers, or peer addresses at the TLS endpoint.

See the CCP frame specification for the wire
protocol. The relay validates admission and frame headers, not the encrypted
frame bodies. It keeps its registry and bounded queues in memory and logs only
counts. Restarting loses mailbox registrations and queued frames.

## Self-hosting

All configuration is supplied as command-line arguments. There are no
environment or configuration-file overrides. Numeric limits must be positive;
invalid arguments or memory arithmetic overflow exit with code 2.

| Parameter | Default | Effect |
| --- | --- | --- |
| `--listen ADDR` | `127.0.0.1:8787` | Plain WebSocket listener |
| `--max-mailboxes N` | 1024 | Registered mailboxes, including those awaiting reclamation |
| `--max-queued-bytes N` | 268435456 | Global queued payload ceiling |
| `--max-connections N` | 4 x max mailboxes | Global TCP budget, including unfinished handshakes |
| `--max-conns-per-ip N` | 64 | Concurrent sockets from one source |
| `--admits-per-ip-per-min N` | 600, burst 120 | Per-source well-formed admission attempts, checked before proof verification |
| `--new-mailboxes-per-ip-per-min N` | 60 | Per-source mailbox creations |
| `--mailboxes-per-source N` | 32 | Existing mailboxes charged to their original creating source |
| `--idle-timeout-secs N` | 600 | Release a slot after this long without inbound Binary, Ping, or Pong |
| `--mailbox-frames-per-sec N` | 400 | Shared per-mailbox rate, including Ping and Pong |
| `--mailbox-bytes-per-sec N` | 8388608 | Shared per-mailbox payload rate, including Ping and Pong payloads |
| `--trusted-proxy CIDR` | Empty; repeatable | Trust the rightmost forwarded hop from these TCP peers only |
| `--max-conns-per-proxy N` | Equal to max connections | TCP budget per trusted proxy address group |
| `--stats-interval-secs N` | 60 | Minimum interval between event-driven summaries |
| `--probe ADDR` | Standalone mode | Check WebSocket admission without creating a mailbox |

By default the source is the TCP peer, with IPv6 addresses grouped by /64.
For a trusted peer, the source is the **rightmost** IP in the combined
`X-Forwarded-For` headers. Missing, empty, invalid, and port-qualified values
share a bucket dedicated to that proxy; untrusted peers' headers are ignored.
Use only a single trusted hop and restrict direct access to the relay. At the TLS
terminator for `relay.example.com`, forward the upgrade and subprotocol, append
the immediately observed client IP as the rightmost hop, and apply your own
per-client connection limits and handshake deadlines. Never log upgrade URLs,
query strings, or forwarding or registration headers at the terminator.

For example, run the relay with `--trusted-proxy 127.0.0.1/32` and use a
dedicated nginx TLS virtual host on the same machine. Place this in the
`http` context and provision a certificate for the virtual host:

```nginx
limit_conn_zone $binary_remote_addr zone=relay_clients:10m;
server {
    listen 443 ssl;
    server_name relay.example.com;
    ssl_certificate /etc/nginx/tls/relay.crt;
    ssl_certificate_key /etc/nginx/tls/relay.key;
    access_log off;
    error_log /dev/null;
    client_header_timeout 10s;

    location / {
        limit_conn relay_clients 8;
        proxy_connect_timeout 2s;
        proxy_send_timeout 60s;
        proxy_read_timeout 660s;
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

Apply a per-client TCP budget at the proxy ingress as well: nginx's HTTP
connection limit applies only once the request headers have been read. Do not
enable debug request logging or change the standalone proxy's peer address
using client-supplied real-IP headers.

Global and peer TCP limits close the connection before HTTP; the proxy budget
replaces the direct per-source TCP check for trusted peers. After an upgrade,
rate, quota, or queue rejections close with 4429 and a reason-specific counter.
A source that fills its mailbox quota can still reconnect to existing
mailboxes. Quota is returned when an offline mailbox is reclaimed, 60 seconds
after the later of last disconnect and last queued-frame expiry. Idle slots
close with 1001, so send an inbound message within each idle timeout. Delivery
across slot replacement is at least once: an in-progress write to the old slot
does not remove the new slot's copy.

The deterministic role proof is valid within one minute on either side of the
relay's current minute. A captured upgrade URL may be reused within those three
minute values and replace a legitimate slot (4409). This affects availability,
not Noise confidentiality. Use TLS on all untrusted links, keep URLs out of
logs, and restrict the relay's ingress. Admission limits constrain repeated
attempts but do not change this proof-window behavior.

## Memory and health

Startup publishes two different byte ceilings. For M mailboxes and C sockets:

```text
queue_cap_bytes = min(max_queued_bytes, M * 64 * 65535)
memory_budget_bytes = runtime_base_cap_bytes + queue_cap_bytes
                    + inflight_cap_bytes + frame_alloc_cap_bytes
                    + queue_slots_cap_bytes + C * per_conn_bytes
                    + handshake_cap_bytes + table_cap_bytes
                    + limiter_cap_bytes + allocator_reserve_bytes
```

| Budget component | Estimate |
| --- | --- |
| Runtime base | 32 MiB for the executable, two runtime workers, stacks and fixed process state |
| In flight | C x 65,535 B for payloads still referenced by a sender, even after TTL expiry |
| Per-frame allocation | (M x 64 + C) x 192 B for the reference counts, frame and byte-buffer metadata, headers and alignment; queued payload buffers are copied to length-sized allocations |
| Queue slots | M x 2 x (64 x pointer size + 64 B); both directions can retain their historical capacity even though total occupancy is 64 |
| Per connection | 768 KiB for the task, wakeups, frame reassembly and temporary copies, plus read/write buffers and capacity growth |
| Handshake | C x 128 KiB for request/response storage and parser overhead, with an 8 KiB HTTP read cap |
| Mailbox table | M x 1,024 B for entries, buckets and growth |
| Limit tables | (2C + M) x 512 B for source and TCP proxy entries and growth, plus configured CIDR capacity |
| Allocator reserve | 32 MiB for allocator retention, fragmentation and runtime variation |

The WebSocket read buffer and write target are each 16 KiB; the hard write
buffer limit is 96 KiB. The budget is a conservative userspace estimate, not
an OS allocation reservation. Use the measured relay working set under full
queues, stalled receivers, and incomplete upgrades to validate your workload.
The Windows working-set acceptance round uses M=16, C=32 and a 16,776,960 B
payload ceiling. It measured about 6.4 MB idle and 26.4 MB peak (about 1.57
times the payload ceiling) with full queues, an unread receiver and unfinished
upgrades. Budget against the full published model rather than scaling this
observed ratio to larger workloads.
For cgroups, set `--memory` above the published process budget and leave room
for kernel socket buffers and the health-check process. Recheck on the target
OS and architecture.

```sh
docker build -f relay/Dockerfile -t kordox-relay:local relay
docker run --name kordox-relay --read-only --cap-drop ALL \
  --security-opt no-new-privileges --memory 256m -p 8787:8787 \
  kordox-relay:local --listen 0.0.0.0:8787 --max-mailboxes 32 \
  --max-connections 64 --max-queued-bytes 16777216
docker inspect -f '{{.State.Health.Status}}' kordox-relay
```

For public service, publish only behind the TLS terminator and firewall the
cleartext port. The container checks health every 5 seconds with a 3-second
timeout, 2-second start period, and three retries. The probe succeeds only if
it gets HTTP 101 selecting `kordox-relay.v1` and then WebSocket close 4400 within
2 seconds. It exits 1 for an unhealthy endpoint, including a degraded ledger.
There are no HTTP health or metrics routes. The `relay stats` summary is
event-driven, contains only numeric fields, and is emitted again on interrupt.
