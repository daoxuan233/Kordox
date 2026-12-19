<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/kordox-mark-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/kordox-mark.svg" />
    <img src="assets/brand/kordox-mark.svg" alt="Kordox Logo" width="88" height="88" />
  </picture>

  <h1>Kordox</h1>
  <p><strong>零 API 中转费的多模型 CLI 桌面编排工作台——聚拢你现有的 Claude、Codex、Gemini 与自定义命令行工具，内置隔离沙箱、交叉审查门禁、开放 DAG 画布与跨设备算力协同。</strong></p>

  <p>
    <a href="README.md">English</a> · <strong>简体中文</strong>
  </p>

  <p>
    <a href="https://github.com/daoxuan233/Kordox/releases/tag/v0.2.1-public"><strong>⬇ 前往 Releases 下载桌面安装包</strong></a> ·
    <a href="guides/THIRD_PARTY_CLI.md">自定义 CLI 指南</a> ·
    <a href="guides/CNP-v0.1.md">CNP v0.1 协议</a> ·
    <a href="CONTRIBUTING.md">参与贡献</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/License-Apache--2.0-E04F2E?style=flat-square" alt="License Apache-2.0" />
    <img src="https://img.shields.io/badge/Version-v0.2.1--public-111110?style=flat-square" alt="Version v0.2.1-public" />
    <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-2A2926?style=flat-square" alt="Platforms" />
    <img src="https://img.shields.io/badge/Protocol-CNP%20v0.1-2A2926?style=flat-square" alt="CNP v0.1" />
  </p>
</div>

---

## 为什么做 Kordox？

市面上的多数 AI 编程客户端要么让你重新充值按 Token 买中转 Key，要么把协作流程写死在单一家模型里。**Kordox** 直接调用你本地或远程电脑上已经登录好的各路 CLI 工具：

- **自带订阅，零中间商差价（Zero-API-Key）**：直接调度本机或远端已登录的 `claude`、`codex`、`agy` 等 CLI；并内置 3 步 **自定义 CLI 接入向导**（`DriverSpec v1`），任意命令行软件都能按标准协议无缝并入工作台（[自定义 CLI 指南](guides/THIRD_PARTY_CLI.md)）。
- **全面中立的席位与多设备自由指派**：角色不与特定厂商绑定，6 个逻辑槽位（中控、规划、审查、综合、执行、验证）均可自由绑定任意兼容工具、模型别名、思考强度与设备；内置 **全 Claude / 全 Codex / 全 Gemini / 混搭 / 自定义** 一键预设，同一 CLI 在多台设备上可按设备独立分配。
- **真正可控的写代码、R1–R3 互审与席位级网络策略**：只读规划与沙箱改盘严格分离；写入任务受项目写锁与独立 Git Worktree 保护，合入前经过多模型 **R1–R3 互审门禁**，异常取消时干净回收整棵子进程树。联网支持按席位 4 档控制（`off` / `api` 默认 / `allowlist` T2 / `open` T3）与链式审计，无法强制隔离或控网的载体如实提示「不受控」。
- **开放自定义 DAG 编排画布**：不写死固定套壳流程，随时复制官方协作流程或拖拽新建并行扇出/扇入流水线，自由绑定角色、自定义 CLI、目标设备与人工拍板轮次。
- **把身边所有闲置电脑变成算力节点（Win / macOS / Linux）**：主控台通过 SSH、局域网 **TLS 1.3 + 6 位一次性配对码 + Ed25519 指纹校验**，或独立的轻量无头节点守护程序 `asnode`，即可动态探查并接入多台设备上的算力。

---

## 实机界面预览

<table>
  <tr>
    <td width="50%">
      <strong>对话工作台与多模型互审闭环</strong><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/orch-done-dark-1440.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/orch-done-light-1440.png" />
        <img src="assets/screenshots/orch-done-dark-1440.png" alt="Kordox 对话工作台" />
      </picture>
    </td>
    <td width="50%">
      <strong>开放式 DAG 编排拓扑画布</strong><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/canvas-live-dark-1440.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/canvas-live-light-1440.png" />
        <img src="assets/screenshots/canvas-live-light-1440.png" alt="Kordox 编排拓扑画布" />
      </picture>
    </td>
  </tr>
  <tr>
    <td colspan="2">
      <strong>并发工作看板与 CLI 实时矩阵</strong><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/board-timeline-dark-1440.png" />
        <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/board-timeline-light-1440.png" />
        <img src="assets/screenshots/board-timeline-dark-1440.png" alt="Kordox 并发工作看板" />
      </picture>
    </td>
  </tr>
</table>

---

## 快速上手

### 方式一：下载桌面端安装包（3 分钟即装即用）

1. 前往 [**公开预览 `v0.2.1-public`**](https://github.com/daoxuan233/Kordox/releases/tag/v0.2.1-public) 下载对应系统的安装包：
   - **Windows**：`.msi` 或 `-setup.exe`
   - **macOS**：`.dmg`
   - **Linux**：`.AppImage` 或 `.deb`
2. 打开 **Kordox**，跟随 **4 步初始化向导** 自主勾选授权项（被动体检仅检测 `--version`，不消耗任何模型额度），选择本机安全策略预设，并挑选协作方案（**全 Claude / 全 Codex / 全 Gemini / 混搭 / 自定义**）。
3. 登记一个本地 Git 项目，选择推荐流程或打开编排画布新建流程，即可发起第一次多 Agent 协同。

**Windows MSI：** 如曾安装版本号高于 `0.2.0.0` 的内部预览版 MSI，须先卸载。Windows Installer 会将较低版本视为降级。

### 方式二：动态连接其他算力设备

- **局域网 6 位配对码**：在算力机器的 **设备状态 → 共享本机算力** 打开开关（无界面服务器可运行 `asnode --help` 启动监听），然后在主控端点击 **添加算力设备 → 局域网配对码**，填入服务地址、6 位一次性配对码与核验后的 Ed25519 指纹即可绑定。
- **SSH 主机直连 / 轻节点代理**：确认本机 OpenSSH 可连通目标机器后，在 **添加算力设备 → SSH 主机** 填入目标并选择「轻节点服务模式」（推荐，`asnode --stdio`）或无侵入直连模式。

### 方式三：从源码编译运行（开发者）

环境要求：**Git**、**Node.js >= 24.18.0**、**Rust 1.94.1** 与 [Tauri v2 平台依赖](https://v2.tauri.app/start/prerequisites/)（Windows 需 MSVC C++ 与 WebView2）。

```sh
git clone https://github.com/daoxuan233/Kordox.git
cd Kordox
npm ci
cargo build --locked -p asnode
npm run tauri -- dev
```

构建当前平台桌面安装包：

```sh
npm run tauri -- build
```

---

## Open-Core 开源与商业边界说明

| 模块 | 许可协议 | 开源仓包含 | 职责说明 |
| :--- | :--- | :--- | :--- |
| 桌面端 UI（`React 19 + Vite`）与 Tauri 宿主 | Apache-2.0 | 是 | 三态工作台、DAG 编辑器、授权/自定义 CLI 与设备向导 |
| 核心引擎 `arr-kernel` / `arr-drivers` / `arr-cnp` | Apache-2.0 | 是 | DAG 调度、`PolicyEngine`、`DriverSpec v1`、`Redactor` 脱敏、`Transport` 抽象 |
| `asnode` 跨平台轻节点守护程序 | Apache-2.0 | 是 | `--stdio` 与局域网 TLS 1.3 节点执行器与 Git Bundle 差量回传 |
| 内置 `local` / `ssh` / `lan` 传输通道 | Apache-2.0 | 是 | 零外部依赖开箱即用，未装商业扩展时系统全部核心能力照常运行 |
| 可选商业广域网加速 Sidecar 插件 | 商业闭源许可 | 仅经签名插件按需挂载 | 通过 `SidecarManager`（Ed25519 + SHA256 校验）动态加载，缺失时平滑降级 |

---

## 文档与治理规范

- [English README](README.md)
- [CNP v0.1 节点与插件互联协议规范](guides/CNP-v0.1.md)
- [第三方 CLI 接入与自定义工作流指南](guides/THIRD_PARTY_CLI.md)
- [Apache License 2.0](LICENSE) · [NOTICE](NOTICE) · [商标规范](TRADEMARK.md) · [CLA 贡献者协议](CLA.md) · [贡献指南](CONTRIBUTING.md)
