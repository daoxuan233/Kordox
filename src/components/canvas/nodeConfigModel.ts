/**
 * 节点配置抽屉的纯函数（M2-FE-05 · m2-plan §3.5「节点配置抽屉」· §0.4 U-01 · §1.7 route pins）。
 *
 * - 别名：角色允许的别名，显示「alias · display」；禁用 / 快照缺失的别名置灰并说明原因；
 *   U-01：anthropic 别名若走本机可执行（如 opus-via-agy）一律锁定。
 * - Effort：角色允许的全部档位；别名不提供的档位、`verified === 'pending'` 的档位置灰并说明原因（缺档不降级）。
 * - 节点：只列**同厂商**节点（node.providers 含别名的 provider）；anthropic 角色 / 别名永远不列 runner = local 的节点
 *   （Claude 的节点列表绝不含 local-win，不论快照如何配置）；未启用 / 离线（node_status.online = false）的节点置灰。
 * - 选择归一化：切换别名后 effort / 节点依次回落到「当前值 → 角色默认值 → 第一个可选项」，不静默选中置灰项。
 * 本文件无 IO、无颜色字面量。
 */

import type {
  AliasSnapshot,
  AliasView,
  Effort,
  NodeConfigView,
  NodeStatus,
  RolePin,
  RoleView,
  RoutePins,
} from '../../ipc/types';
import { effortCell, sortEfforts, type PreviewSelection } from '../../state/aliases';

export interface ChoiceOption<V extends string = string> {
  value: V;
  label: string;
  disabled: boolean;
  /** 置灰原因（disabled 时必有）。 */
  reason: string | null;
  /** 可选项的补充说明（例如 listed 档位、尚未探活的节点）。 */
  note: string | null;
}

export function findRoleView(snapshot: AliasSnapshot, role: string): RoleView | null {
  return snapshot.roles.find((item) => item.id === role) ?? null;
}

function findAlias(snapshot: AliasSnapshot, id: string): AliasView | null {
  return snapshot.aliases.find((item) => item.id === id) ?? null;
}

/** anthropic 别名经本机可执行运行（本机 Claude 通道，U-01 锁定）。 */
function isLocalAnthropicAlias(snapshot: AliasSnapshot, alias: AliasView): boolean {
  if (alias.provider !== 'anthropic') return false;
  const executable = snapshot.executables.find((item) => item.id === alias.executable) ?? null;
  return executable === null || (executable.localEnabled && executable.bridgeAgent === null);
}

export function aliasChoices(snapshot: AliasSnapshot, role: RoleView): ChoiceOption[] {
  return role.aliases.map((id): ChoiceOption => {
    const alias = findAlias(snapshot, id);
    if (alias === null) return { value: id, label: id, disabled: true, reason: '快照中缺少该别名', note: null };
    const label = `${id} · ${alias.display}`;
    if (!alias.enabled) return { value: id, label, disabled: true, reason: '该别名已禁用（enabled = false）', note: alias.notes };
    if (isLocalAnthropicAlias(snapshot, alias)) {
      return { value: id, label, disabled: true, reason: '策略锁定：本机 Claude 通道已禁用，只经远端节点运行', note: null };
    }
    return { value: id, label, disabled: false, reason: null, note: alias.notes };
  });
}

export const PENDING_EFFORT_REASON = 'pending：该档位尚未经实测验证（MODEL_UNVERIFIED），不可选';

export function effortChoices(snapshot: AliasSnapshot, role: RoleView, aliasId: string): ChoiceOption<Effort>[] {
  const alias = findAlias(snapshot, aliasId);
  return sortEfforts(role.efforts).map((effort): ChoiceOption<Effort> => {
    if (alias === null) return { value: effort, label: effort, disabled: true, reason: '别名不可用', note: null };
    const cell = effortCell(alias, effort);
    if (!cell.supported) {
      return { value: effort, label: effort, disabled: true, reason: '该别名不提供此档（缺档不降级）', note: null };
    }
    const label = cell.verified ? `${effort} · ${cell.verified}` : effort;
    if (cell.verified === 'pending') return { value: effort, label, disabled: true, reason: PENDING_EFFORT_REASON, note: null };
    const note =
      cell.verified === 'listed'
        ? 'listed：仅出现在模型列表、未经 live 实测（按 resolve 规则放行并告警）'
        : cell.verified === 'live'
          ? `live：已实测${cell.verifiedVia ? `（${cell.verifiedVia}）` : ''}`
          : null;
    return { value: effort, label, disabled: false, reason: null, note };
  });
}

function runnerWord(node: NodeConfigView): string {
  return node.runner === 'mac-bridge' ? 'mac-bridge' : '原生 CLI';
}

/** 同厂商且不违反 U-01 的节点（不含状态判断）。 */
export function vendorNodes(snapshot: AliasSnapshot, role: RoleView, aliasId: string): NodeConfigView[] {
  const alias = findAlias(snapshot, aliasId);
  const vendors = alias ? [alias.provider] : role.providers;
  const anthropic = vendors.includes('anthropic') || role.providers.includes('anthropic');
  return role.nodes
    .map((id) => snapshot.nodes.find((node) => node.id === id) ?? null)
    .filter((node): node is NodeConfigView => node !== null)
    .filter((node) => !(anthropic && node.runner === 'local'))
    .filter((node) => vendors.some((vendor) => node.providers.includes(vendor)));
}

export function nodeChoices(
  snapshot: AliasSnapshot,
  role: RoleView,
  aliasId: string,
  statuses: readonly NodeStatus[] | null,
): ChoiceOption[] {
  return vendorNodes(snapshot, role, aliasId).map((node): ChoiceOption => {
    const status = statuses?.find((item) => item.id === node.id) ?? null;
    const base = `${node.display}（${runnerWord(node)}）`;
    if (!node.enabled || status?.enabled === false) {
      return { value: node.id, label: `${base} · 未启用`, disabled: true, reason: '节点未启用（enabled = false）', note: null };
    }
    if (status?.online === false) {
      return {
        value: node.id,
        label: `${base} · 离线`,
        disabled: true,
        reason: `离线：${status.detail ?? '设备状态报告该节点不在线'}，恢复在线后再选择`,
        note: null,
      };
    }
    if (status === null || status.online === null) {
      return { value: node.id, label: `${base} · 未探活`, disabled: false, reason: null, note: '尚未探活：派发时由后端再次校验在线状态' };
    }
    return { value: node.id, label: `${base} · 在线`, disabled: false, reason: null, note: null };
  });
}

export function isSelectable<V extends string>(options: readonly ChoiceOption<V>[], value: string): boolean {
  return options.some((option) => option.value === value && !option.disabled);
}

function pick<V extends string>(options: readonly ChoiceOption<V>[], preferred: readonly string[], fallback: V): V {
  for (const value of preferred) {
    const hit = options.find((option) => option.value === value && !option.disabled);
    if (hit) return hit.value;
  }
  return options.find((option) => !option.disabled)?.value ?? fallback;
}

export interface DraftInput {
  alias: string;
  effort: Effort;
  node: string;
}

/** 把选择夹回可选范围：当前值 → 角色默认值 → 第一个可选项；都不可选时保留原值（保存按钮置灰）。 */
export function reconcileDraft(
  snapshot: AliasSnapshot,
  role: RoleView,
  draft: DraftInput,
  statuses: readonly NodeStatus[] | null,
): PreviewSelection {
  const alias = pick(aliasChoices(snapshot, role), [draft.alias, role.default.alias], draft.alias);
  const effort = pick(effortChoices(snapshot, role, alias), [draft.effort, role.default.effort], draft.effort);
  const nodes = nodeChoices(snapshot, role, alias, statuses);
  const node = pick(nodes, [draft.node, role.default.node], nodes[0]?.value ?? draft.node);
  return { role: role.id, alias, effort, node };
}

/** 抽屉的初始草稿：已有 pin 的字段取 pin，其余取角色默认值。 */
export function initialDraft(
  snapshot: AliasSnapshot,
  role: RoleView,
  pin: RolePin | null | undefined,
  statuses: readonly NodeStatus[] | null,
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
