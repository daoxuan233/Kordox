<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/kordox-mark-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/kordox-mark.svg" />
    <img src="assets/brand/kordox-mark.svg" alt="Kordox Logo" width="88" height="88" />
  </picture>

  <h1>Kordox</h1>
  <p><strong>Zero-API-key multi-CLI desktop orchestrator — unify your Claude, Codex, Gemini & custom coding CLIs with cross-review gates, open DAG workflows, and cross-device compute sharing.</strong></p>

  <p>
    <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
  </p>

  <p>
    <a href="https://github.com/daoxuan233/Kordox/releases/tag/v0.2.1-public"><strong>⬇ Download Desktop Installers</strong></a> ·
    <a href="guides/THIRD_PARTY_CLI.md">Custom CLI Guide</a> ·
    <a href="guides/CNP-v0.1.md">CNP v0.1 Spec</a> ·
    <a href="CONTRIBUTING.md">Contributing</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/License-Apache--2.0-E04F2E?style=flat-square" alt="License Apache-2.0" />
    <img src="https://img.shields.io/badge/Version-v0.2.1--public-111110?style=flat-square" alt="Version v0.2.1-public" />
    <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-2A2926?style=flat-square" alt="Platforms" />
    <img src="https://img.shields.io/badge/Protocol-CNP%20v0.1-2A2926?style=flat-square" alt="CNP v0.1" />
  </p>
</div>

---

## Why Kordox?

Most AI coding tools force you to buy another API proxy or lock orchestration into a fixed single-vendor prompt loop. **Kordox** connects directly to the coding CLIs already signed in across your machines:

- **Zero-API-Key Orchestration**: Dispatch local or remote CLI logins (`claude`, `codex`, `agy`, etc.) without middleman markups, plus a 3-step **DriverSpec v1** wizard to onboard arbitrary third-party or custom-scripted CLIs ([Custom CLI Guide](guides/THIRD_PARTY_CLI.md)).
- **Vendor-Neutral Seats & Multi-Device Assignment**: No role is locked to a single vendor. Assign any compatible CLI, model alias, reasoning effort, and device across all 6 logical slots (Controller, Planner, Reviewer, Synthesizer, Executor, Verifier)—pick **All Claude**, **All Codex**, **All Gemini**, **Mixed**, or **Custom** presets, and assign different machines running the same CLI independently.
- **Safe Code Writing, Cross-Review & Seat-Level Network Policy**: Planning stays separate from disk writes. Sandbox runs isolate mutations via project write locks and Git worktrees, enforce multi-model **R1–R3 cross-review** before merging, and reap entire process trees on abort. Outbound access is governed per seat (`off` / `api` default / `allowlist` T2 / `open` T3) with chained audit records; carriers without enforceable isolation or network control clearly report it.
- **Open Visual DAG Workflows**: Clone the built-in collaboration graph or design your own parallel fan-out/fan-in DAG pipeline—bind any node to any device and CLI driver, configure approval gates, and inspect redacted replay archives.
- **Cross-Device Compute Pool (`Windows / macOS / Linux`)**: Pool idle machines on your LAN or over SSH using TLS 1.3 + **6-digit one-time pairing codes** + Ed25519 fingerprint pinning, or run the standalone headless worker `asnode`.

---

## Interface Overview

<table>
  <tr>
    <td width="50%">
      <strong>Orchestration Workbench &amp; Cross-Review</strong><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/orch-done-dark-1440.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/orch-done-light-1440.png" />
        <img src="assets/screenshots/orch-done-dark-1440.png" alt="Kordox Orchestration Workbench" />
      </picture>
    </td>
    <td width="50%">
      <strong>Open DAG Workflow Canvas</strong><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/canvas-live-dark-1440.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/canvas-live-light-1440.png" />
        <img src="assets/screenshots/canvas-live-light-1440.png" alt="Kordox Workflow Canvas" />
      </picture>
    </td>
  </tr>
  <tr>
    <td colspan="2">
      <strong>Concurrency Timeline &amp; Executor Matrix</strong><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/board-timeline-dark-1440.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/board-timeline-light-1440.png" />
        <img src="assets/screenshots/board-timeline-dark-1440.png" alt="Kordox Work Board" />
      </picture>
    </td>
  </tr>
</table>

---

## Quickstart

### Option 1: Desktop App (3 Minutes)

1. Download the installer for your OS from [**Public preview `v0.2.1-public`**](https://github.com/daoxuan233/Kordox/releases/tag/v0.2.1-public):
   - **Windows**: `.msi` or `-setup.exe`
   - **macOS**: `.dmg`
   - **Linux**: `.AppImage` or `.deb`
2. Launch **Kordox** and walk through the **4-step consent onboarding** to authorize passive CLI detection (version probes only—zero quota consumed), pick your local execution policy preset, and choose a collaboration preset (**All Claude / All Codex / All Gemini / Mixed / Custom**).
3. Open a Git repository, pick a workflow template or write a prompt, and dispatch your first orchestrated run.

**Windows MSI:** If you installed an internal preview MSI with a version higher than `0.2.0.0`, uninstall it first. Windows Installer treats a lower version as a downgrade.

### Option 2: Connect Another Machine

- **LAN One-Time Pairing**: On the worker computer, open **设备状态 → 共享本机算力** to toggle local compute sharing (or launch `asnode --help` on headless servers). On the controller, open **添加算力设备 → 局域网配对码** and enter the host address, 6-digit one-time code, and verified Ed25519 fingerprint.
- **SSH Host**: Ensure OpenSSH access works first, then use **添加算力设备 → SSH 主机** (`asnode --stdio` light-node mode or direct read-only CLI mode).

### Option 3: Build from Source (Developers)

Requirements: **Git**, **Node.js >= 24.18.0**, **Rust 1.94.1**, and [Tauri v2 system prerequisites](https://v2.tauri.app/start/prerequisites/) (MSVC C++ & WebView2 on Windows).

```sh
git clone https://github.com/daoxuan233/Kordox.git
cd Kordox
npm ci
cargo build --locked -p asnode
npm run tauri -- dev
```

To build production installers locally:

```sh
npm run tauri -- build
```

---

## Open-Core Distribution Boundary

| Component | License | Included in Clean Public Repo | Purpose |
| :--- | :--- | :--- | :--- |
| Desktop UI (`React 19 + Vite`) &amp; Tauri Host | Apache-2.0 | Yes | Workbench, DAG editor, consent/driver wizards, device pool |
| `arr-kernel` / `arr-drivers` / `arr-cnp` | Apache-2.0 | Yes | DAG scheduler, `PolicyEngine`, `DriverSpec v1`, `Redactor`, `Transport` |
| `asnode` Headless Worker Binary | Apache-2.0 | Yes | Cross-platform `--stdio` &amp; LAN TLS 1.3 worker with Git bundle sync |
| Built-in `local` / `ssh` / `lan` Transports | Apache-2.0 | Yes | Out-of-the-box local and cross-device execution without third-party plugins |
| Commercial Wide-Area Sidecar Plugins | Commercial | Optional External Sidecar | Loaded dynamically via signed CNP manifests (`SidecarManager`); omitted without affecting Open-Core features |

---

## Documentation & Governance

- [README (简体中文)](README.zh-CN.md)
- [CNP v0.1 Protocol Specification](guides/CNP-v0.1.md)
- [Third-Party CLI & Custom Workflow Guide](guides/THIRD_PARTY_CLI.md)
- [Apache License 2.0](LICENSE) · [NOTICE](NOTICE) · [Trademark Policy](TRADEMARK.md) · [CLA](CLA.md) · [Contributing Guide](CONTRIBUTING.md)
