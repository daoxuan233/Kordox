/**
 * 开发态 mock fixture（仅 VITE_IPC_MOCK=1 的开发构建可达；生产产物由 fe-assert-no-mock.mjs 断言不含本文件的特征串）。
 *
 * 特征串（与 scripts/fe-assert-no-mock.mjs 的 MARKERS 一一对应，修改时两侧同步）：
 *   MOCK_SENTINEL = '__ARR_IPC_MOCK__'、FIXTURE_ROOT 含 'arr-mock-fixture'、'mock://'、MOCK_TASK_PREFIX = 'mock-task-'
 *
 * 数据形状与 types.ts 的契约镜像一致；内容只服务于 UI 开发与截图，**不代表任何真实 CLI 输出**。
 */

import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { DEFAULT_ROUTE_MODE, defaultReviewConfig, defaultRoutePins, isTerminalOrchestrationState } from '../types';
import type {
  AliasEffortView,
  AliasSnapshot,
  AliasView,
  ArtifactKind,
  CliStatus,
  Effort,
  IsoRefView,
  MockStage,
  NodeStatus,
  OrchestrationRunView,
  ParserCapabilities,
  Project,
  Role,
  RunnerKind,
  SessionSummary,
  SpanState,
  SpanToolEvent,
  TranscriptLine,
  VerifiedLevel,
  WireSettings,
  WireSpanView,
  WireTurnView,
} from '../types';
import type { MockUrlParams } from './params';

export const MOCK_SENTINEL = '__ARR_IPC_MOCK__';
export const FIXTURE_ROOT = 'D:\\arr-mock-fixture';
export const MOCK_DATA_URL = `mock://${MOCK_SENTINEL}`;
export const MOCK_TASK_PREFIX = 'mock-task-';
export const MOCK_SCRIPT_PATH = `${FIXTURE_ROOT}\\sync-console\\skills\\mac-bridge\\scripts\\bridge.mjs`;
/** FE-07：mac-bridge 传输的 node 解析路径（runners.mac-bridge.command = node；aliases_preview 与 cli_status 共用）。 */
export const MOCK_NODE_PATH = `${FIXTURE_ROOT}\\bin\\node.exe`;
export const MOCK_ALIASES_REVISION = '2026-11-25.m1-unified.1+mock';

/** 固定基准时间，保证截图稳定：2026-11-25 11:00（UTC+8）。 */
export const T0 = Date.UTC(2026, 10, 25, 3, 0, 0);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

const encoder = new TextEncoder();

export function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

export function sha256Hex(text: string): string {
  return bytesToHex(sha256(encoder.encode(text)));
}

/** FE-06：按原始字节计算（非 UTF-8 文本、PNG 等以 bytes 提供的样本）。 */
export function sha256HexBytes(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

/* ───────────────────────── FE-06 预览样本（PNG 编码 / 超长日志） ───────────────────────── */

/** CRC-32（IEEE 802.3 反射多项式，十进制写法避免任何类似颜色值的字面量）。 */
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 3988292384 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = -1;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function u32be(value: number): number[] {
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
}

function concatBytes(parts: ReadonlyArray<Uint8Array | readonly number[]>): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const body = concatBytes([encoder.encode(type), data]);
  return concatBytes([u32be(data.length), body, u32be(crc32(body))]);
}

/** zlib「stored」块（不压缩）：mock 只需要合法、确定性的 PNG，不追求体积。 */
function zlibStored(raw: Uint8Array): Uint8Array {
  const parts: Array<Uint8Array | number[]> = [[120, 1]];
  for (let offset = 0; ; offset += 65535) {
    const block = raw.subarray(offset, Math.min(raw.length, offset + 65535));
    const final = offset + 65535 >= raw.length ? 1 : 0;
    const len = block.length;
    parts.push([final, len & 255, (len >>> 8) & 255, ~len & 255, (~len >>> 8) & 255], block);
    if (final === 1) break;
  }
  parts.push(u32be(adler32(raw)));
  return concatBytes(parts);
}

/** 最小 PNG 编码器（RGBA 8 bit、无隔行、filter 0）。 */
export function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y += 1) raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  const ihdr = concatBytes([u32be(width), u32be(height), [8, 6, 0, 0, 0]]);
  return concatBytes([
    [137, 80, 78, 71, 13, 10, 26, 10],
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlibStored(raw)),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

let brandPngCache: Uint8Array | null = null;

/**
 * 64×64 位图版品牌图标（与 app-icon.svg 同一几何：16 单位 × 4；圆角 14px 以外透明）。
 * 颜色以 RGBA 字节给出（炭黑 / 信号橙 / 棉纸色），仅供 mock 的位图预览分支与 naturalWidth × naturalHeight 读数。
 */
export function brandIconPng(): Uint8Array {
  if (brandPngCache !== null) return brandPngCache;
  const size = 64;
  const radius = 14;
  const ink: readonly number[] = [24, 23, 22, 255];
  const signal: readonly number[] = [255, 69, 0, 255];
  const linen: readonly number[] = [250, 240, 230, 255];
  const rgba = new Uint8Array(size * size * 4);
  const put = (x: number, y: number, color: readonly number[]): void => rgba.set(color, (y * size + x) * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const cx = Math.min(Math.max(x + 0.5, radius), size - radius);
      const cy = Math.min(Math.max(y + 0.5, radius), size - radius);
      if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= radius * radius) put(x, y, ink);
    }
  }
  const rect = (x0: number, y0: number, w: number, h: number, color: readonly number[]): void => {
    for (let y = y0; y < y0 + h; y += 1) for (let x = x0; x < x0 + w; x += 1) put(x, y, color);
  };
  rect(12, 12, 8, 40, signal);
  rect(24, 12, 28, 8, linen);
  rect(24, 28, 16, 8, linen);
  rect(44, 28, 8, 8, signal);
  rect(24, 44, 20, 8, linen);
  brandPngCache = encodePng(size, size, rgba);
  return brandPngCache;
}

let buildLogCache: string | null = null;

/** 超过 2 MiB 文本预览上限的构建日志（纯 ASCII，约 2.3 MiB；两个 mock 项目共用同一字符串实例）。 */
export function fullBuildLog(): string {
  if (buildLogCache !== null) return buildLogCache;
  const lines: string[] = [];
  let bytes = 0;
  for (let i = 1; bytes < 2_400_000; i += 1) {
    const clock = [Math.floor(i / 3600) % 24, Math.floor(i / 60) % 60, i % 60]
      .map((part) => String(part).padStart(2, '0'))
      .join(':');
    const line = `[${clock}] step ${String(i).padStart(5, '0')} compiled crates/arrangement-core/src/module_${String(i % 97).padStart(2, '0')}.rs (mock)`;
    lines.push(line);
    bytes += line.length + 1;
  }
  buildLogCache = `${lines.join('\n')}\n`;
  return buildLogCache;
}

/* ───────────────────────── 别名快照（定稿 §7.2 的 mock 投影） ───────────────────────── */

function effort(
  e: Effort,
  cliModel: string | null,
  verified: VerifiedLevel,
  verifiedVia: string | null = null,
): AliasEffortView {
  return {
    effort: e,
    cliModel,
    verified,
    verifiedAt: verified === 'live' ? '2026-11-25T03:00:00Z' : null,
    verifiedVia,
  };
}

/** agy：effort 通过模型 ID 后缀投递，每档逐个列出（缺档天然不可选）。 */
function agyEfforts(model: string, efforts: Effort[], live: Effort[] = []): AliasEffortView[] {
  return efforts.map((e) =>
    live.includes(e) ? effort(e, `${model}-${e}`, 'live', 'local') : effort(e, `${model}-${e}`, 'listed'),
  );
}

function alias(
  id: string,
  display: string,
  provider: string,
  executable: string,
  enabled: boolean,
  cliModel: string | null,
  efforts: AliasEffortView[],
  notes: string | null = null,
): AliasView {
  return { id, display, provider, executable, enabled, cliModel, efforts, notes };
}

export function buildAliasSnapshot(stage: MockStage): AliasSnapshot {
  const bridge = 'mac-bridge@mac-1';
  return {
    schemaVersion: '2.0',
    revision: MOCK_ALIASES_REVISION,
    sourcePath: `${FIXTURE_ROOT}\\config\\model-aliases.json`,
    sourceSha256: sha256Hex(`${MOCK_SENTINEL}:${MOCK_ALIASES_REVISION}`),
    loadedAt: T0 - 5 * MIN,
    bridgeFallbackAuto: true,
    issues:
      stage === 'u01-locked'
        ? [
            {
              rule: 'V-19',
              level: 'error',
              path: 'roles.claude.nodes',
              message:
                '（mock）把 local-win 加回 roles.claude.nodes 违反 U-01：配置被整体拒绝，已保留上一版快照。',
            },
          ]
        : [],
    policies: {
      allowLocalAnthropic: false,
      envStripPatterns: ['*_API_KEY'],
      envStripNames: ['ANTHROPIC_AUTH_TOKEN'],
    },
    limits: { maxPromptBytes: 131072, defaultTimeoutSec: 1800, historyMaxTurns: 6, historyMaxBytes: 24576 },
    roles: [
      {
        id: 'controller',
        display: '中控 Dispatcher',
        providers: ['google', 'custom'],
        aliases: ['hydrogen', 'flash', 'deepseek-flash'],
        efforts: ['low', 'medium'],
        nodes: ['local-win'],
        default: { alias: 'hydrogen', effort: 'low', node: 'local-win' },
        available: true,
        unavailableReason: null,
      },
      {
        id: 'claude',
        display: 'Claude 主控',
        providers: ['anthropic'],
        aliases: ['opus', 'fable', 'opus-via-agy'],
        efforts: ['high', 'xhigh', 'max'],
        nodes: ['mac-1', 'mac-2'],
        default: { alias: 'opus', effort: 'xhigh', node: 'mac-1' },
        available: true,
        unavailableReason: null,
      },
      {
        id: 'gemini',
        display: 'Gemini 协同审查',
        providers: ['google'],
        aliases: ['neon', 'carbon', 'argon'],
        efforts: ['high', 'xhigh'],
        nodes: ['local-win'],
        default: { alias: 'neon', effort: 'high', node: 'local-win' },
        available: true,
        unavailableReason: null,
      },
      {
        id: 'codex',
        display: 'Codex 后端 & /imagegen',
        providers: ['openai'],
        aliases: ['sol', 'astra'],
        efforts: ['high', 'xhigh', 'max'],
        nodes: ['local-win'],
        default: { alias: 'sol', effort: 'high', node: 'local-win' },
        available: true,
        unavailableReason: null,
      },
    ],
    aliases: [
      alias('hydrogen', 'Gemini 4 Hydrogen', 'google', 'agy', true, null,
        agyEfforts('gemini-4-hydrogen', ['low', 'medium', 'high', 'xhigh'], ['low'])),
      alias('neon', 'Gemini 4 Neon', 'google', 'agy', true, null,
        agyEfforts('gemini-4-neon', ['low', 'medium', 'high', 'xhigh'], ['high'])),
      alias('carbon', 'Gemini 4 Carbon', 'google', 'agy', true, null,
        agyEfforts('gemini-4-carbon', ['low', 'medium', 'high'])),
      alias('argon', 'Gemini 4 Argon', 'google', 'agy', true, null,
        agyEfforts('gemini-4-argon', ['low', 'medium', 'high'])),
      alias('flash', 'Gemini 3.8 Flash', 'google', 'agy', true, null,
        agyEfforts('gemini-3.8-flash', ['low', 'medium', 'high']), 'D-13：中控可选轻量别名'),
      alias('opus', 'Claude Opus 5.5', 'anthropic', 'claude', true, 'claude-opus-5-5', [
        effort('high', null, 'live', bridge),
        { ...effort('xhigh', null, 'live', 'mac-bridge@mac-2'), verifiedAt: '2026-11-30' },
        effort('max', null, 'listed', bridge),
      ], 'U-01：只经 mac-bridge 在 mac-1 / mac-2 运行'),
      alias('fable', 'Claude Fable 5.2', 'anthropic', 'claude', true, 'claude-fable-5-2', [
        { ...effort('high', null, 'live', bridge), verifiedAt: '2026-11-30' },
        effort('xhigh', null, 'pending'),
        effort('max', null, 'pending'),
      ]),
      alias('opus-via-agy', 'Claude Opus 5.5（经 agy · 同厂商备用通道）', 'anthropic', 'agy', false, null,
        agyEfforts('claude-opus-5-5', ['low', 'medium', 'high']),
        'D-06 默认关闭，并受 U-01 锁定（C-3）'),
      alias('sol', 'GPT-6.2 Sol', 'openai', 'codex', true, 'gpt-6.2-sol', [
        effort('high', null, 'live', 'local'),
        effort('xhigh', null, 'pending'),
        effort('max', null, 'pending'),
      ]),
      alias('astra', 'GPT-6.2 Astra', 'openai', 'codex', true, 'gpt-6.2-astra', [
        effort('high', null, 'pending'),
        effort('xhigh', null, 'pending'),
        effort('max', null, 'pending'),
      ]),
      alias('deepseek-flash', 'DeepSeek-Flash（预留槽位）', 'custom', 'custom-deepseek', false, null, [
        effort('low', null, 'pending'),
      ], 'ADR-08 预留槽位，V1.0 不启用'),
    ],
    executables: [
      { id: 'agy', display: 'Antigravity CLI', enabled: true, localEnabled: true, localDisabledReason: null,
        bridgeAgent: null, supportsProviders: ['google', 'anthropic'] },
      { id: 'codex', display: 'OpenAI Codex CLI', enabled: true, localEnabled: true, localDisabledReason: null,
        bridgeAgent: null, supportsProviders: ['openai'], profiles: { 'sandbox-write': { verified: 'live' } } },
      { id: 'claude', display: 'Claude Code CLI', enabled: true, localEnabled: false, localDisabledReason: 'U-01',
        bridgeAgent: 'claude', supportsProviders: ['anthropic'] },
      { id: 'custom-deepseek', display: 'DeepSeek-Flash 自定义 CLI', enabled: false, localEnabled: false,
        localDisabledReason: null, bridgeAgent: null, supportsProviders: ['custom'] },
    ],
    runners: [
      { id: 'local', display: 'LocalCliRunner（本机直调）', enabled: true },
      { id: 'mac-bridge', display: 'MacBridgeCliRunner（sync-console mac-bridge CLI）', enabled: true },
    ],
    nodes: [
      { id: 'local-win', display: 'Local Win', runner: 'local', enabled: true,
        providers: ['google', 'openai', 'custom'], agents: [], bridgeNode: null },
      { id: 'mac-1', display: 'mac-1', runner: 'mac-bridge', enabled: true,
        providers: ['anthropic'], agents: ['claude'], bridgeNode: 'mac-1' },
      { id: 'mac-2', display: 'mac-2', runner: 'mac-bridge', enabled: true,
        providers: ['anthropic'], agents: ['claude'], bridgeNode: 'mac-2' },
    ],
  };
}

/* ───────────────────────── CLI / 节点状态 ───────────────────────── */

export function buildCliStatus(stage: MockStage): CliStatus[] {
  const probedAt = T0 - 2 * MIN;
  const agyBroken = stage === 'failed';
  return [
    {
      executable: 'agy',
      display: 'Antigravity CLI',
      resolvedPath: `${FIXTURE_ROOT}\\bin\\agy.exe`,
      programKind: 'exe',
      version: 'agy (mock)',
      state: agyBroken ? 'error' : 'ready',
      proxyEnv: agyBroken ? 'missing' : 'present',
      apiKeyEnvMasked: ['GEMINI_API_KEY'],
      runningSpans: stage === 'running' ? 1 : 0,
      lastProbeAt: probedAt,
      detail: agyBroken ? 'FAILED_PRECONDITION (400)：子进程未拿到 HTTPS_PROXY（mock）' : null,
      localEnabled: true,
      disabledReason: null,
    },
    {
      executable: 'codex',
      display: 'OpenAI Codex CLI',
      resolvedPath: `${FIXTURE_ROOT}\\npm\\codex.cmd`,
      programKind: 'cmd',
      version: 'codex-cli 0.171.0 (mock)',
      state: 'ready',
      proxyEnv: 'n/a',
      apiKeyEnvMasked: ['OPENAI_API_KEY'],
      runningSpans: 0,
      lastProbeAt: probedAt,
      detail: null,
      localEnabled: true,
      disabledReason: null,
    },
    {
      executable: 'claude',
      display: 'Claude Code CLI',
      resolvedPath: null,
      programKind: null,
      version: null,
      state: 'unknown',
      proxyEnv: 'n/a',
      apiKeyEnvMasked: [],
      runningSpans: 0,
      lastProbeAt: null,
      detail: 'U-01：本机禁用，不探测、不调用（包括 --version）；Claude 只经 mac-bridge 在 mac-1 / mac-2 远端运行。',
      localEnabled: false,
      disabledReason: 'U-01',
    },
    {
      // FE-07：mac-bridge 行描述传输通道本身——resolvedPath / programKind / version 是 node 的解析结果
      // （runners.mac-bridge.command = node），detail 为 doctor 摘要并以「scriptPath <路径>」标注 bridge.mjs 位置
      executable: 'mac-bridge',
      display: 'sync-console mac-bridge',
      resolvedPath: MOCK_NODE_PATH,
      programKind: 'exe',
      version: 'node v24.18.0 (mock)',
      state: 'ready',
      proxyEnv: 'n/a',
      apiKeyEnvMasked: [],
      runningSpans: stage === 'remote-running' ? 1 : 0,
      lastProbeAt: probedAt,
      detail: `doctor --json：ok · mac-1 / mac-2 在线 · scriptPath ${MOCK_SCRIPT_PATH}（mock）`,
      localEnabled: true,
      disabledReason: null,
    },
  ];
}

export function buildNodeStatus(stage: MockStage): NodeStatus[] {
  const probedAt = T0 - 2 * MIN;
  return [
    {
      id: 'local-win',
      display: 'Local Win',
      runner: 'local',
      enabled: true,
      online: true,
      agents: ['agy', 'codex'],
      providers: ['google', 'openai', 'custom'],
      runningSpans: stage === 'running' ? 1 : 0,
      lastProbeAt: probedAt,
      detail: null,
    },
    {
      id: 'mac-1',
      display: 'mac-1',
      runner: 'mac-bridge',
      enabled: true,
      online: true,
      agents: ['claude'],
      providers: ['anthropic'],
      runningSpans: stage === 'remote-running' ? 1 : 0,
      lastProbeAt: probedAt,
      maxConcurrent: 2,
      detail: 'nodes list --json：mac-1 在线（mock）',
    },
    {
      id: 'mac-2',
      display: 'mac-2',
      runner: 'mac-bridge',
      enabled: true,
      online: true,
      agents: ['claude'],
      providers: ['anthropic'],
      runningSpans: 0,
      lastProbeAt: probedAt,
      maxConcurrent: 2,
      detail: 'nodes list --json：mac-2 在线（mock）',
    },
  ];
}

/* ───────────────────────── 项目 / 会话 / 轮次 / span ───────────────────────── */

export interface MockFile {
  relPath: string;
  mime: string;
  kind: ArtifactKind;
  text: string;
  modifiedAt: number;
  /** FE-06：原始字节（优先于 text；非 UTF-8 文本、PNG 等无法用 JS 字符串无损表达的样本）。 */
  bytes?: Uint8Array;
  /**
   * FE-06：虚拟大小——超大样本不在内存中生成内容（如 > 8 MiB 的图片）：project_files 报告该大小，
   * artifact_read 只返回元信息 + 确定性的「虚拟全文件哈希」（content = null）。仅 mock 使用。
   */
  virtualBytes?: number;
}

export interface MockState {
  settings: WireSettings;
  projects: Project[];
  sessions: SessionSummary[];
  archivedSessions: Set<string>;
  turns: Map<string, WireTurnView[]>;
  files: Map<string, MockFile[]>;
  transcripts: Map<string, TranscriptLine[]>;
  toolEvents: Map<string, SpanToolEvent[]>;
  orchestrationRuns: Map<string, OrchestrationRunView>;
  isoRefs: IsoRefView[];
  legacySyncPaused: Set<string>;
  cli: CliStatus[];
  nodes: NodeStatus[];
  aliases: AliasSnapshot;
  /** u01-locked：模拟「伪造快照绕过加载器」的回归场景，验证解析器不变量 L5 兜底。 */
  forgedLocalAnthropic: boolean;
  readyMarks: number[];
  activeSessionId: string | null;
}

export const PARSER_CAPS: Record<string, ParserCapabilities> = {
  agy: { file: false, mcp: false, skill: false, usage: false, duration: false },
  codex: { file: true, mcp: true, skill: false, usage: true, duration: false },
  claude: { file: false, mcp: false, skill: false, usage: false, duration: false },
};

const NO_CAPS: ParserCapabilities = { file: false, mcp: false, skill: false, usage: false, duration: false };

export function parserCapsFor(executable: string): ParserCapabilities {
  return { ...(PARSER_CAPS[executable] ?? NO_CAPS) };
}

interface SpanSeed {
  id: string;
  sessionId: string;
  turnId: string;
  role: Role;
  provider: string;
  executable: string;
  modelAlias: string;
  cliModel: string;
  effort: Effort;
  execNode: string;
  runner: RunnerKind;
  state: SpanState;
  queuedAt: number;
  durationMs?: number;
  startDelayMs?: number;
  finalText?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  exitCode?: number | null;
  remoteTaskId?: string | null;
  remoteState?: string | null;
  /** FE-04：额外的原始流行（长日志翻页样本），插在工具调用之后、最终回复之前。 */
  extraLines?: ReadonlyArray<{ stream: 'stdout' | 'stderr'; text: string }>;
  /** FE-04：未拉起任何进程（如 L6 spawn 前断言拒绝）：原始流只有 meta 行。 */
  noProcess?: boolean;
}

/**
 * FE-04 长日志翻页样本：codex 只读工具的逐行输出（共 count 行，每 400 行夹 1 行 stderr 警告），
 * 用于验证 TranscriptViewer 的 transcript_page 分页（每页 limit = 500）与虚拟列表（DOM 行节点 < 200）。
 */
export function longCodexLog(count: number): Array<{ stream: 'stdout' | 'stderr'; text: string }> {
  const out: Array<{ stream: 'stdout' | 'stderr'; text: string }> = [];
  for (let i = 1; i <= count; i += 1) {
    if (i % 400 === 0) {
      out.push({ stream: 'stderr', text: `warning: skipped binary file assets/fixture-${i}.bin (mock)` });
      continue;
    }
    out.push({
      stream: 'stdout',
      text: JSON.stringify({
        type: 'item.updated',
        item: { id: 'item_0', type: 'command_execution', aggregated_output: `src/module_${String(i).padStart(4, '0')}.rs (mock)` },
      }),
    });
  }
  return out;
}

function stdoutLines(executable: string, finalText: string | null, errorText: string | null): string[] {
  const lines: string[] = [];
  if (executable === 'codex') {
    lines.push('{"type":"thread.started","thread_id":"mock-thread"}');
    lines.push('{"type":"item.completed","item":{"type":"command_execution","command":"rg --files"}}');
    if (finalText) lines.push(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: finalText } }));
    lines.push('{"type":"turn.completed","usage":{"input_tokens":1820,"output_tokens":214}}');
  } else if (executable === 'claude') {
    lines.push(JSON.stringify({ event: 'task.created', taskId: `${MOCK_TASK_PREFIX}7f3a` }));
    if (finalText) lines.push(JSON.stringify({ event: 'task.report', status: 'succeeded', message: finalText }));
  } else {
    lines.push('{"type":"init","model":"mock"}');
    if (finalText) lines.push(JSON.stringify({ type: 'message', role: 'assistant', text: finalText }));
    if (errorText) lines.push(JSON.stringify({ type: 'error', message: errorText }));
  }
  return lines;
}

/** 生成 span 与其原始流（meta 行 + stdout/stderr），并按 stdout 字节流计算 transcriptSha256。 */
export function seedSpan(seed: SpanSeed): { span: WireSpanView; lines: TranscriptLine[] } {
  const started = seed.state === 'queued' ? null : seed.queuedAt + (seed.startDelayMs ?? 400);
  const terminal = seed.state === 'done' || seed.state === 'failed' || seed.state === 'interrupted';
  const ended = terminal && started !== null ? started + (seed.durationMs ?? 6_000) : null;
  const finalText = seed.finalText ?? null;
  const errorMessage = seed.errorMessage ?? null;

  const lines: TranscriptLine[] = [];
  let seq = 0;
  const push = (stream: TranscriptLine['stream'], text: string, at: number) => {
    lines.push({ seq, stream, text, lossy: false, receivedAt: at });
    seq += 1;
  };
  push(
    'meta',
    JSON.stringify({
      mock: MOCK_SENTINEL,
      executable: seed.runner === 'mac-bridge' ? 'node' : seed.executable,
      cliModel: seed.cliModel,
      effort: seed.effort,
      envKeysRemoved: ['*_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
      aliasesRevision: MOCK_ALIASES_REVISION,
    }),
    seed.queuedAt,
  );
  if (started !== null && seed.noProcess !== true) {
    const textForStream = seed.state === 'done' ? finalText : null;
    const base = stdoutLines(seed.executable, textForStream, seed.state === 'failed' ? errorMessage : null);
    const extras = seed.extraLines ?? [];
    // 无额外行时顺序与 FE-00 完全一致；有额外行时插在前两行（会话开始 + 工具调用）之后
    const head = extras.length > 0 ? base.slice(0, 2) : base;
    for (const text of head) push('stdout', text, started + seq * 120);
    for (const extra of extras) push(extra.stream, extra.text, started + seq * 120);
    if (extras.length > 0) {
      for (const text of base.slice(2)) push('stdout', text, started + seq * 120);
    }
    if (seed.errorCode === 'AGY_PROXY_PRECONDITION') {
      push('stderr', 'Error: FAILED_PRECONDITION (400): network request failed (mock)', started + seq * 120);
    }
  }

  const stdoutText = lines
    .filter((l) => l.stream === 'stdout')
    .map((l) => `${l.text}\n`)
    .join('');

  const span: WireSpanView = {
    id: seed.id,
    sessionId: seed.sessionId,
    turnId: seed.turnId,
    parentSpanId: null,
    role: seed.role,
    provider: seed.provider,
    executable: seed.executable,
    modelAlias: seed.modelAlias,
    cliModel: seed.cliModel,
    effort: seed.effort,
    execNode: seed.execNode,
    runner: seed.runner,
    state: seed.state,
    queuedAt: seed.queuedAt,
    startedAt: started,
    endedAt: ended,
    exitCode: seed.exitCode ?? (seed.state === 'done' ? 0 : null),
    errorCode: seed.errorCode ?? null,
    errorMessage,
    finalText: seed.state === 'done' ? finalText : null,
    transcriptLines: lines.length,
    transcriptSha256: terminal ? sha256Hex(stdoutText) : null,
    parserCaps: parserCapsFor(seed.executable),
    remoteTaskId: seed.remoteTaskId ?? null,
    remoteState: seed.remoteState ?? null,
    rev: terminal ? 3 : 1,
    dispatchedAt: null,
    usage: null,
    step: null,
  };
  return { span, lines };
}

function project(id: string, name: string, sortOrder: number, bridgeProjectId: string | null): Project {
  return {
    id,
    name,
    rootPath: `${FIXTURE_ROOT}\\${name}`,
    uiCollapsed: false,
    sortOrder,
    createdAt: T0 - 3 * DAY + sortOrder * MIN,
    bridgeProjectId,
  };
}

function session(id: string, projectId: string, title: string, updatedAt: number): SessionSummary {
  return {
    id,
    projectId,
    title,
    status: 'idle',
    updatedAt,
    lastReplyPreview: null,
    activeSpanCount: 0,
    lastErrorCode: null,
  };
}

const REPLY_IPC = [
  '**M1 IPC 契约梳理（mock 回复）**',
  '',
  '- 命令 24 个、事件 8 个、错误码 37 个，均以 BE-01 生成的 bindings 为准；',
  '- 原始流只推 tick，展开面板时再按需调用 `transcript_page`；',
  '- `artifact_read` 的 sha256 永远由后端对全文件流式计算。',
  '',
  '> 这是开发态回放数据，不代表真实 CLI 输出。',
].join('\n');

const REPLY_CODEX = [
  '订单导出接口评估（mock 回复）：建议分块流式直出，并发上限 2，幂等键为 `exportId`。',
  '',
  '| 项 | 结论 |',
  '|---|---|',
  '| 接口 | `POST /exports` + `GET /exports/{id}` |',
  '| 单测 | 未记录 |',
].join('\n');

export const REPLY_REMOTE = '远端综合已完成（mock 回复）。远端回复上限 8000 字符；更长内容将在 M2 改走产物文件。';

export function fileSet(projectName: string): MockFile[] {
  const at = T0 - DAY;
  const readme = `# ${projectName}\n\n开发态 mock 项目（${FIXTURE_ROOT}\\${projectName}）。\r\n本文件含 CRLF 行尾，用于验证全文件 SHA-256。\n`;
  // FA-01：样本 SVG 只用 SVG 具名颜色（black / orangered / linen），不含十六进制色值或颜色函数字面量；
  // 观感近似品牌图标（炭黑底 · 信号橙竖条 · 棉纸色横条），仅供 mock 的图片预览分支使用。
  const icon =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="3.5" fill="black"/>' +
    '<rect x="3" y="3" width="2" height="10" fill="orangered"/><rect x="6" y="3" width="7" height="2" fill="linen"/>' +
    '<rect x="6" y="7" width="4" height="2" fill="linen"/><rect x="11" y="7" width="2" height="2" fill="orangered"/>' +
    '<rect x="6" y="11" width="5" height="2" fill="linen"/></svg>';
  return [
    { relPath: 'README.md', mime: 'text/markdown', kind: 'text', text: readme, modifiedAt: at },
    {
      relPath: 'docs/architecture.md',
      mime: 'text/markdown',
      kind: 'text',
      text: '# 架构\n\nReact ─invoke─▶ RunService ─resolve()─▶ Registry ─▶ RunnerSet\n',
      modifiedAt: at + MIN,
    },
    {
      relPath: 'src/main.rs',
      mime: 'text/x-rust',
      kind: 'text',
      text: 'fn main() {\n    println!("arrangement mock");\n}\n',
      modifiedAt: at + 2 * MIN,
    },
    { relPath: 'assets/brand/app-icon.svg', mime: 'image/svg+xml', kind: 'image', text: icon, modifiedAt: at + 3 * MIN },
    {
      relPath: 'assets/fixture.bin',
      mime: 'application/octet-stream',
      kind: 'binary',
      text: 'BIN\u0000\u0001\u0002mock',
      modifiedAt: at + 4 * MIN,
    },
    ...previewSamples(at + 5 * MIN),
  ];
}

/**
 * FE-06 产物预览分支样本（VER-FE：`?drawer=artifact&artifact=<相对路径>` 直接定位）：
 *   - docs/notes-bom.md：UTF-8 BOM 开头 → 后端解码剥离 BOM，前端按「BOM + 内容」复算一致（N-1）；
 *   - docs/legacy-gbk.txt：含 GBK 字节（非 UTF-8）→ utf8Lossy = true，标注「无法复算」；
 *   - config/aliases.min.json：单行约 900 字符 → 文本区横向滚动；
 *   - logs/build-full.log：约 2.3 MiB → 文本截断在 2 MiB，标注「已截断」；
 *   - assets/brand/app-icon-64.png：真实 PNG（64×64）→ <img> 预览 + 像素尺寸 + base64 字节复算；
 *   - assets/brand/unsafe-script.svg：内含 <script> 与 onload 的 SVG → 只经 <img> 只读渲染，脚本不执行；
 *   - assets/renders/hero-8k.png：虚拟 9.5 MiB → 超过 8 MiB，content = null，只显示元信息卡片。
 * 样本 SVG 只用 SVG 具名颜色，不含颜色字面量（FA-01）。
 */
function previewSamples(at: number): MockFile[] {
  const gbk = new Uint8Array([
    ...encoder.encode('legacy export (GBK, not UTF-8)\n'),
    214, 208, 206, 196, 177, 224, 194, 235, 10,
    ...encoder.encode('-- end --\n'),
  ]);
  const aliases = JSON.stringify({
    schemaVersion: '2.0',
    revision: MOCK_ALIASES_REVISION,
    roles: ['controller', 'claude', 'gemini', 'codex'],
    defaults: {
      controller: 'hydrogen·low@local-win',
      claude: 'opus·xhigh@mac-1',
      gemini: 'neon·high@local-win',
      codex: 'sol·high@local-win',
    },
    policies: { allowLocalAnthropic: false, envStripPatterns: ['*_API_KEY'], envStripNames: ['ANTHROPIC_AUTH_TOKEN'] },
    limits: { maxPromptBytes: 131072, defaultTimeoutSec: 1800, historyMaxTurns: 6, historyMaxBytes: 24576 },
    note: '单行压缩 JSON：用于验证产物抽屉文本区的长行横向滚动（不折行、行号栏横向吸附）。mock 数据，不代表真实配置。',
  });
  const unsafeSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" onload="alert(\'svg-onload\')">' +
    '<script>alert(\'svg-script\')</script>' +
    '<rect width="16" height="16" rx="3.5" fill="black"/>' +
    '<text x="8" y="11" font-size="6" font-family="monospace" text-anchor="middle" fill="orangered">JS</text></svg>';
  return [
    {
      relPath: 'docs/notes-bom.md',
      mime: 'text/markdown',
      kind: 'text',
      // U+FEFF（UTF-8 编码即 EF BB BF）用 String.fromCharCode(65279) 生成：源码不留不可见字符，
      // 避免编辑器 / 格式化工具静默剥离 BOM 而使 N-1 样本失效
      text: String.fromCharCode(65279) + '# BOM 样本\n\n本文件以 UTF-8 BOM（EF BB BF）开头：后端解码时剥离 BOM，sha256 仍是含 BOM 的全文件哈希；\n前端按「BOM + 内容」复算一致（N-1）。\n',
      modifiedAt: at,
    },
    { relPath: 'docs/legacy-gbk.txt', mime: 'text/plain', kind: 'text', text: '', bytes: gbk, modifiedAt: at + MIN },
    { relPath: 'config/aliases.min.json', mime: 'application/json', kind: 'text', text: `${aliases}\n`, modifiedAt: at + 2 * MIN },
    { relPath: 'logs/build-full.log', mime: 'text/plain', kind: 'text', text: fullBuildLog(), modifiedAt: at + 3 * MIN },
    { relPath: 'assets/brand/app-icon-64.png', mime: 'image/png', kind: 'image', text: '', bytes: brandIconPng(), modifiedAt: at + 4 * MIN },
    { relPath: 'assets/brand/unsafe-script.svg', mime: 'image/svg+xml', kind: 'image', text: unsafeSvg, modifiedAt: at + 5 * MIN },
    {
      relPath: 'assets/renders/hero-8k.png',
      mime: 'image/png',
      kind: 'image',
      text: '',
      virtualBytes: 9.5 * 1024 * 1024,
      modifiedAt: at + 6 * MIN,
    },
  ];
}

/** 按舞台构建完整的 mock 状态。 */
export function buildState(params: MockUrlParams): MockState {
  const stage = params.stage;
  const state: MockState = {
    settings: {
      theme: params.theme,
      sidebarCollapsed: params.sidebarCollapsed,
      // FE-06：与 ui.ts 的 DRAWER_WIDTH.fallback（400px）一致
      drawerWidth: 400,
      debugDirectTarget: stage === 'remote-running' || stage === 'remote-unknown' || stage === 'u01-locked',
      review: defaultReviewConfig(),
      routeMode: DEFAULT_ROUTE_MODE,
      routePins: defaultRoutePins(),
      writeIsolation: 'write_lock',
    },
    projects: [],
    sessions: [],
    archivedSessions: new Set(),
    turns: new Map(),
    files: new Map(),
    transcripts: new Map(),
    toolEvents: new Map(),
    orchestrationRuns: new Map(),
    isoRefs: [],
    legacySyncPaused: new Set(),
    cli: buildCliStatus(stage),
    nodes: buildNodeStatus(stage),
    aliases: buildAliasSnapshot(stage),
    forgedLocalAnthropic: stage === 'u01-locked',
    readyMarks: [],
    activeSessionId: null,
  };
  if (stage === 'empty' || stage === 'empty-illustrations') return state;

  const p1 = project('p-arr-mock-fixture-1', 'arrangement-studio', 0, 'arr-m1');
  const p2 = project('p-arr-mock-fixture-2', 'order-service', 1, null);
  state.projects.push(p1, p2);
  state.files.set(p1.id, fileSet(p1.name));
  state.files.set(p2.id, fileSet(p2.name));

  const addTurn = (
    sessionId: string,
    turnId: string,
    prompt: string,
    refs: string[],
    createdAt: number,
    spanSeed: Omit<SpanSeed, 'sessionId' | 'turnId' | 'queuedAt'>,
  ) => {
    const { span, lines } = seedSpan({ ...spanSeed, sessionId, turnId, queuedAt: createdAt });
    state.transcripts.set(span.id, lines);
    const turns = state.turns.get(sessionId) ?? [];
    turns.push({
      id: turnId,
      seq: turns.length + 1,
      userPrompt: prompt,
      refs,
      createdAt,
      replyText: span.state === 'done' ? span.finalText : null,
      spans: [span],
      replySpanId: null,
      orchestration: null,
    });
    state.turns.set(sessionId, turns);
  };

  const controllerSeed = (id: string, st: SpanState, finalText: string | null = null) => ({
    id,
    role: 'controller' as const,
    provider: 'google',
    executable: 'agy',
    modelAlias: 'hydrogen',
    cliModel: 'gemini-4-hydrogen-low',
    effort: 'low' as const,
    execNode: 'local-win',
    runner: 'local' as const,
    state: st,
    finalText,
    durationMs: 8_400,
  });

  // s1：已完成的中控单轮
  const s1 = session('s-mock-1', p1.id, '梳理 M1 IPC 契约', T0 - 40 * MIN);
  state.sessions.push(s1);
  addTurn(s1.id, 't-mock-1', '帮我梳理 M1 的 IPC 契约要点', ['docs/architecture.md'], T0 - 42 * MIN,
    controllerSeed('sp-mock-1', 'done', REPLY_IPC));

  // s2：空会话
  state.sessions.push(session('s-mock-2', p1.id, '新会话', T0 - 30 * MIN));

  // s3：order-service 上的 codex 轮次
  const s3 = session('s-mock-3', p2.id, '订单导出接口评估', T0 - 90 * MIN);
  state.sessions.push(s3);
  addTurn(s3.id, 't-mock-3', '评估订单导出接口方案', ['README.md'], T0 - 95 * MIN, {
    id: 'sp-mock-3',
    role: 'codex',
    provider: 'openai',
    executable: 'codex',
    modelAlias: 'sol',
    cliModel: 'gpt-6.2-sol',
    effort: 'high',
    execNode: 'local-win',
    runner: 'local',
    state: 'done',
    finalText: REPLY_CODEX,
    durationMs: 18_100,
    // FE-04：长日志翻页样本（约 2,400 行，transcript_page 每页 500 行需翻 5 页）
    extraLines: longCodexLog(2400),
  });

  state.activeSessionId = s1.id;

  if (stage === 'running') {
    addTurn(s1.id, 't-mock-1b', '再补充事件订阅的幂等语义', [], T0 - 1 * MIN,
      controllerSeed('sp-mock-1b', 'running'));
  }

  if (stage === 'failed') {
    const s4 = session('s-mock-4', p1.id, 'Gemini 审查草案', T0 - 5 * MIN);
    state.sessions.push(s4);
    addTurn(s4.id, 't-mock-4', '审查 FE-00 任务卡的白名单', [], T0 - 6 * MIN, {
      id: 'sp-mock-4',
      role: 'gemini',
      provider: 'google',
      executable: 'agy',
      modelAlias: 'neon',
      cliModel: 'gemini-4-neon-high',
      effort: 'high',
      execNode: 'local-win',
      runner: 'local',
      state: 'failed',
      exitCode: 1,
      errorCode: 'AGY_PROXY_PRECONDITION',
      errorMessage:
        'agy 返回 FAILED_PRECONDITION (400)：多为子进程未拿到代理环境变量。请配置 HTTPS_PROXY 后点击「一键复检」。',
      durationMs: 1_900,
    });
    state.activeSessionId = s4.id;
  }

  if (stage === 'remote-running' || stage === 'remote-unknown') {
    const running = stage === 'remote-running';
    const s5 = session('s-mock-5', p1.id, 'Claude 远端综合', T0 - 3 * MIN);
    state.sessions.push(s5);
    addTurn(s5.id, 't-mock-5', '综合 Claude 与 Gemini 的两份提案，给出 M1 定稿要点', ['docs/architecture.md'],
      T0 - 4 * MIN, {
        id: 'sp-mock-5',
        role: 'claude',
        provider: 'anthropic',
        executable: 'claude',
        modelAlias: 'opus',
        cliModel: 'claude-opus-5-5',
        effort: 'xhigh',
        execNode: 'mac-1',
        runner: 'mac-bridge',
        state: running ? 'running' : 'failed',
        remoteTaskId: `${MOCK_TASK_PREFIX}7f3a9c`,
        remoteState: running ? 'running' : 'unknown',
        errorCode: running ? null : 'PROCESS_TIMEOUT',
        errorMessage: running
          ? null
          : '本机等待超时（1920s）：远端任务未自动取消，remoteState = unknown。可在确认后手动取消远端任务。',
        durationMs: 1_920_000,
      });
    state.activeSessionId = s5.id;
  }

  if (stage === 'u01-locked') {
    // FE-04：伪造快照绕过加载器的回归场景——L5 失效后由 spawn 前断言 L6 兜底，span 以
    // LOCAL_ANTHROPIC_FORBIDDEN 失败（没有拉起任何进程，原始流只有 meta 行）
    const s6 = session('s-mock-6', p1.id, '本机 Claude 回归（U-01 锁定）', T0 - 2 * MIN);
    state.sessions.push(s6);
    addTurn(s6.id, 't-mock-6', '用本机 claude 直接回答：M1 的取消语义是什么？', [], T0 - 2 * MIN, {
      id: 'sp-mock-6',
      role: 'claude',
      provider: 'anthropic',
      executable: 'claude',
      modelAlias: 'opus',
      cliModel: 'claude-opus-5-5',
      effort: 'xhigh',
      execNode: 'local-win',
      runner: 'local',
      state: 'failed',
      errorCode: 'LOCAL_ANTHROPIC_FORBIDDEN',
      errorMessage: 'U-01：Claude（anthropic）模型禁止在本机运行（L6：spawn 前断言拒绝，未拉起任何进程）',
      durationMs: 12,
      noProcess: true,
    });
    state.activeSessionId = s6.id;
  }

  recomputeAllSessions(state);
  return state;
}

/** 依据会话最后一个 span 重算会话摘要（状态、活跃数、最近回复、最近错误码）。 */
export function recomputeSession(state: MockState, sessionId: string): SessionSummary | null {
  const summary = state.sessions.find((s) => s.id === sessionId);
  if (!summary) return null;
  const turns = state.turns.get(sessionId) ?? [];
  const spans = turns.flatMap((t) => t.spans);
  const active = spans.filter((s) => s.state === 'queued' || s.state === 'running' || s.state === 'waiting_user');
  const last = spans.length > 0 ? spans[spans.length - 1] : undefined;
  const lastTurn = turns.at(-1);
  const ref = lastTurn?.orchestration;
  const run = ref ? state.orchestrationRuns.get(ref.runId) : undefined;
  summary.activeSpanCount = active.length;
  if (run && !isTerminalOrchestrationState(run.state)) {
    summary.status = run.state === 'awaiting_decision' ? 'waiting_user' : 'running';
  } else if (active.length > 0) {
    summary.status = active.some((s) => s.state === 'waiting_user') ? 'waiting_user' : 'running';
  } else if (run) {
    summary.status = run.state === 'completed' ? 'done' : run.state === 'cancelled' ? 'interrupted' : 'failed';
  } else if (!last) {
    summary.status = 'idle';
  } else if (last.state === 'done' || last.state === 'failed' || last.state === 'interrupted') {
    summary.status = last.state;
  } else {
    summary.status = 'idle';
  }
  const lastReply = [...turns].reverse().find((t) => t.replyText !== null);
  summary.lastReplyPreview = lastReply?.replyText ? lastReply.replyText.replace(/\s+/g, ' ').slice(0, 80) : null;
  summary.lastErrorCode = run ? run.errorCode : last?.errorCode ?? null;
  if (lastTurn) {
    summary.updatedAt = Math.max(summary.updatedAt, run?.updatedAt ?? last?.endedAt ?? last?.queuedAt ?? lastTurn.createdAt);
  }
  return summary;
}

function recomputeAllSessions(state: MockState): void {
  for (const s of state.sessions) recomputeSession(state, s.id);
}
