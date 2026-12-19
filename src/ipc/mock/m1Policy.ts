/**
 * 开发态 mock · V1.1 策略引擎 / 授权账本 / 声明式自定义 CLI / 发送前预检（9 个命令的状态机）。
 *
 * 仅由 ./index.ts 引用（同样只在 DEV + VITE_IPC_MOCK=1 时可达，FA-12）。语义以 src-tauri 的
 * policy_cli.rs / policy/mod.rs / drivers/mod.rs / preflight.rs 为准，这里只做前端开发与截图所需的复刻：
 *
 * - 策略：既有舞台模拟从旧版迁移的规则；显式切换预设后清除该规则。
 *   新增的 `?stage=onboarding` 视为全新数据库 → standard。`?policy=strict|standard|custom` 可覆盖。
 *   策略变化时像 PolicyEngine::apply 一样投影到别名快照 / cli_status / node_status：
 *   放置规则允许本机 Anthropic 时 claude 可在本机探测与调用（本机节点增加 anthropic 厂商、Claude 角色可选本机节点）；
 *   其余内置工具（codex / agy 等）同样按 runner/probe.rs 口径（唯一声明的厂商 · 不带模型 · 本机）逐个投影锁定态。
 * - 放置规则：与 arr-kernel policy/mod.rs 同语义——自上而下首条启用且命中的规则生效，无命中 = 允许；
 *   model 为区分大小写的 `*` / `?` 通配，provider 不区分大小写。旧版本机限制按 policy/legacy.rs 迁移为
 *   `migrated-local-anthropic`（origin = migrated）。
 * - 授权：既有舞台默认已授权 local_cli_scan / env_name_check（不弹初始化向导）；onboarding 舞台默认未决定
 *   （consent_get 返回 null → 前端自动弹出向导）。`?consent=none|granted` 可覆盖。
 * - 自定义 CLI：driver_upsert 按 DriverSpec::validate 的规则校验；登记后作为本机执行器出现在 cli_status 与
 *   别名快照中。driver_probe 模拟 --version、模型自报与登录检测；命令名含 missing / not-found 视为未安装，
 *   含 fail 的实测连通失败，含 logout 的登录检测失败。
 * - 预检：按项目 / 写锁 / 编排模板 / 目标驱动 / 策略 / 设备在线逐项推导真实的 PreflightReport；既有舞台全部就绪。
 *   `?preflight=driver|policy|write-lock|git|project` 或 state.forcePreflight 可强制返回问题清单（测试 / 截图）。
 */

import type {
  AppErrorPayload,
  CliStatus,
  ConsentGrantReq,
  ConsentRecord,
  ConsentScope,
  CustomDriver,
  DriverProbeReq,
  DriverProbeResult,
  DriverSpec,
  DriverUpsertReq,
  ErrorCode,
  ExecutableView,
  MockStage,
  PlacementRule,
  PolicyPresetId,
  PolicyProfile,
  PolicyRules,
  PolicyUpdateReq,
  PreflightCheck,
  PreflightIssue,
  PreflightReport,
  PreflightReq,
  PreflightTarget,
  Role,
} from '../types';
import { FIXTURE_ROOT, T0, type MockState } from './fixtures';

export const MOCK_CONSENT_VERSION = '2026-12.v1';
export const CONSENT_SCOPES: readonly ConsentScope[] = ['local_cli_scan', 'env_name_check', 'mdns_discovery', 'live_probe'];
const PRESETS: readonly PolicyPresetId[] = ['strict', 'standard', 'custom'];
/** 保留 ID：内置执行器 + 内置自定义模板（同 arr-kernel DriverSpec::validate）+ 保留传输 ID（ssh / lan）。 */
const RESERVED_DRIVER_IDS = ['agy', 'claude', 'codex', 'custom-deepseek', 'ssh', 'lan'];
const ANTHROPIC = 'anthropic';
const ANTHROPIC_EXECUTABLE = 'claude';
/** 规则禁止时写入 localDisabledReason / cli_status.disabledReason 的文案（同 policy/mod.rs）。 */
const POLICY_DENIED = 'The active policy denies this placement';
/** PreflightTarget.deviceId 中代表本机的保留值（同 preflight.rs）。 */
const LOCAL_DEVICE = 'local';
const MIN = 60_000;

export type ForcedPreflight = 'driver' | 'policy' | 'write-lock' | 'git' | 'project' | 'workflow';

export interface M1MockState {
  policy: PolicyProfile;
  consents: Map<ConsentScope, ConsentRecord>;
  drivers: Map<string, CustomDriver>;
  probes: Map<string, DriverProbeResult>;
  /** 强制预检返回的问题类别（测试 / 截图）；空数组 = 按真实状态推导。 */
  forcePreflight: ForcedPreflight[];
  /** strict 下 claude 的原始 cli_status 行（策略回到禁止时还原）。 */
  strictClaudeCli: CliStatus | null;
  serial: number;
}

/* ───────────────────────── 通用 ───────────────────────── */

function fail(code: ErrorCode, message: string, detail?: unknown): never {
  const payload: AppErrorPayload = { code, message, retryable: false };
  if (detail !== undefined) payload.detail = detail;
  throw payload;
}

function appError(code: ErrorCode, message: string): AppErrorPayload {
  return { code, message, retryable: false };
}

function readParam(search: string, name: string): string | null {
  try {
    const value = new URLSearchParams(search).get(name);
    return value === null ? null : value.trim().toLowerCase();
  } catch {
    return null;
  }
}

export function parsePolicyParam(search: string): PolicyPresetId | null {
  const value = readParam(search, 'policy');
  return value !== null && (PRESETS as readonly string[]).includes(value) ? (value as PolicyPresetId) : null;
}

export function parseConsentParam(search: string): 'none' | 'granted' | null {
  const value = readParam(search, 'consent');
  if (value === 'none' || value === 'empty' || value === '0') return 'none';
  if (value === 'granted' || value === '1') return 'granted';
  return null;
}

export function parsePreflightParam(search: string): ForcedPreflight[] {
  const value = readParam(search, 'preflight');
  if (value === null || value === '') return [];
  const out: ForcedPreflight[] = [];
  for (const raw of value.split(/[,\s]+/)) {
    const item = raw === 'fail' ? 'driver' : raw;
    if (['driver', 'policy', 'write-lock', 'git', 'project', 'workflow'].includes(item) && !out.includes(item as ForcedPreflight)) {
      out.push(item as ForcedPreflight);
    }
  }
  return out;
}

export function presetRules(id: PolicyPresetId): PolicyRules | null {
  return id === 'custom' ? null : { placementRules: [] };
}

/** policy/legacy.rs：旧版「禁止本机 Anthropic」开关迁移后的规则（ID 固定，便于测试与审计引用）。 */
const MIGRATED_RULE: PlacementRule = {
  id: 'migrated-local-anthropic',
  enabled: true,
  selector: { provider: ANTHROPIC, deviceScope: 'local' },
  effect: 'deny',
  origin: 'migrated',
  reason: 'Preserved the previous local execution restriction',
};

export function mockPlacementError(
  rules: readonly PlacementRule[],
  target: { provider?: string; executable: string; model?: string | null; deviceId: string; local: boolean },
): AppErrorPayload | null {
  const match = rules.find(({ enabled, selector }) => {
    if (!enabled || (selector.provider != null && selector.provider.toLowerCase() !== target.provider?.toLowerCase())
      || (selector.executable != null && selector.executable !== target.executable)) return false;
    if (selector.model != null) {
      if (target.model == null) return false;
      const glob = Array.from(selector.model, (ch) =>
        ch === '*' ? '.*' : ch === '?' ? '.' : '\\u{' + (ch.codePointAt(0) ?? 0).toString(16) + '}',
      ).join('');
      if (!new RegExp('^' + glob + '$', 'u').test(target.model)) return false;
    }
    const scope = selector.deviceScope;
    return scope === 'any' || (scope === 'local' && target.local) || (scope === 'remote' && !target.local)
      || (typeof scope === 'object' && scope.device === target.deviceId);
  });
  if (match?.effect === 'deny') {
    return { ...appError('PLACEMENT_RULE_DENIED', POLICY_DENIED), detail: { ruleId: match.id } };
  }
  if (match?.effect === 'confirm') {
    const summary = match.reason ?? 'Confirm execution on the selected device';
    return { ...appError('CONFIRMATION_REQUIRED', summary), detail: { ruleId: match.id, reason: 'placement_confirm', summary } };
  }
  return null;
}

function profileFor(id: PolicyPresetId, rules: PolicyRules, passthroughAllowlist: Record<string, string[]>, at: number): PolicyProfile {
  return { id, active: true, rules: { ...rules }, passthroughAllowlist, updatedAt: at };
}

/* ───────────────────────── 校验（DriverSpec::validate 的复刻） ───────────────────────── */

const DRIVER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const SHELL_META_RE = /[&|;<>`$]/;

export function validDriverId(id: string): boolean {
  return DRIVER_ID_RE.test(id);
}

function checkArgs(args: unknown, field: string, allowEmpty: boolean): void {
  if (!Array.isArray(args) || (!allowEmpty && args.length === 0) || args.length > 64) {
    fail('INVALID_ARGUMENT', `Invalid ${field} argument count`);
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.length > 4096 || CONTROL_RE.test(arg)) {
      fail('UNSAFE_ARGUMENT', `Unsafe ${field} argument`);
    }
  }
}

function validateAllowlist(list: Record<string, string[]>): void {
  const entries = Object.entries(list);
  if (entries.length > 128 || entries.some(([driver, names]) => !validDriverId(driver) || !Array.isArray(names)
    || names.length > 64 || names.some((name) => typeof name !== 'string' || !ENV_NAME_RE.test(name)))) {
    fail('INVALID_ARGUMENT', 'Invalid driver or environment variable name in policy allowlist');
  }
}

export function validateDriverSpec(spec: DriverSpec): void {
  if (!spec || typeof spec !== 'object') fail('INVALID_ARGUMENT', 'Driver spec is required');
  if (spec.version !== 1 || spec.source !== 'user' || !validDriverId(spec.id) || RESERVED_DRIVER_IDS.includes(spec.id)) {
    fail('INVALID_ARGUMENT', 'Invalid or reserved custom driver identity');
  }
  const name = typeof spec.displayName === 'string' ? spec.displayName : '';
  if (name.trim() === '' || name.length > 128 || CONTROL_RE.test(name)
    || !Number.isInteger(spec.timeoutSec) || spec.timeoutSec < 1 || spec.timeoutSec > 7200
    || !Number.isInteger(spec.maxConcurrent) || spec.maxConcurrent < 1 || spec.maxConcurrent > 8
    || (spec.defaultModel !== null && spec.defaultModel !== undefined && !MODEL_RE.test(spec.defaultModel))
    || spec.invoke?.outputParser === 'transport-events') {
    fail('INVALID_ARGUMENT', 'Invalid driver name, parser, model or execution limits');
  }
  const command = typeof spec.command === 'string' ? spec.command.trim() : '';
  if (command === '' || command.length > 1024 || CONTROL_RE.test(command) || SHELL_META_RE.test(command)) {
    fail('UNSAFE_ARGUMENT', 'Unsafe driver command');
  }
  if (!Array.isArray(spec.probe?.versionArgs) || spec.probe.versionArgs[0] !== '--version') {
    fail('INVALID_ARGUMENT', 'Driver version arguments must start with --version');
  }
  for (const [field, args] of [
    ['version', spec.probe.versionArgs],
    ['model list', spec.probe.listModelsArgs],
    ['auth check', spec.probe.authCheckArgs],
  ] as const) {
    if (args === null || args === undefined) continue;
    if (args.length === 0 || args.length > 32) fail('INVALID_ARGUMENT', 'Invalid probe argument count');
    checkArgs(args, field, false);
  }
  checkArgs(spec.invoke?.baseArgs, 'base', true);
  const effort = spec.invoke.effortDelivery;
  if (effort?.mode === 'env') {
    if (['PATH', 'COMSPEC'].includes(effort.name.toUpperCase()) || !effort.name.endsWith('_EFFORT') || !ENV_NAME_RE.test(effort.name)) {
      fail('INVALID_ARGUMENT', 'Effort environment names must end in _EFFORT');
    }
  } else if (effort?.mode === 'model-suffix') {
    if (!['-', '_', ':', '.'].includes(effort.separator)) fail('INVALID_ARGUMENT', 'Invalid model effort separator');
  } else if (effort?.mode === 'args') {
    checkArgs(effort.args, 'effort', false);
  }
  validateAllowlist({ [spec.id]: spec.credentialPassthrough?.allowEnvNames ?? [] });
  const flag = spec.invoke.promptDelivery?.flag;
  if (flag !== null && flag !== undefined && (!flag.startsWith('-') || flag.includes('{') || flag.includes('}'))) {
    fail('INVALID_ARGUMENT', 'Invalid prompt flag');
  }
  if (!['stdin', 'arg', 'file-ref', 'pointer'].includes(spec.invoke.promptDelivery?.mode)) {
    fail('INVALID_ARGUMENT', 'Invalid prompt delivery mode');
  }
  checkArgs(spec.profiles?.readonly?.extraArgs, 'readonly profile', true);
  if (spec.profiles.workspace_write) checkArgs(spec.profiles.workspace_write.extraArgs, 'workspace-write profile', true);
}

/* ───────────────────────── 投影：策略 → 快照 / cli_status / node_status ───────────────────────── */

function isAnthropicOnly(exe: Pick<ExecutableView, 'supportsProviders'>): boolean {
  return exe.supportsProviders.length > 0 && exe.supportsProviders.every((provider) => provider === ANTHROPIC);
}

function commandStem(command: string): string {
  const base = command.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? command;
  return base.replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '').toLowerCase();
}

function toggle(list: string[], value: string, on: boolean): string[] {
  const has = list.includes(value);
  if (on && !has) return [...list, value];
  if (!on && has) return list.filter((item) => item !== value);
  return list;
}

/**
 * runner/probe.rs 口径的本机放置判定：厂商取该工具唯一声明的厂商（多厂商 / 未声明 = 不参与厂商条件）、
 * 不带模型、设备为本机。
 */
function deniedLocally(rules: readonly PlacementRule[], exe: Pick<ExecutableView, 'id' | 'supportsProviders'>): boolean {
  const providers = exe.supportsProviders ?? [];
  return mockPlacementError(rules, {
    provider: providers.length === 1 ? providers[0] : undefined,
    executable: exe.id,
    deviceId: LOCAL_DEVICE,
    local: true,
  })?.code === 'PLACEMENT_RULE_DENIED';
}

/**
 * PolicyEngine::apply 的 mock 投影（幂等）。每个内置可执行工具（claude / codex / agy …）都按放置规则投影本机锁定态
 * （别名快照 executables + cli_status 行）；远端传输不受本机规则约束，自定义驱动由 syncDriverRows 投影。
 */
export function applyMockPolicy(state: MockState, m1: M1MockState): void {
  const snap = state.aliases;
  const rules = m1.policy.rules.placementRules;
  snap.policies = { ...snap.policies, placementRules: rules };
  const localNodes = snap.nodes.filter((node) => node.runner === 'local' && node.enabled).map((node) => node.id);
  const skip = new Set<string>(m1.drivers.keys());
  for (const runner of snap.runners) if (runner.id !== 'local') skip.add(runner.id);
  for (const node of snap.nodes) if (node.runner !== 'local') skip.add(node.runner);
  const denied = new Map<string, boolean>();
  const isDenied = (id: string): boolean => {
    if (!denied.has(id)) {
      const view = snap.executables.find((exe) => exe.id === id);
      denied.set(id, deniedLocally(rules, view ?? { id, supportsProviders: id === ANTHROPIC_EXECUTABLE ? [ANTHROPIC] : [] }));
    }
    return denied.get(id) === true;
  };
  for (const exe of snap.executables) {
    if (skip.has(exe.id)) continue;
    if (isDenied(exe.id)) {
      exe.localEnabled = false;
      exe.localDisabledReason = POLICY_DENIED;
    } else if (exe.localDisabledReason === POLICY_DENIED || isAnthropicOnly(exe)) {
      // 规则不再禁止：解除策略锁定（Anthropic 专属工具的旧版本机限制已迁移为规则，同样以规则为准）
      exe.localEnabled = exe.enabled;
      exe.localDisabledReason = null;
    }
  }
  for (let index = 0; index < state.cli.length; index += 1) {
    const row = state.cli[index];
    if (row.executable === ANTHROPIC_EXECUTABLE || skip.has(row.executable)) continue;
    if (isDenied(row.executable)) {
      state.cli[index] = { ...row, localEnabled: false, disabledReason: POLICY_DENIED };
    } else if (row.disabledReason === POLICY_DENIED) {
      const view = snap.executables.find((exe) => exe.id === row.executable);
      state.cli[index] = { ...row, localEnabled: view?.enabled ?? true, disabledReason: null };
    }
  }
  const allow = !isDenied(ANTHROPIC_EXECUTABLE);
  for (const node of snap.nodes) {
    if (node.runner === 'local' && node.enabled) node.providers = toggle(node.providers, ANTHROPIC, allow);
  }
  for (const role of snap.roles) {
    if (!role.providers.includes(ANTHROPIC)) continue;
    let nodes = role.nodes;
    for (const id of localNodes) nodes = toggle(nodes, id, allow);
    role.nodes = nodes;
  }
  for (const node of state.nodes) {
    if (node.runner !== 'local') continue;
    node.agents = toggle(node.agents, ANTHROPIC_EXECUTABLE, allow);
    node.providers = toggle(node.providers, ANTHROPIC, allow);
  }
  const index = state.cli.findIndex((item) => item.executable === ANTHROPIC_EXECUTABLE);
  if (index >= 0) {
    if (m1.strictClaudeCli === null && !state.cli[index].localEnabled) m1.strictClaudeCli = { ...state.cli[index] };
    state.cli[index] = allow
      ? {
          ...state.cli[index],
          resolvedPath: `${FIXTURE_ROOT}\\npm\\claude.cmd`,
          programKind: 'cmd',
          version: 'claude-code 3.1.0 (mock)',
          state: 'ready',
          apiKeyEnvMasked: ['ANTHROPIC_API_KEY'],
          lastProbeAt: T0 - 2 * MIN,
          detail: null,
          localEnabled: true,
          disabledReason: null,
        }
      : { ...(m1.strictClaudeCli ?? state.cli[index]), localEnabled: false, disabledReason: POLICY_DENIED };
  }
}

/* ───────────────────────── 初始状态 ───────────────────────── */

export function createM1State(stage: MockStage, search: string, state: MockState): M1MockState {
  const requested = parsePolicyParam(search);
  const preset = requested ?? (stage === 'onboarding' ? 'standard' : 'strict');
  const rules = { placementRules: requested === null && stage !== 'onboarding' ? [MIGRATED_RULE] : [] };
  const consentParam = parseConsentParam(search);
  const granted = consentParam === null ? stage !== 'onboarding' : consentParam === 'granted';
  const consents = new Map<ConsentScope, ConsentRecord>();
  if (granted) {
    for (const scope of ['local_cli_scan', 'env_name_check'] as const) {
      consents.set(scope, { id: `consent-mock-${scope}`, scope, granted: true, version: MOCK_CONSENT_VERSION, decidedAt: T0 - 60 * MIN });
    }
  }
  const claude = state.cli.find((item) => item.executable === ANTHROPIC_EXECUTABLE);
  const m1: M1MockState = {
    policy: profileFor(preset, rules, {}, T0 - 60 * MIN),
    consents,
    drivers: new Map(),
    probes: new Map(),
    forcePreflight: parsePreflightParam(search),
    strictClaudeCli: claude && !claude.localEnabled ? { ...claude } : null,
    serial: 0,
  };
  applyMockPolicy(state, m1);
  return m1;
}

/* ───────────────────────── 授权账本 ───────────────────────── */

function requireScope(scope: unknown): ConsentScope {
  if (typeof scope !== 'string' || !(CONSENT_SCOPES as readonly string[]).includes(scope)) {
    fail('INVALID_ARGUMENT', 'Unknown consent scope', { scope: scope ?? null });
  }
  return scope as ConsentScope;
}

export function consentGet(m1: M1MockState, scope: unknown): ConsentRecord | null {
  return m1.consents.get(requireScope(scope)) ?? null;
}

export function consentGrant(m1: M1MockState, req: ConsentGrantReq): ConsentRecord {
  const scope = requireScope(req?.scope);
  if (typeof req.granted !== 'boolean') fail('INVALID_ARGUMENT', 'granted must be a boolean');
  if (typeof req.version !== 'string' || req.version.trim() === '' || req.version.length > 64) {
    fail('INVALID_ARGUMENT', 'Consent version is required');
  }
  m1.serial += 1;
  const record: ConsentRecord = {
    id: `consent-mock-${scope}-${m1.serial}`,
    scope,
    granted: req.granted,
    version: req.version,
    decidedAt: Date.now(),
  };
  m1.consents.set(scope, record);
  return record;
}

/* ───────────────────────── 策略 ───────────────────────── */

export function policyUpdate(state: MockState, m1: M1MockState, req: PolicyUpdateReq): PolicyProfile {
  if (!req || !(PRESETS as readonly string[]).includes(req.id)) fail('INVALID_ARGUMENT', 'Unknown policy preset');
  const preset = presetRules(req.id);
  if (req.rules != null && !Array.isArray(req.rules.placementRules)) fail('INVALID_ARGUMENT', 'Invalid policy rules');
  if (preset && req.rules?.placementRules.length) fail('INVALID_ARGUMENT', 'Select Custom to change preset rules');
  const rules = preset ?? req.rules ?? m1.policy.rules;
  const allowlist = req.passthroughAllowlist ?? m1.policy.passthroughAllowlist;
  validateAllowlist(allowlist);
  m1.policy = profileFor(req.id, rules, JSON.parse(JSON.stringify(allowlist)) as Record<string, string[]>, Date.now());
  applyMockPolicy(state, m1);
  syncDriverRows(state, m1);
  return m1.policy;
}

/* ───────────────────────── 自定义 CLI ───────────────────────── */

function cliRowFor(driver: CustomDriver, probe: DriverProbeResult | undefined, rules: readonly PlacementRule[]): CliStatus {
  const blocked = mockPlacementError(rules, {
    provider: 'custom', executable: driver.spec.id, deviceId: LOCAL_DEVICE, local: true,
  })?.code === 'PLACEMENT_RULE_DENIED';
  const state: CliStatus['state'] = !probe
    ? 'unknown'
    : probe.error?.code === 'EXECUTABLE_NOT_FOUND'
      ? 'missing'
      : probe.error || probe.authenticated === false
        ? 'error'
        : 'ready';
  return {
    executable: driver.spec.id,
    display: driver.spec.displayName,
    resolvedPath: probe?.resolvedPath ?? null,
    programKind: probe?.resolvedPath ? (/\.cmd$/i.test(probe.resolvedPath) ? 'cmd' : 'exe') : null,
    version: probe?.version ?? null,
    state,
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: probe?.probedAt ?? null,
    detail: probe?.authenticated === false ? '需要先在命令行中登录（mock）' : null,
    localEnabled: driver.enabled && !blocked,
    disabledReason: blocked ? POLICY_DENIED : null,
  };
}

/** 把自定义驱动同步为本机执行器（别名快照 executables + cli_status 行）。 */
export function syncDriverRows(state: MockState, m1: M1MockState): void {
  for (const driver of m1.drivers.values()) {
    const view: ExecutableView = {
      id: driver.spec.id,
      display: driver.spec.displayName,
      enabled: driver.enabled,
      localEnabled: driver.enabled,
      localDisabledReason: null,
      supportsProviders: ['custom'],
    };
    const at = state.aliases.executables.findIndex((exe) => exe.id === view.id);
    if (at >= 0) state.aliases.executables[at] = view;
    else state.aliases.executables.push(view);
    const row = cliRowFor(driver, m1.probes.get(driver.spec.id), m1.policy.rules.placementRules);
    const index = state.cli.findIndex((item) => item.executable === row.executable);
    if (index >= 0) state.cli[index] = row;
    else state.cli.push(row);
  }
}

export function driverUpsert(state: MockState, m1: M1MockState, req: DriverUpsertReq): CustomDriver {
  const spec = req?.spec;
  validateDriverSpec(spec);
  const customIds = new Set(m1.drivers.keys());
  const conflict = state.aliases.executables.some((exe) => exe.id === spec.id && !customIds.has(exe.id))
    || state.aliases.aliases.some((alias) => alias.id === spec.id);
  if (conflict) fail('INVALID_ARGUMENT', 'Driver ID conflicts with an existing executable or alias');
  const existing = m1.drivers.get(spec.id);
  const now = Date.now();
  const driver: CustomDriver = {
    spec: JSON.parse(JSON.stringify(spec)) as DriverSpec,
    enabled: req.enabled ?? existing?.enabled ?? true,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  m1.drivers.set(spec.id, driver);
  syncDriverRows(state, m1);
  return driver;
}

export function driverDelete(state: MockState, m1: M1MockState, id: unknown): void {
  if (typeof id !== 'string' || !m1.drivers.has(id)) fail('NOT_FOUND', 'Custom driver was not found', { id: id ?? null });
  m1.drivers.delete(id);
  m1.probes.delete(id);
  state.aliases.executables = state.aliases.executables.filter((exe) => exe.id !== id);
  state.cli = state.cli.filter((row) => row.executable !== id);
  syncDriverRows(state, m1);
}

function mockModels(spec: DriverSpec): string[] {
  const stem = commandStem(spec.command).replace(/[^a-z0-9-]/g, '') || 'model';
  const listed = [`${stem}-pro`, `${stem}-flash`];
  return spec.defaultModel && !listed.includes(spec.defaultModel) ? [spec.defaultModel, ...listed] : listed;
}

export function driverProbe(state: MockState, m1: M1MockState, req: DriverProbeReq): DriverProbeResult {
  const driver = typeof req?.id === 'string' ? m1.drivers.get(req.id) : undefined;
  if (!driver) fail('NOT_FOUND', 'Custom driver was not found', { id: req?.id ?? null });
  const spec = driver.spec;
  const stem = commandStem(spec.command);
  const live = req.live === true;
  const probedAt = Date.now();
  const base: DriverProbeResult = {
    id: spec.id,
    resolvedPath: null,
    version: null,
    models: [],
    authenticated: null,
    liveOk: null,
    error: null,
    probedAt,
  };
  let result: DriverProbeResult;
  const placement = mockPlacementError(m1.policy.rules.placementRules, {
    provider: 'custom', executable: spec.id,
    model: live ? req.model ?? spec.defaultModel ?? mockModels(spec)[0] : null,
    deviceId: LOCAL_DEVICE, local: true,
  });
  if (placement) {
    result = { ...base, error: placement };
  } else if (/missing|not-?found/.test(stem)) {
    result = { ...base, error: appError('EXECUTABLE_NOT_FOUND', 'Driver command was not found') };
  } else {
    const absolute = /^[A-Za-z]:[\\/]/.test(spec.command) || spec.command.startsWith('/') || spec.command.startsWith('\\\\');
    const liveFailed = live && stem.includes('fail');
    const model = req.model ?? spec.defaultModel ?? null;
    result = {
      ...base,
      resolvedPath: absolute ? spec.command : `${FIXTURE_ROOT}\\bin\\${stem}.exe`,
      version: `${stem} 1.4.2 (mock)`,
      models: spec.probe.listModelsArgs ? mockModels(spec) : spec.defaultModel ? [spec.defaultModel] : [],
      authenticated: spec.probe.authCheckArgs ? !stem.includes('logout') : null,
      liveOk: live ? !liveFailed : null,
      error: liveFailed
        ? appError('PROCESS_EXIT_NONZERO', `Live probe${model ? ` with ${model}` : ''} exited with a non-zero status`)
        : null,
    };
  }
  m1.probes.set(spec.id, result);
  syncDriverRows(state, m1);
  return result;
}

/* ───────────────────────── 发送前预检 ───────────────────────── */

const PIN_ROLES: readonly Role[] = ['controller', 'claude', 'gemini', 'codex'];

function targetKey(target: PreflightTarget): string {
  return `${target.driverId}\u0001${target.modelId ?? ''}\u0001${target.deviceId ?? ''}`;
}

/**
 * preflight.rs 的路由目标：节点在配置中存在且不是保留的本机 ID 时，以节点 ID 作为 deviceId；
 * 自定义驱动只有显式固定到某个节点时才带 deviceId（否则交给运行时就近选择）。
 */
function routeTargets(state: MockState, m1: M1MockState): PreflightTarget[] {
  const snap = state.aliases;
  const pins = state.settings.routePins ?? {};
  const out: PreflightTarget[] = [];
  for (const id of PIN_ROLES) {
    const role = snap.roles.find((item) => item.id === id);
    if (!role) continue;
    const pin = pins[id] ?? null;
    const aliasId = pin?.alias ?? role.default.alias;
    const alias = snap.aliases.find((item) => item.id === aliasId);
    if (!alias) {
      out.push({ driverId: aliasId, modelId: null, deviceId: null });
      continue;
    }
    const pinnedNode = pin?.node ?? null;
    const node = snap.nodes.find((item) => item.id === (pinnedNode ?? role.default.node));
    const custom = m1.drivers.has(alias.executable);
    const deviceId = node && node.id !== LOCAL_DEVICE && (!custom || pinnedNode !== null) ? node.id : null;
    out.push({ driverId: alias.executable, modelId: null, deviceId });
  }
  return out;
}

/** preflight.rs check_remote_device：节点启用、非本机通道、声明了该驱动、通道启用且最近一次探测在线。 */
function checkRemoteDevice(state: MockState, driverId: string, device: string): AppErrorPayload | null {
  const node = state.aliases.nodes.find((item) => item.id === device);
  if (!node || !node.enabled || node.runner === 'local' || !node.agents.includes(driverId)) {
    return appError('NODE_UNAVAILABLE', 'Target device is unavailable');
  }
  const runtime = state.nodes.find((item) => item.id === node.id);
  if (runtime?.online !== true) return appError('NODE_UNAVAILABLE', 'Probe the target device to verify availability');
  return null;
}

function checkTarget(state: MockState, m1: M1MockState, target: PreflightTarget): { check: PreflightCheck; error: AppErrorPayload } | null {
  const snap = state.aliases;
  const exe = snap.executables.find((item) => item.id === target.driverId);
  if (!exe) return { check: 'driver', error: appError('NOT_FOUND', 'Target driver was not found') };
  if (!exe.enabled) return { check: 'driver', error: appError('EXECUTABLE_DISABLED', 'Target driver is disabled') };
  const device = target.deviceId ?? LOCAL_DEVICE;
  const local = device === LOCAL_DEVICE || snap.nodes.find((item) => item.id === device)?.runner === 'local';
  const provider = snap.aliases.find((alias) => alias.executable === exe.id && target.modelId != null &&
    (alias.cliModel === target.modelId || alias.efforts.some((effort) => effort.cliModel === target.modelId)))?.provider
    ?? (exe.supportsProviders.length === 1 ? exe.supportsProviders[0] : undefined);
  const placement = mockPlacementError(m1.policy.rules.placementRules, {
    provider, executable: exe.id, model: target.modelId, deviceId: device, local,
  });
  if (placement) return { check: 'policy', error: placement };
  if (!local) {
    const error = checkRemoteDevice(state, target.driverId, device);
    return error ? { check: 'driver', error } : null;
  }
  if (!exe.localEnabled) return { check: 'driver', error: appError('EXECUTABLE_DISABLED', 'Target driver cannot run locally') };
  const cli = state.cli.find((item) => item.executable === exe.id);
  if (cli?.state === 'missing') return { check: 'driver', error: appError('EXECUTABLE_NOT_FOUND', 'Target CLI was not found') };
  const probe = m1.probes.get(exe.id);
  if (probe?.error?.code === 'EXECUTABLE_NOT_FOUND') {
    return { check: 'driver', error: appError('EXECUTABLE_NOT_FOUND', 'Target CLI was not found') };
  }
  if (probe?.authenticated === false) {
    return { check: 'driver', error: appError('NODE_UNAVAILABLE', 'Target CLI reported that login is required') };
  }
  return null;
}

const FORCED: Readonly<Record<ForcedPreflight, (projectId: string) => PreflightIssue>> = {
  driver: () => ({ check: 'driver', driverId: 'agy', error: appError('EXECUTABLE_NOT_FOUND', 'Target CLI was not found') }),
  policy: () => ({ check: 'policy', driverId: 'claude', error: appError('PLACEMENT_RULE_DENIED', 'The active policy denies this placement (mock)') }),
  'write-lock': () => ({ check: 'write_lock', driverId: null, error: appError('PROJECT_WRITE_LOCKED', 'Another run holds the project write lock') }),
  git: () => ({ check: 'git', driverId: null, error: appError('PROJECT_WRITE_LOCKED', 'Git index is locked') }),
  project: () => ({ check: 'project', driverId: null, error: appError('PROJECT_PATH_INVALID', 'Project directory check failed') }),
  workflow: () => ({ check: 'workflow', driverId: null, error: appError('NOT_FOUND', 'Workflow template was not found') }),
};

export function preflightCheck(
  state: MockState,
  m1: M1MockState,
  req: PreflightReq,
  activeWriteRunId: (projectId: string) => string | null,
): PreflightReport {
  if (!req || typeof req.projectId !== 'string' || req.projectId === '') fail('INVALID_ARGUMENT', 'projectId is required');
  const project = state.projects.find((item) => item.id === req.projectId) ?? null;
  const writes = (req.executionMode ?? 'sandbox') === 'sandbox';
  const isolation = req.writeIsolation ?? state.settings.writeIsolation ?? 'write_lock';
  const report: PreflightReport = {
    ready: false,
    projectId: req.projectId,
    workflowId: req.workflowId ?? null,
    policy: m1.policy.id,
    projectPathValid: project !== null,
    activeWriteRunId: activeWriteRunId(req.projectId),
    gitIndexLocked: project === null ? null : false,
    targets: Array.isArray(req.targets) ? [...req.targets] : [],
    issues: [],
  };
  if (project === null) {
    report.issues.push({ check: 'project', driverId: null, error: appError('NOT_FOUND', 'Active project was not found') });
  }
  if (writes && isolation === 'write_lock' && report.activeWriteRunId !== null) {
    report.issues.push({ check: 'write_lock', driverId: null, error: appError('PROJECT_WRITE_LOCKED', 'Another run holds the project write lock') });
  }
  if (report.workflowId !== null) {
    report.issues.push({ check: 'workflow', driverId: null, error: appError('NOT_FOUND', 'Workflow template was not found') });
  }
  if (report.targets.length === 0 && report.workflowId === null) report.targets = routeTargets(state, m1);
  const seen = new Set<string>();
  report.targets = report.targets.filter((target) => {
    const key = targetKey(target);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  for (const target of report.targets) {
    const problem = checkTarget(state, m1, target);
    if (problem) report.issues.push({ check: problem.check, driverId: target.driverId, error: problem.error });
  }
  for (const kind of m1.forcePreflight) report.issues.push(FORCED[kind](req.projectId));
  report.ready = report.issues.length === 0;
  return report;
}
