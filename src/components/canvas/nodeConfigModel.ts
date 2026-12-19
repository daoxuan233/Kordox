/**
 * 节点配置抽屉的纯函数（M2-FE-05 · m2-plan §3.5「节点配置抽屉」· §1.7 route pins；V1.2 M0-F04 · 通用放置规则；
 * M1-F04-A · 别名级放置判定）。
 *
 * - 别名：角色允许的别名，显示「alias · display」；禁用 / 快照缺失的别名置灰并说明原因；
 *   别名在本机被锁定、且角色节点中没有任何远端节点可承载其工具时置灰（只能在本机运行却被禁止）；锁定只来自前端
 *   离线预估（尚无服务端结论）时不置灰、附说明，选中后向服务端预检核对，服务端判定禁止或后端配置禁用时才置灰（防死锁）。
 * - 实际模型（aliasPlacement）按所选思考强度求值：该档位的模型 → 别名默认模型（与后端 target_placement 一致）。
 * - 本机锁定（localLockOf）：按别名级放置目标 (provider, executable, cliModel, deviceId) 求值——放置规则（ts-rs 导出的
 *   PlacementRule，第一条命中的已启用规则生效，与后端 check_placement 一致）判定为禁止，或后端报告 localEnabled = false；
 *   与 state/nodes · isLocallyLocked 同口径（策略已允许而后端仍带策略锁定原因时视为已解除）。同一可执行工具下只有被规则
 *   命中的别名（厂商 / 模型）被锁，其余别名照常可选。
 * - 以后端预检为准（judgePlacement）：access.backend 中有该目标的后端预检结论时覆盖前端离线预估；两者在「是否禁止」上
 *   不一致时标记 overridden，由抽屉显示覆盖提示（placementOverrideNote；计数上报在按需模块 placementConfirmFlow 中）。
 *   access 缺省 / rules = null = 策略未就绪，只看后端报告。不写死任何厂商、传输或节点 ID。
 * - Effort：角色允许的全部档位；别名不提供的档位、`verified === 'pending'` 的档位置灰并说明原因（缺档不降级）。
 * - 节点：只列**同厂商**节点（node.providers 含别名的 provider）；别名在某个本机节点上被锁定时不列该节点（不论快照
 *   如何配置）；未启用 / 离线（node_status.online = false）的节点置灰。传输只呈现中立的方式标签
 *   （state/nodes · transportKindLabel）。
 * - 选择归一化：切换别名后 effort / 节点依次回落到「当前值 → 角色默认值 → 第一个可选项」，不静默选中置灰项。
 * 本文件无 IO、无颜色字面量。
 */

import type {
  AliasSnapshot,
  AliasView,
  Effort,
  NodeConfigView,
  NodeStatus,
  PlacementEffect,
  PlacementRule,
  RolePin,
  RoleView,
  RoutePins,
} from '../../ipc/types';
import { effortCell, sortEfforts, type PreviewSelection } from '../../state/aliases';
import { isLocallyLocked, isPolicyLockReason, transportKindLabel } from '../../state/nodes';
import { PLACEMENT_LOCAL_DEVICE, matchPlacementRule } from '../../state/policy';

export interface ChoiceOption<V extends string = string> {
  value: V;
  label: string;
  disabled: boolean;
  /** 置灰原因（disabled 时必有）。 */
  reason: string | null;
  /** 可选项的补充说明（例如 listed 档位、尚未探活的节点）。 */
  note: string | null;
}

/** 选项构造：reason 非空即置灰（置灰原因必有）；note 为补充说明。 */
function choice<V extends string>(value: V, label: string, reason: string | null = null, note: string | null = null): ChoiceOption<V> {
  return { value, label, disabled: reason !== null, reason, note };
}

/* ═══════════════════════ 别名级放置判定 ═══════════════════════ */

/** 别名级放置目标（与后端预检 target_placement 同口径）：厂商 · 可执行工具 · 实际模型 · 设备。 */
export interface AliasPlacement {
  provider: string | null;
  executable: string;
  cliModel: string | null;
  deviceId: string;
}

/** 放置判定输入：规则表（前端离线预估）+ 后端预检结论（以后端为准）。 */
export interface PlacementInputs {
  /** 放置规则（policy_get 优先，未就绪时回落别名快照投影）；null = 策略未就绪，只看后端报告。 */
  rules: readonly PlacementRule[] | null;
  /** 后端预检结论：placementKey(目标) → 放置效果；存在时覆盖前端离线预估。 */
  backend?: Readonly<Record<string, PlacementEffect>> | null;
}

/** 缺省 / null = 策略未就绪且没有后端结论，只看后端报告的本机启用状态。 */
export type PlacementAccess = PlacementInputs | null | undefined;

/** 判定来源：backend = 后端预检结论；offline = 前端按规则表的离线预估。 */
export type PlacementSource = 'backend' | 'offline';

export interface PlacementJudgement {
  /** 生效的放置效果；null = 无法判定（规则未就绪且没有后端结论）。 */
  effect: PlacementEffect | null;
  source: PlacementSource | null;
  /** 前端离线预估（规则未就绪时为 null）。 */
  offline: PlacementEffect | null;
  /** 后端结论推翻了离线预估（在「是否禁止」上不一致）。 */
  overridden: boolean;
}

/** 放置目标的稳定键（后端结论表与覆盖计数共用）。 */
export function placementKey({ provider, executable, cliModel, deviceId }: AliasPlacement): string {
  return JSON.stringify([provider, executable, cliModel, deviceId]);
}

/** 别名在某设备上的放置目标：实际模型按所选思考强度求值（该档位的模型 → 别名默认模型，与后端一致）。 */
export function aliasPlacement(
  { provider, executable, cliModel, efforts }: Pick<AliasView, 'provider' | 'executable' | 'cliModel'> & Partial<Pick<AliasView, 'efforts'>>,
  deviceId: string,
  effort: Effort | null = null,
): AliasPlacement {
  return { provider, executable, cliModel: efforts?.find((item) => item.effort === effort)?.cliModel ?? cliModel, deviceId };
}

/**
 * 以后端为准的放置判定：有后端结论用后端结论，否则用离线预估。
 * 离线预估（本机目标）：第一条命中的已启用规则的效果；没有规则命中 = allow；规则未就绪 = null（与后端一致：厂商不区分
 * 大小写、模型按 glob 匹配、设备按范围匹配）。离线预估与后端结论在「是否禁止」上不一致（需确认视为允许；离线未就绪
 * 不算）即 overridden。后端核对与覆盖上报见 state/placementConfirmFlow · verifyPlacement（按需加载）。
 */
export function judgePlacement(target: AliasPlacement, access: PlacementAccess = null): PlacementJudgement {
  const rules = access?.rules;
  const offline = rules ? (matchPlacementRule(rules, { ...target, model: target.cliModel, local: true })?.effect ?? 'allow') : null;
  const backend = access?.backend?.[placementKey(target)];
  return backend
    ? { effect: backend, source: 'backend', offline, overridden: offline !== null && (offline === 'deny') !== (backend === 'deny') }
    : { effect: offline, source: offline && 'offline', offline, overridden: false };
}

/* ═══════════════════════ 快照查找 ═══════════════════════ */

/** 快照列表按 id 查找（角色 / 别名 / 可执行工具 / 节点共用）；缺失为 null。 */
function byId<T extends { id: string }>(list: readonly T[], id: string): T | null {
  return list.find((item) => item.id === id) ?? null;
}

export function findRoleView(snapshot: AliasSnapshot, role: string): RoleView | null {
  return byId(snapshot.roles, role);
}

/** 角色可用的节点（按 role.nodes 顺序；快照中缺失的节点略去）。 */
function roleNodes(snapshot: AliasSnapshot, role: RoleView): NodeConfigView[] {
  return role.nodes.map((id) => byId(snapshot.nodes, id)).filter((node): node is NodeConfigView => node !== null);
}

/** 别名在角色中的本机设备：第一个同厂商本机节点；没有时取第一个本机节点；都没有 → 本机固定设备 ID。 */
function localDeviceOf(nodes: readonly NodeConfigView[], alias: Pick<AliasView, 'provider'>): string {
  const locals = nodes.filter((node) => node.runner === 'local');
  return (locals.find((node) => node.providers.includes(alias.provider)) ?? locals[0])?.id ?? PLACEMENT_LOCAL_DEVICE;
}

/** 别名在本机的放置目标（按所选思考强度的实际模型；抽屉据此向后端预检核对）；别名缺失时为 null。 */
export function localPlacementOf(snapshot: AliasSnapshot, role: RoleView, aliasId: string, effort: Effort | null = null): AliasPlacement | null {
  const alias = byId(snapshot.aliases, aliasId);
  return alias === null ? null : aliasPlacement(alias, localDeviceOf(roleNodes(snapshot, role), alias), effort);
}

/* ═══════════════════════ 本机锁定 ═══════════════════════ */

export interface LocalLock {
  /** 锁定是否来自安全策略（放置规则禁止，或后端报告的策略锁定原因）；false = 后端配置禁用本机运行。 */
  policy: boolean;
  /** 放置规则判定的来源（后端预检 / 离线预估）；null = 锁定只来自后端报告的本机启用状态（针对整个工具）。 */
  source: PlacementSource | null;
  /** 后端预检推翻了离线预估。 */
  overridden: boolean;
}

/** 别名级放置目标在本机的锁定情况（纯函数）：null = 未锁定。 */
export function localLockOf(snapshot: AliasSnapshot, target: AliasPlacement, access: PlacementAccess = null): LocalLock | null {
  const config = byId(snapshot.executables, target.executable);
  const { effect, source, overridden } = judgePlacement(target, access);
  const denied = effect === 'deny';
  // 放置判定：禁止 → false；允许 / 需确认 → true；无法判定 → null（只看后端报告）
  return isLocallyLocked(null, config, effect && !denied)
    ? { policy: denied || isPolicyLockReason(config?.localDisabledReason), source: denied ? source : null, overridden }
    : null;
}

/** 别名在某个同厂商本机节点上的本机锁定；远端 / 其他厂商的节点为 null。 */
function lockOn(snapshot: AliasSnapshot, alias: AliasView, node: NodeConfigView, access: PlacementAccess, effort: Effort | null): LocalLock | null {
  return node.runner === 'local' && node.providers.includes(alias.provider)
    ? localLockOf(snapshot, aliasPlacement(alias, node.id, effort), access)
    : null;
}

/**
 * 锁定只来自前端离线预估（尚无服务端结论）：工具未被后端配置禁用、放置规则允许后本机即可运行。此时不阻断选择——
 * 选中后向服务端预检核对，服务端判定允许 / 需确认时立即可用；服务端判定禁止时才最终锁定。
 */
function offlineOnly(snapshot: AliasSnapshot, lock: LocalLock, executable: string): boolean {
  const config = byId(snapshot.executables, executable);
  return lock.source === 'offline' && config?.enabled !== false && !isLocallyLocked(null, config, true);
}

function toolName(snapshot: AliasSnapshot, executable: string): string {
  return byId(snapshot.executables, executable)?.display ?? executable;
}

/**
 * 锁定说明的主句（选项置灰原因与抽屉锁定说明共用）：放置规则判定的锁定精确到别名（同一工具的其他别名可能不受影响）；
 * 后端报告的锁定针对整个工具。
 */
function lockText(snapshot: AliasSnapshot, lock: LocalLock, executable: string, aliasId: string): string {
  const tool = toolName(snapshot, executable);
  return lock.policy
    ? `策略锁定：安全策略禁止 ${lock.source === null ? tool : `${tool}（${aliasId}）`} 在本机运行`
    : `本机已禁用 ${tool}`;
}

export function aliasChoices(
  snapshot: AliasSnapshot,
  role: RoleView,
  access: PlacementAccess = null,
  effort: Effort | null = null,
): ChoiceOption[] {
  const nodes = roleNodes(snapshot, role);
  return role.aliases.map((id) => {
    const alias = byId(snapshot.aliases, id);
    if (alias === null) return choice(id, id, '快照中缺少该别名');
    const label = `${id} · ${alias.display}`;
    if (!alias.enabled) return choice(id, label, '别名已禁用（enabled = false）', alias.notes);
    const lock = localLockOf(snapshot, aliasPlacement(alias, localDeviceOf(nodes, alias), effort), access);
    if (lock === null || nodes.some((node) => node.runner !== 'local' && node.agents.includes(alias.executable))) {
      return choice(id, label, null, alias.notes);
    }
    const text = lockText(snapshot, lock, alias.executable, id);
    // 本机被锁定且没有远端节点（任意非本机传输）声明可承载该工具（node.agents）：仅离线预估时仍可选（以服务端预检为准），
    // 服务端判定禁止或后端配置禁用时置灰
    return offlineOnly(snapshot, lock, alias.executable)
      ? choice(id, label, null, `离线预估：${text}；选中后以服务端预检结论为准`)
      : choice(id, label, `${text}，且没有可承载它的远端节点`);
  });
}

export const PENDING_EFFORT_REASON = 'pending：未经实测（MODEL_UNVERIFIED），不可选';

export function effortChoices(snapshot: AliasSnapshot, role: RoleView, aliasId: string): ChoiceOption<Effort>[] {
  const alias = byId(snapshot.aliases, aliasId);
  return sortEfforts(role.efforts).map((effort) => {
    if (alias === null) return choice(effort, effort, '别名不可用');
    const cell = effortCell(alias, effort);
    if (!cell.supported) return choice(effort, effort, '别名无此档（缺档不降级）');
    const label = cell.verified ? `${effort} · ${cell.verified}` : effort;
    if (cell.verified === 'pending') return choice(effort, label, PENDING_EFFORT_REASON);
    const note =
      cell.verified === 'listed'
        ? 'listed：仅见于模型列表，未经 live 实测（放行并告警）'
        : cell.verified === 'live'
          ? `live：已实测${cell.verifiedVia ? `（${cell.verifiedVia}）` : ''}`
          : null;
    return choice(effort, label, null, note);
  });
}

/**
 * 同厂商、且不含别名在其上被锁定的本机节点（逐节点按别名级放置目标判定，实际模型按所选思考强度；不含状态判断）。
 * 仅离线预估禁止的本机节点同样暂不列出，服务端预检判定允许 / 需确认后恢复。
 */
export function vendorNodes(
  snapshot: AliasSnapshot,
  role: RoleView,
  aliasId: string,
  access: PlacementAccess = null,
  effort: Effort | null = null,
): NodeConfigView[] {
  const alias = byId(snapshot.aliases, aliasId);
  return roleNodes(snapshot, role).filter((node) =>
    alias
      ? node.providers.includes(alias.provider) && !lockOn(snapshot, alias, node, access, effort)
      : role.providers.some((vendor) => node.providers.includes(vendor)),
  );
}

/**
 * 抽屉的本机锁定说明：别名在角色的某个同厂商本机节点上被锁定、该节点因此不出现在可选列表时返回提示文案；否则 null。
 * 仅离线预估禁止时说明正以服务端预检核对。
 */
export function localLockNote(
  snapshot: AliasSnapshot,
  role: RoleView,
  aliasId: string,
  access: PlacementAccess = null,
  effort: Effort | null = null,
): string | null {
  const alias = byId(snapshot.aliases, aliasId);
  const nodes = roleNodes(snapshot, role);
  const lock = alias && nodes.map((node) => lockOn(snapshot, alias, node, access, effort)).find(Boolean);
  if (!alias || !lock) return null;
  const text = lockText(snapshot, lock, alias.executable, aliasId);
  const remote = nodes.some((node) => node.runner !== 'local' && node.agents.includes(alias.executable));
  return !remote && offlineOnly(snapshot, lock, alias.executable)
    ? `离线预估：${text}；正在以服务端预检核对，核对前本机节点暂不出现在可选列表。`
    : `${text}，本机节点不会出现在可选列表，只经远端节点运行。`;
}

/** 后端预检推翻前端离线预估时的提示（当前别名在本机的放置）；没有覆盖时返回 null。 */
export function placementOverrideNote(
  snapshot: AliasSnapshot,
  role: RoleView,
  aliasId: string,
  access: PlacementAccess = null,
  effort: Effort | null = null,
): string | null {
  const target = localPlacementOf(snapshot, role, aliasId, effort);
  if (target === null) return null;
  const { effect, overridden } = judgePlacement(target, access);
  if (!overridden) return null;
  const subject = `${toolName(snapshot, target.executable)}（${aliasId}）`;
  const verdict = effect === 'deny' ? `放置规则不允许 ${subject} 在本机运行` : `${subject} 可以在本机运行`;
  return `以服务端预检为准：${verdict}，可选项已按服务端结论更新。`;
}

export function nodeChoices(
  snapshot: AliasSnapshot,
  role: RoleView,
  aliasId: string,
  statuses: readonly NodeStatus[] | null,
  access: PlacementAccess = null,
  effort: Effort | null = null,
): ChoiceOption[] {
  return vendorNodes(snapshot, role, aliasId, access, effort).map((node) => {
    const status = statuses?.find((item) => item.id === node.id) ?? null;
    // 运行方式：本机 = 原生 CLI；远端只显示中立的传输方式（SSH / 局域网 / 扩展通道）
    const base = `${node.display}（${node.runner === 'local' ? '原生 CLI' : transportKindLabel(node.runner)}） · `;
    return !node.enabled || status?.enabled === false
      ? choice(node.id, `${base}未启用`, '节点未启用（enabled = false）')
      : status?.online === false
        ? choice(node.id, `${base}离线`, `离线：${status.detail ?? '设备报告不在线'}，恢复后再选`)
        : status === null || status.online === null
          ? choice(node.id, `${base}未探活`, null, '尚未探活：派发时由后端校验')
          : choice(node.id, `${base}在线`);
  });
}

export function isSelectable<V extends string>(options: readonly ChoiceOption<V>[], value: string): boolean {
  return options.some((option) => option.value === value && !option.disabled);
}

function pick<V extends string>(options: readonly ChoiceOption<V>[], preferred: readonly V[], fallback: V): V {
  return preferred.find((value) => isSelectable(options, value)) ?? options.find((option) => !option.disabled)?.value ?? fallback;
}

export interface DraftInput {
  alias: string;
  effort: Effort;
  node: string;
}

/**
 * 把选择夹回可选范围：当前值 → 角色默认值 → 第一个可选项；都不可选时保留原值（保存按钮置灰）。
 * 放置判定按所选思考强度的实际模型求值（别名按草稿档位，节点按归一化后的档位）。
 */
export function reconcileDraft(
  snapshot: AliasSnapshot,
  role: RoleView,
  draft: DraftInput,
  statuses: readonly NodeStatus[] | null,
  access: PlacementAccess = null,
): PreviewSelection {
  const alias = pick(aliasChoices(snapshot, role, access, draft.effort), [draft.alias, role.default.alias], draft.alias);
  const effort = pick(effortChoices(snapshot, role, alias), [draft.effort, role.default.effort], draft.effort);
  const nodes = nodeChoices(snapshot, role, alias, statuses, access, effort);
  const node = pick(nodes, [draft.node, role.default.node], nodes[0]?.value ?? draft.node);
  return { role: role.id, alias, effort, node };
}

/** 抽屉的初始草稿：已有 pin 的字段取 pin，其余取角色默认值。 */
export function initialDraft(
  snapshot: AliasSnapshot,
  role: RoleView,
  pin: RolePin | null | undefined,
  statuses: readonly NodeStatus[] | null,
  access: PlacementAccess = null,
): PreviewSelection {
  return reconcileDraft(
    snapshot,
    role,
    {
      alias: pin?.alias ?? role.default.alias,
      effort: pin?.effort ?? role.default.effort,
      node: pin?.node ?? role.default.node,
    },
    statuses,
    access,
  );
}

export function samePin(pin: RolePin | null | undefined, selection: PreviewSelection): boolean {
  return pin != null && pin.alias === selection.alias && pin.effort === selection.effort && pin.node === selection.node;
}

export function pinsWith(pins: RoutePins, selection: PreviewSelection): RoutePins {
  const next: RoutePins = { ...pins };
  next[selection.role] = { alias: selection.alias, effort: selection.effort, node: selection.node };
  return next;
}

export function pinsWithout(pins: RoutePins, role: PreviewSelection['role']): RoutePins {
  const next: RoutePins = { ...pins };
  delete next[role];
  return next;
}
