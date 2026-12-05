/**
 * 别名快照与指令预览（FE-07 · CP §8.3 FE-07「模型映射页」· 定稿 §7 / §9.1 FE-07）。
 *
 * - 数据：首次打开 NodesModal 时读取 aliases_snapshot；「立即重载」调用 aliases_reload；热加载（文件监听）与手动
 *   重载都会广播 `aliases:reloaded{ ok, revision, issues }`，由 applyReloaded 合并：
 *     · ok 且 revision 变化 → 重新读取快照；
 *     · ok 且 revision 未变 → 只刷新问题列表；
 *     · ok = false（含 error 级问题，后端整体拒绝并保留上一版快照）→ 保留当前快照，只替换问题列表。
 * - 纯函数：角色 × 别名 × effort 矩阵（buildRoleMatrix）、默认路由描述（describeRoute，claude 默认 mac-1 · mac-bridge）、
 *   指令预览的选项与选择归一化（selectionOptions / normalizeSelection）、命令行展示（formatCommandLine，运行期占位符
 *   `<promptFile>` / `<bridgeProject>` 原样保留）。
 * - U-01：预览的节点选项永不出现「anthropic 角色 / 别名 → runner=local 的节点」，
 *   即使快照被伪造也只经解析器报错，前端不提供本机 Claude 入口。
 * - 只经 src/ipc/client.ts 访问后端（G0）；所有失败统一为 AppError，不抛到渲染层。
 */

import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { AppError, toAppError } from '../ipc/errors';
import {
  EFFORTS,
  type AliasIssue,
  type AliasSnapshot,
  type AliasView,
  type AliasesPreviewReq,
  type AliasesReloadedPayload,
  type CommandPreview,
  type Effort,
  type NodeConfigView,
  type Role,
  type RoleView,
  type RunnerKind,
  type VerifiedLevel,
} from '../ipc/types';

/* ───────────────────────── 快照 store ───────────────────────── */

export type AliasesLoadStatus = 'idle' | 'loading' | 'ready' | 'error';

/** 最近一次重载的结果（命令返回或 `aliases:reloaded` 事件）。 */
export interface ReloadOutcome {
  ok: boolean;
  revision: string;
  issues: AliasIssue[];
  at: number;
  source: 'command' | 'event';
}

export interface AliasesSnapshotState {
  status: AliasesLoadStatus;
  snapshot: AliasSnapshot | null;
  error: AppError | null;
  reloading: boolean;
  reloadError: AppError | null;
  lastReload: ReloadOutcome | null;
}

export interface AliasesActions {
  /** 读取快照；force = false 时已在读取 / 已就绪则跳过。 */
  load(options?: { force?: boolean }): Promise<void>;
  /** aliases_reload：返回本次结果（失败返回 null，错误写入 reloadError）。 */
  reload(): Promise<ReloadOutcome | null>;
  /** 合并 `aliases:reloaded` 事件负载（形状不符时忽略）。 */
  applyReloaded(payload: unknown): void;
}

export type AliasesStore = AliasesSnapshotState & AliasesActions;

const INITIAL: AliasesSnapshotState = {
  status: 'idle',
  snapshot: null,
  error: null,
  reloading: false,
  reloadError: null,
  lastReload: null,
};

/** 同步抛错（如测试替身缺少某个命令）也统一转成 rejected Promise。 */
function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 最低限度的形状校验：渲染层依赖的数组 / 对象字段都存在。 */
export function isAliasSnapshot(value: unknown): value is AliasSnapshot {
  if (!isRecord(value)) return false;
  return (
    typeof value.revision === 'string' &&
    Array.isArray(value.issues) &&
    Array.isArray(value.roles) &&
    Array.isArray(value.aliases) &&
    Array.isArray(value.executables) &&
    Array.isArray(value.runners) &&
    Array.isArray(value.nodes) &&
    isRecord(value.policies)
  );
}

function isReloadedPayload(value: unknown): value is AliasesReloadedPayload {
  return (
    isRecord(value) &&
    typeof value.ok === 'boolean' &&
    typeof value.revision === 'string' &&
    Array.isArray(value.issues)
  );
}

/** 是否含 error 级问题（= 最近一次加载 / 重载被整体拒绝，后端保留上一版快照）。 */
export function hasBlockingIssue(issues: readonly AliasIssue[]): boolean {
  return issues.some((issue) => issue.level === 'error');
}

function protocolError(command: string): AppError {
  return new AppError('CLIENT_PROTOCOL', `${command} 返回了约定之外的快照形状`);
}

/**
 * FE-09：最近一次已合并的 `aliases:reloaded` 负载。src/ipc/events.ts 把同一负载对象投递给全部订阅者（全局事件桥 +
 * NodesModal 的遗留订阅），按对象身份去重，避免 revision 变化时重复 force 读取快照。
 */
let lastReloadedPayload: unknown = null;

export const useAliasesStore = create<AliasesStore>()((set, get) => ({
  ...INITIAL,

  load: async ({ force = false } = {}) => {
    const current = get();
    if (!force && (current.status === 'loading' || current.status === 'ready')) return;
    set({ status: 'loading' });
    try {
      const snapshot = await attempt(() => ipc.aliasesSnapshot());
      if (!isAliasSnapshot(snapshot)) throw protocolError('aliases_snapshot');
      set({ status: 'ready', snapshot, error: null });
    } catch (error) {
      // 读取失败保留已有快照（例如热加载后的重新读取失败）
      set({ status: 'error', error: toAppError(error) });
    }
  },

  reload: async () => {
    if (get().reloading) return null;
    set({ reloading: true, reloadError: null });
    try {
      const snapshot = await attempt(() => ipc.aliasesReload());
      if (!isAliasSnapshot(snapshot)) throw protocolError('aliases_reload');
      const outcome: ReloadOutcome = {
        ok: !hasBlockingIssue(snapshot.issues),
        revision: snapshot.revision,
        issues: [...snapshot.issues],
        at: Date.now(),
        source: 'command',
      };
      set({ status: 'ready', snapshot, error: null, reloading: false, lastReload: outcome });
      return outcome;
    } catch (error) {
      set({ reloading: false, reloadError: toAppError(error) });
      return null;
    }
  },

  applyReloaded: (payload) => {
    if (!isReloadedPayload(payload) || payload === lastReloadedPayload) return;
    lastReloadedPayload = payload;
    const outcome: ReloadOutcome = {
      ok: payload.ok,
      revision: payload.revision,
      issues: [...payload.issues],
      at: Date.now(),
      source: 'event',
    };
    const { snapshot } = get();
    if (snapshot === null || (payload.ok && payload.revision !== snapshot.revision)) {
      set({ lastReload: outcome });
      void get().load({ force: true });
      return;
    }
    set({ lastReload: outcome, snapshot: { ...snapshot, issues: outcome.issues } });
  },
}));

/** 测试隔离。 */
export function resetAliasesStore(): void {
  lastReloadedPayload = null;
  useAliasesStore.setState(INITIAL);
}

/* ───────────────────────── 角色 × 别名 × effort 矩阵 ───────────────────────── */

const EFFORT_ORDER: ReadonlyMap<string, number> = new Map(EFFORTS.map((effort, index) => [effort, index]));

/** 按 EFFORTS 全集顺序去重排序（未知取值丢弃）。 */
export function sortEfforts(list: readonly Effort[]): Effort[] {
  return [...new Set(list)]
    .filter((effort) => EFFORT_ORDER.has(effort))
    .sort((a, b) => (EFFORT_ORDER.get(a) ?? 0) - (EFFORT_ORDER.get(b) ?? 0));
}

export interface EffortCell {
  effort: Effort;
  /** 该别名是否提供这一档（缺档不降级、不可选）。 */
  supported: boolean;
  /** efforts[e].cliModel ?? alias.cliModel。 */
  cliModel: string | null;
  verified: VerifiedLevel | null;
  verifiedAt: string | null;
  verifiedVia: string | null;
}

export function effortCell(alias: AliasView, effort: Effort): EffortCell {
  const view = alias.efforts.find((item) => item.effort === effort);
  if (!view) {
    return { effort, supported: false, cliModel: null, verified: null, verifiedAt: null, verifiedVia: null };
  }
  return {
    effort,
    supported: true,
    cliModel: view.cliModel ?? alias.cliModel,
    verified: view.verified,
    verifiedAt: view.verifiedAt,
    verifiedVia: view.verifiedVia,
  };
}

export interface RouteInfo {
  alias: string;
  effort: Effort;
  node: string;
  runner: RunnerKind | null;
  /** 默认 node 是否启用（null = 快照中缺少该节点）。 */
  nodeEnabled: boolean | null;
  remote: boolean;
  /** 如「opus · xhigh @ mac-1（mac-bridge）」。只用节点 ID，不用展示名。 */
  label: string;
}

export function describeRoute(snapshot: Pick<AliasSnapshot, 'nodes'>, role: RoleView): RouteInfo {
  const node = snapshot.nodes.find((item) => item.id === role.default.node) ?? null;
  const runner = node?.runner ?? null;
  return {
    alias: role.default.alias,
    effort: role.default.effort,
    node: role.default.node,
    runner,
    nodeEnabled: node ? node.enabled : null,
    remote: runner === 'mac-bridge',
    label: `${role.default.alias} · ${role.default.effort} @ ${role.default.node}${runner ? `（${runner}）` : ''}`,
  };
}

export interface MatrixRow {
  id: string;
  alias: AliasView | null;
  cells: EffortCell[];
  isDefault: boolean;
  /** executable 不允许本机运行、只经 bridgeAgent 远端执行（如 claude）。 */
  remoteOnly: boolean;
}

export interface RoleMatrix {
  role: RoleView;
  efforts: Effort[];
  route: RouteInfo;
  rows: MatrixRow[];
}

export function buildRoleMatrix(snapshot: AliasSnapshot): RoleMatrix[] {
  return snapshot.roles.map((role) => {
    const efforts = sortEfforts(role.efforts);
    const rows = role.aliases.map((id): MatrixRow => {
      const alias = snapshot.aliases.find((item) => item.id === id) ?? null;
      const executable = alias ? (snapshot.executables.find((item) => item.id === alias.executable) ?? null) : null;
      return {
        id,
        alias,
        cells: efforts.map((effort) =>
          alias
            ? effortCell(alias, effort)
            : { effort, supported: false, cliModel: null, verified: null, verifiedAt: null, verifiedVia: null },
        ),
        isDefault: id === role.default.alias,
        remoteOnly: executable !== null && !executable.localEnabled && executable.bridgeAgent !== null,
      };
    });
    return { role, efforts, route: describeRoute(snapshot, role), rows };
  });
}

/* ───────────────────────── 指令预览：选项与选择 ───────────────────────── */

export interface PreviewSelection {
  role: Role;
  alias: string;
  effort: Effort;
  node: string;
}

export interface PreviewOption {
  value: string;
  label: string;
  disabled: boolean;
}

export interface PreviewOptions {
  roles: PreviewOption[];
  aliases: PreviewOption[];
  efforts: PreviewOption[];
  nodes: PreviewOption[];
}

function findRole(snapshot: AliasSnapshot, id: string): RoleView | null {
  return snapshot.roles.find((role) => role.id === id) ?? null;
}

function findAlias(snapshot: AliasSnapshot, id: string): AliasView | null {
  return snapshot.aliases.find((alias) => alias.id === id) ?? null;
}

/** 角色允许的 effort ∩ 别名提供的 effort（缺档不降级）。 */
export function aliasEffortsForRole(snapshot: AliasSnapshot, role: RoleView, aliasId: string): Effort[] {
  const alias = findAlias(snapshot, aliasId);
  if (!alias) return [];
  const offered = new Set(alias.efforts.map((item) => item.effort));
  return sortEfforts(role.efforts).filter((effort) => offered.has(effort));
}

/**
 * U-01：anthropic 角色 / 别名永不出现 runner=local 的节点选项
 * （即使快照把 local-win 加回 roles.claude.nodes，前端也不提供本机 Claude 入口）。
 */
export function isLocalAnthropicBlocked(
  _snapshot: AliasSnapshot,
  role: RoleView,
  alias: AliasView | null,
  node: NodeConfigView,
): boolean {
  if (node.runner !== 'local') return false;
  return role.providers.includes('anthropic') || alias?.provider === 'anthropic';
}

export function previewNodes(snapshot: AliasSnapshot, role: RoleView, aliasId: string): NodeConfigView[] {
  const alias = findAlias(snapshot, aliasId);
  return role.nodes
    .map((id) => snapshot.nodes.find((node) => node.id === id) ?? null)
    .filter((node): node is NodeConfigView => node !== null)
    .filter((node) => !isLocalAnthropicBlocked(snapshot, role, alias, node));
}

/** 把选择夹回快照允许的范围（别名 → effort → 节点依次回落到角色默认值 / 第一个可选项）。 */
export function normalizeSelection(snapshot: AliasSnapshot, selection: PreviewSelection): PreviewSelection | null {
  const role = findRole(snapshot, selection.role) ?? snapshot.roles[0] ?? null;
  if (!role) return null;
  const alias = role.aliases.includes(selection.alias) ? selection.alias : role.default.alias;
  const efforts = aliasEffortsForRole(snapshot, role, alias);
  const effort = efforts.includes(selection.effort)
    ? selection.effort
    : efforts.includes(role.default.effort)
      ? role.default.effort
      : (efforts[0] ?? role.default.effort);
  const nodes = previewNodes(snapshot, role, alias);
  if (nodes.length === 0 && (role.providers.includes('anthropic') || findAlias(snapshot, alias)?.provider === 'anthropic')) return null;
  const usable = nodes.filter((node) => node.enabled).map((node) => node.id);
  const all = nodes.map((node) => node.id);
  const node = all.includes(selection.node)
    ? selection.node
    : usable.includes(role.default.node)
      ? role.default.node
      : (usable[0] ?? all[0] ?? role.default.node);
  return { role: role.id, alias, effort, node };
}

/** 角色的默认路由（缺省取快照中的第一个角色）。 */
export function defaultSelection(snapshot: AliasSnapshot, roleId?: string): PreviewSelection | null {
  const role = (roleId ? findRole(snapshot, roleId) : null) ?? snapshot.roles[0] ?? null;
  if (!role) return null;
  return normalizeSelection(snapshot, {
    role: role.id,
    alias: role.default.alias,
    effort: role.default.effort,
    node: role.default.node,
  });
}

export function selectionOptions(snapshot: AliasSnapshot, selection: PreviewSelection): PreviewOptions {
  const role = findRole(snapshot, selection.role);
  const roles = snapshot.roles.map((item) => ({
    value: item.id,
    label: `${item.id} · ${item.display}`,
    disabled: false,
  }));
  if (!role) return { roles, aliases: [], efforts: [], nodes: [] };

  const aliases = role.aliases.map((id) => {
    const alias = findAlias(snapshot, id);
    const suffix = !alias ? '（快照中缺失）' : alias.enabled ? '' : '（已禁用）';
    return {
      value: id,
      label: `${id}${alias ? ` · ${alias.display}` : ''}${suffix}`,
      disabled: !alias || !alias.enabled,
    };
  });
  const alias = findAlias(snapshot, selection.alias);
  const efforts = aliasEffortsForRole(snapshot, role, selection.alias).map((effort) => {
    const verified = alias ? effortCell(alias, effort).verified : null;
    return { value: effort, label: verified ? `${effort} · ${verified}` : effort, disabled: false };
  });
  const nodes = previewNodes(snapshot, role, selection.alias).map((node) => ({
    value: node.id,
    label: `${node.id}（${node.runner}${node.enabled ? '' : ' · 未启用'}）`,
    disabled: !node.enabled,
  }));
  return { roles, aliases, efforts, nodes };
}

export function toPreviewRequest(selection: PreviewSelection): AliasesPreviewReq {
  return { role: selection.role, alias: selection.alias, effort: selection.effort, node: selection.node };
}

/* ───────────────────────── 命令行展示 ───────────────────────── */

const PLACEHOLDER_RE = /^<[A-Za-z][A-Za-z0-9_-]*>$/;

/** 运行期占位符（`<promptFile>`、`<bridgeProject>`）：真实值只在运行时生成，预览中原样显示。 */
export function isRuntimePlaceholder(arg: string): boolean {
  return PLACEHOLDER_RE.test(arg);
}

/** 仅供展示的引号规则：含空白或 shell 元字符的参数加双引号；占位符保持原样。 */
export function quoteArg(arg: string): string {
  if (arg === '') return '""';
  if (isRuntimePlaceholder(arg)) return arg;
  return /[\s"'&|<>^%;()]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

export function formatCommandLine(preview: Pick<CommandPreview, 'program' | 'args'>): string {
  return [preview.program, ...preview.args].map(quoteArg).join(' ');
}

/* ───────────────────────── 指令预览 hook ───────────────────────── */

export type PreviewStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface PreviewState {
  status: PreviewStatus;
  preview: CommandPreview | null;
  error: AppError | null;
  request: AliasesPreviewReq | null;
}

const IDLE_PREVIEW: PreviewState = { status: 'idle', preview: null, error: null, request: null };

/**
 * 选择变化（或 nonce 递增 =「重新预览」）时调用 aliases_preview；过期响应直接丢弃。
 * 读取期间保留上一次的预览（界面以 aria-busy 标示），失败时清空预览并给出 AppError。
 */
export function useAliasesPreview(request: AliasesPreviewReq | null, nonce = 0): PreviewState {
  // 以字段固定顺序序列化作依赖键：同一选择的新对象不会重复请求
  const key =
    request === null
      ? null
      : JSON.stringify({ role: request.role, alias: request.alias, effort: request.effort, node: request.node });
  const [state, setState] = useState<PreviewState>(IDLE_PREVIEW);

  useEffect(() => {
    if (key === null) return undefined;
    const req = JSON.parse(key) as AliasesPreviewReq;
    let active = true;
    setState((prev) => ({ ...prev, status: 'loading', request: req }));
    attempt(() => ipc.aliasesPreview(req)).then(
      (preview) => {
        if (active) setState({ status: 'ready', preview, error: null, request: req });
      },
      (error: unknown) => {
        if (active) setState({ status: 'error', preview: null, error: toAppError(error), request: req });
      },
    );
    return () => {
      active = false;
    };
  }, [key, nonce]);

  return key === null ? IDLE_PREVIEW : state;
}
