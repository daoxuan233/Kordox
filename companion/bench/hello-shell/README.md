# hello-shell：Preact 与 React 19 双档冷启动基准

本目录是 `docs/V1.2/m2/w1-task-cards.md` §4.5 的首日基准留档：`M2-UD-04 = A`（Preact 档）已拍板，本基准**只作留档与可逆性佐证，不重开议题**。

| 文件 | 作用 |
| --- | --- |
| `run.mjs` | 从共享模板生成两档变体，并在 `target/companion-hello-shell/` 下各自安装依赖 |
| `compare.mjs` | 用相同选项构建两档，统计 gzip -9 体积，写入 `results.json`；`--check` 校验结构与真机样本 |
| `template/**` | 两档共用的模板源码：hash 路由、3 个占位屏、`tokens.css`、一次 `@noble/hashes` SHA-256 调用 |
| `results.json` | 原始数据：`size` 段由执行器本地实测，`cold_start` 段只由真机操作员 `qa-a` 实测回填 |

**人机分工（硬约束）**：体积是执行器本地实测值；真机冷启动毫秒数只能由 `qa-a` 在真机上实测后回填。模型不得估算、外推，也不得用模拟器或桌面浏览器的数据代填任何真机毫秒数。`cold_start.status` 变为 `measured` 之前，`M2-P01` 不得合入。

## 1. 对比方法

1. **同源模板**：两档编译同一份 `template/` 源码。模板只 import 由 `run.mjs` 按档位写入的 `./runtime`（`createStore` / `useStore` / `render` / `useLayoutEffect`），模板源码本身不含任何框架 import，因此两档的差异只来自框架运行时。
   - A 档 `a-preact`：`preact@10` + `@preact/signals` + `@preact/preset-vite`（版本取自 `companion/package.json`）；
   - B 档 `b-react19`：`react@19` + `react-dom@19` + `zustand@5` + `@vitejs/plugin-react`（与根 `package.json` 同主版本）。
2. **依赖隔离**：两档依赖只安装在 `target/companion-hello-shell/{a-preact, b-react19}`，不写入 `companion/package.json` 与锁文件。
3. **相同构建选项**：同一 Vite 主版本，`target: es2022`，默认压缩（esbuild），无 sourcemap，`base: './'`；产物输出到 `target/companion-bench-dist/{a-preact, b-react19}`（`target/` 已被 `.gitignore` 忽略）。
4. **体积口径**：与 `scripts/fe-bundle-budget.mjs` 一致，逐文件 `zlib.gzipSync` level 9 压缩后求和。
   - 入口 JS：Vite manifest 中 `isEntry` 的 chunk 及其静态 import 闭包；
   - JS 总量：产物中全部 `.js`；
   - CSS：产物中全部 `.css`。
5. **冷启动标记**：模板在入口模块首行（`template/src/mark.ts`）打 `performance.now()` 标记 ①，在首次提交（`useLayoutEffect`）后打标记 ②，同时写入 User Timing（`hello-shell:entry`、`hello-shell:first-commit`），并在页面底部 `#bench-marks` 显示「入口 … ms · 首次提交 … ms · 差值 … ms」。标记只显示在屏上，不外发任何数据。

## 2. 体积实测（执行器本地，gzip -9）

| 档位 | 框架 | 入口 JS（gzip） | JS 总量（gzip） | CSS（gzip） | 入口 JS（未压缩） |
| --- | --- | ---: | ---: | ---: | ---: |
| A `a-preact` | Preact 10.29.8 + @preact/signals 2.11.4 | 11,763 B | 11,763 B | 1,023 B | 28,404 B |
| B `b-react19` | React 19.3.1 + react-dom 19.3.1 + Zustand 5.1.0 | 73,121 B | 73,121 B | 1,023 B | 231,646 B |
| B − A | | +61,358 B | +61,358 B | 0 B | +203,242 B |

- B / A 入口 JS（gzip）比值为 **6.22**；两档 CSS 相同（同一份 `tokens.css` 与 `base.css`）。
- 两档共用 `@noble/hashes` 1.8.2 与 Vite 6.4.6；两档产物都只有一个 JS chunk（入口 = 总量）。
- 构建环境（见 `results.json` 的 `build` 段）：基点提交 `7f03455a29b0192f8661845b48d5ba3d97164299`，Node v24.18.0，`win32-x64`，测量时间以 `measured_at` 为准（2026-12-09）。`worktree_dirty = true` 是因为本次在未提交的收尾改动上测量；`template/`、`run.mjs` 与构建选项相对基点没有改动，结果与上一轮实测逐字节一致。

## 3. 运行命令

在仓库根目录执行：

```sh
node companion/bench/hello-shell/run.mjs                  # 生成两档并在 target/ 下安装依赖（--variant a-preact|b-react19 只生成一档）
node companion/bench/hello-shell/compare.mjs              # 构建两档、统计 gzip -9 体积，写入 companion/bench/hello-shell/results.json
node companion/bench/hello-shell/compare.mjs --json       # 同上，并在终端打印完整 JSON
node companion/bench/hello-shell/compare.mjs --skip-build # 不重新构建，只按已有产物重新统计
node companion/bench/hello-shell/compare.mjs --check      # 只校验 results.json 的结构与真机样本（不构建）
node companion/bench/hello-shell/run.mjs --clean          # 用后清理 target/companion-hello-shell/（保留 target/companion-bench-dist/ 供真机部署）
```

退出码：`run.mjs` 0 = 成功、1 = 安装失败、2 = 用法错误或模板缺失；`compare.mjs` 0 = 成功、1 = 构建失败或 `--check` 不通过、2 = 用法错误、变体未生成或产物缺失。

`compare.mjs` 每次运行都会重写 `size` 段；`cold_start` 段已是 `measured` 时原样保留，否则写入 `{"status": "pending_qa_a"}` 占位。脚本从不生成、估算或改动任何真机毫秒数。

## 4. 真机步骤（`qa-a` 专用）

### 4.1 准备与部署

1. 在仓库根目录依次运行 `run.mjs` 与 `compare.mjs`（见第 3 节），得到两档产物：`target/companion-bench-dist/a-preact/` 与 `target/companion-bench-dist/b-react19/`（各含 `index.html` 与 `assets/`）。
2. 复用 `M2-S01` 的测试 / 预演域（报告中代称 `pwa-preview.example.com`），把两档目录**原样**分别部署到两个子路径，例如 `https://pwa-preview.example.com/a-preact/` 与 `https://pwa-preview.example.com/b-react19/`。产物使用相对路径（`base: './'`），可直接放在子路径下；必须走 HTTPS。
3. 部署后在桌面浏览器各打开一次，确认页面底部出现「入口 … ms · 首次提交 … ms · 差值 … ms」。该次结果只用于确认部署可用，**不得计入样本**。
4. 记录被测设备的类别、系统版本与浏览器版本。不要记录设备序列号、账号、内网地址等可识别信息。

测量时建议两档交替进行（A、B、A、B…），每次之间让设备静置约 30 秒，以减少发热与后台任务带来的偏差；保持同一网络，关闭省电模式。

### 4.2 中端 Android · Chrome 稳定版（`android_mid_chrome`）

每档 5 次冷加载，每次记录两个指标：

| 指标键 | 含义 | 读取位置 |
| --- | --- | --- |
| `evaluate_compile_ms` | 入口脚本 `assets/index-*.js` 的 Compile Script（编译）+ Evaluate Script（求值）耗时之和 | Performance 面板 Main 轨道 |
| `fcp_ms` | First Contentful Paint（相对导航开始） | Performance 面板 Timings 轨道中的 FCP 标记 |

1. 手机开启开发者选项与 USB 调试，用数据线连接电脑；电脑端 Chrome 打开 `chrome://inspect/#devices`，确认识别到手机。
2. 手机 Chrome 打开被测档的 URL，在电脑端点击该页面的 **inspect**，打开远程 DevTools。
3. 在 Network 面板勾选 **Disable cache**（DevTools 保持打开期间生效）；在 Performance 面板关闭 CPU 与网络节流（真机原速）。
4. 在 Performance 面板点击「Start profiling and reload page」，页面加载完毕、`#bench-marks` 显示数值后停止录制。
5. 在 Main 轨道找到入口脚本 `assets/index-*.js` 对应的 Compile Script 与 Evaluate Script 事件，把两者时长相加，记为本次的 `evaluate_compile_ms`；在 Timings 轨道读取 FCP 时间，记为本次的 `fcp_ms`。同一轨道上的 `hello-shell:entry` / `hello-shell:first-commit` 标记可用于核对位置。
6. 重复第 4–5 步，直到该档凑满 5 次有效样本；再对另一档做同样的测量。若某次录制被打断或页面报错，整次作废重测，不要挑选或剔除结果。

### 4.3 iOS 17 / 18 · Safari 主屏冷启动（`ios_home_screen_pwa`）

每档 5 次冷启动，每次记录一个指标：

| 指标键 | 含义 | 读取位置 |
| --- | --- | --- |
| `marker_delta_ms` | 标记 ② − 标记 ①（入口模块首行 → 首次提交） | 页面底部 `#bench-marks` 中「差值 … ms」 |

1. 在 iPhone 的 Safari 中打开被测档的 URL，通过「共享 → 添加到主屏幕」为该档单独添加一个主屏图标（两档各一个，名称上区分 A / B）。
2. 冷启动：从多任务界面上滑**强制退出**该图标对应的进程（以及 Safari），然后从主屏图标启动。
3. 等待页面底部出现「入口 … ms · 首次提交 … ms · 差值 … ms」，记录「差值」的数值（保留一位小数，单位 ms），记为本次的 `marker_delta_ms`。
4. 每两次之间都要强制退出；重复直到该档凑满 5 次，再对另一档做同样的测量。无效的一次整次作废重测，不要挑选或剔除结果。

### 4.4 回填 `results.json`

只改 `results.json` 的 `cold_start` 段，`size` 段保持不动；样本按测量先后顺序填写原始值（毫秒，正数），不做取整、平均或剔除。结构示意如下（尖括号处由 `qa-a` 填入实测值；这只是示意，不是合法 JSON）：

```text
"cold_start": {
  "status": "measured",
  "operator": "qa-a",
  "measured_on": "<YYYY-MM-DD>",
  "deployment": "pwa-preview.example.com",
  "devices": {
    "android_mid_chrome": {
      "device_class": "<中端 Android 机型类别>",
      "os": "<Android 版本>",
      "browser": "<Chrome 稳定版版本号>",
      "samples": {
        "a-preact":  { "evaluate_compile_ms": [<5 个样本>], "fcp_ms": [<5 个样本>] },
        "b-react19": { "evaluate_compile_ms": [<5 个样本>], "fcp_ms": [<5 个样本>] }
      }
    },
    "ios_home_screen_pwa": {
      "device_class": "<iPhone 机型类别>",
      "os": "<iOS 17.x 或 18.x>",
      "browser": "<Safari 版本>",
      "samples": {
        "a-preact":  { "marker_delta_ms": [<5 个样本>] },
        "b-react19": { "marker_delta_ms": [<5 个样本>] }
      }
    }
  }
}
```

`compare.mjs --check` 强制要求：`status` 为 `measured`、`operator` 为 `qa-a`、两个设备类别都有非空的 `os` 与 `browser`、每设备类别 × 每档 × 每指标至少 5 个正数样本，且整个文件不再出现 `pending_qa_a`。`device_class`、`measured_on`、`deployment` 为建议补充的说明字段，不参与校验。

### 4.5 校验与交还

1. 在仓库根目录运行 `node companion/bench/hello-shell/compare.mjs --check`，必须 exit 0；若 exit 1，按输出逐条补齐后重跑。
2. 回填后如需重新统计体积，可再次运行 `compare.mjs`：已是 `measured` 的 `cold_start` 段会原样保留。
3. 把回填后的 `results.json` 交还执行器。执行器只再运行一次 `--check`，并据此计算下表的中位数与 P90，不改动任何样本值。

## 5. 冷启动结果（真机，待 `qa-a` 回填）

当前 `results.json` 中 `cold_start.status = "pending_qa_a"`：真机数据尚未实测，下表留空；`compare.mjs --check` 在回填前必然 exit 1。

| 设备类别 | 系统 / 浏览器 | 指标 | A 中位数 | A P90 | B 中位数 | B P90 |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| 中端 Android · Chrome | 待回填 | `evaluate_compile_ms` | 待实测 | 待实测 | 待实测 | 待实测 |
| 中端 Android · Chrome | 待回填 | `fcp_ms` | 待实测 | 待实测 | 待实测 | 待实测 |
| iOS 主屏 · Safari | 待回填 | `marker_delta_ms` | 待实测 | 待实测 | 待实测 | 待实测 |

操作者角色：`qa-a`。构建提交哈希：以回填时 `results.json` 中 `build.base_commit` 为准。
