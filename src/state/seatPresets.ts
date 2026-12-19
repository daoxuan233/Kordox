/**
 * 协作方案预设（FE-N2 · FE-N5）：根据席位库存（设备 × 可执行程序，state/seatInventory）与别名快照动态生成
 * 「全 Claude / 全 Codex / 全 Gemini / 混搭 / 自定义」五个方案，供「角色与席位」页与新手引导复用。
 *
 * - 工具系列识别完全来自数据：别名快照中声明单一厂商的可执行程序（或该程序全部模型别名都属于该厂商）归入对应系列，
 *   另以常见命令名兜底；不内置任何「某系列只能担任某槽位」的路由限制——六个槽位对所有系列一视同仁。
 * - 系列方案：选该系列中已探活设备最多的可执行程序，六个槽位都由它担任；主席位取第一台可用设备（已探活优先，
 *   本机在前），其余可用设备依次作为备选（至多 2 个，单槽位总数不超过后端上限 4）。模型别名取该程序第一个已启用的别名，
 *   思考强度按槽位偏好（中控 / 验证「中」，其余「高」）在别名支持且未待实测的档位中就近选择。
 * - 混搭：至少两个系列可用时，按「规划 ≠ 审查、执行 ≠ 验证」轮换分配（可用设备多的系列优先担任主要槽位）。
 * - 缺工具时方案显式置灰，并给出自然中文原因（未接入 / 没有可运行的设备及其原因 / 没有已启用的模型别名）；
 *   设备尚无探测记录时不阻止选择，只提示「将在运行时确认」。
 * - 「自定义」始终可选：不改动现有配置，由用户逐个槽位指定。
 */

import { EFFORTS, type AliasView, type Effort, type ExecutableView, type ExecutionSeat, type SlotSeats, type WorkflowSlot } from '../ipc/types';
import { seatDeviceOptions, type SeatDeviceOption, type SeatInventory } from './seatInventory';
import { MAX_SEATS_PER_SLOT, SLOT_ORDER, planFromSlots, plansEqual, type SlotSeatPlan } from './slotSeats';

/** 槽位展示名（与 workflowModel · ROLE_SLOT_LABEL 保持一致；避免 state 层反向依赖 canvas 分包，FA-13）。 */
const PRESET_SLOT_LABEL: Readonly<Record<WorkflowSlot, string>> = {
  controller: '中控',
  planner: '规划',
  reviewer: '审查',
  synthesizer: '综合',
  executor: '执行',
  verifier: '验证',
};

const KNOWN_DRIVER_LABEL: Readonly<Record<string, string>> = {
  agy: 'Gemini（agy）',
  codex: 'Codex',
  claude: 'Claude',
};

function presetDriverLabel(executableId: string): string {
  return KNOWN_DRIVER_LABEL[executableId] ?? executableId;
}

export type SeatFamilyId = 'claude' | 'codex' | 'gemini';
export type SeatPresetId = SeatFamilyId | 'mixed' | 'custom';

export interface SeatFamilySpec {
  id: SeatFamilyId;
  /** 系列名（方案标题「全 <名称>」）。 */
  name: string;
  /** 别名快照中的厂商标识。 */
  provider: string;
  /** 常见命令名（别名快照未声明厂商时的兜底识别）。 */
  executables: readonly string[];
}

export const SEAT_FAMILIES: readonly SeatFamilySpec[] = [
  { id: 'claude', name: 'Claude', provider: 'anthropic', executables: ['claude'] },
  { id: 'codex', name: 'Codex', provider: 'openai', executables: ['codex'] },
  { id: 'gemini', name: 'Gemini', provider: 'google', executables: ['gemini', 'agy'] },
];

export const SEAT_PRESET_ORDER: readonly SeatPresetId[] = ['claude', 'codex', 'gemini', 'mixed', 'custom'];

/** 系列方案中每个槽位的备选席位上限（主席位 + 2 个备选）。 */
export const PRESET_MAX_FALLBACKS = Math.min(2, MAX_SEATS_PER_SLOT - 1);

/** 各槽位偏好的思考强度（只是偏好：别名不支持时就近选择）。 */
export const SLOT_PREFERRED_EFFORT: Readonly<Record<WorkflowSlot, Effort>> = {
  controller: 'medium',
  planner: 'high',
  reviewer: 'high',
  synthesizer: 'high',
  executor: 'high',
  verifier: 'medium',
};

/** 混搭轮换：可用系列（按可用设备数排序）中的序号，对系列数取模——规划 ≠ 审查、执行 ≠ 验证。 */
const MIXED_ROTATION: Readonly<Record<WorkflowSlot, number>> = {
  controller: 0,
  planner: 0,
  reviewer: 1,
  synthesizer: 0,
  executor: 2,
  verifier: 1,
};

export interface SeatPreset {
  id: SeatPresetId;
  /** 方案标题：「全 Claude」「混搭」「自定义」。 */
  title: string;
  /** 一句话说明（可用时为分配概况，置灰时为原因）。 */
  description: string;
  available: boolean;
  /** 置灰原因（自然中文）；可用时为 null。 */
  reason: string | null;
  /** 可用但需要留意的提示（如设备尚未探测）。 */
  note: string | null;
  /** 方案的槽位席位（6 个槽位都有席位）；「自定义」与置灰的方案为 null。 */
  slots: SlotSeats[] | null;
}

export interface SeatPresetSources {
  inventory: SeatInventory;
  /** 别名快照中的模型别名；null = 尚未读取。 */
  aliases: readonly AliasView[] | null;
  /** 别名快照中的可执行程序（只用其厂商声明识别工具系列）。 */
  executables?: readonly Pick<ExecutableView, 'id' | 'enabled' | 'supportsProviders'>[] | null;
}

/* ───────────────────────── 思考强度 ───────────────────────── */

/** 别名可用的思考强度：优先未待实测的档位；别名未列出档位时全部可选。 */
export function presetEfforts(alias: Pick<AliasView, 'efforts'>): Effort[] {
  if (alias.efforts.length === 0) return [...EFFORTS];
  const settled = alias.efforts.filter((item) => item.verified !== 'pending').map((item) => item.effort);
  const pool = settled.length > 0 ? settled : alias.efforts.map((item) => item.effort);
  return EFFORTS.filter((effort) => pool.includes(effort));
}

/** 在可用档位中就近选择偏好档位（距离相同时取较高档）。 */
export function pickEffort(alias: Pick<AliasView, 'efforts'>, preferred: Effort): Effort {
  const options = presetEfforts(alias);
  if (options.includes(preferred)) return preferred;
  const want = EFFORTS.indexOf(preferred);
  let best = options[0] ?? preferred;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const effort of options) {
    const at = EFFORTS.indexOf(effort);
    const distance = Math.abs(at - want);
    if (distance < bestDistance || (distance === bestDistance && at > EFFORTS.indexOf(best))) {
      best = effort;
      bestDistance = distance;
    }
  }
  return best;
}

/* ───────────────────────── 系列识别 ───────────────────────── */

interface FamilyCandidate {
  executableId: string;
  label: string;
  aliases: AliasView[];
  options: SeatDeviceOption[];
  /** 已探活设备（库存顺序）。 */
  ready: SeatDeviceOption[];
  /** 可作为席位的设备：有已探活设备时只用它们，否则用暂无定论 / 探测出错的设备。 */
  usable: SeatDeviceOption[];
}

export interface FamilyResolution {
  family: SeatFamilySpec;
  /** 选中的可执行程序（不可用时为 null）。 */
  candidate: FamilyCandidate | null;
  /** 不可用原因（可用时为 null）。 */
  reason: string | null;
  /** 可用但设备尚无定论时的提示。 */
  note: string | null;
}

/** 已知的全部可执行程序 ID（库存 · 别名快照），用于识别系列。 */
function knownExecutables(sources: SeatPresetSources): string[] {
  const ids = new Set<string>();
  for (const row of sources.inventory.cli ?? []) ids.add(row.executable);
  for (const device of sources.inventory.devices) for (const id of device.executors?.keys() ?? []) ids.add(id);
  for (const exe of sources.executables ?? []) ids.add(exe.id);
  for (const alias of sources.aliases ?? []) ids.add(alias.executable);
  return [...ids].filter((id) => id !== '');
}

/** 某可执行程序是否属于该系列：声明了唯一厂商 = 系列厂商；未声明时看其模型别名；都没有时按常见命令名兜底。 */
function belongsTo(family: SeatFamilySpec, executableId: string, sources: SeatPresetSources): boolean {
  const declared = sources.executables?.find((exe) => exe.id === executableId)?.supportsProviders ?? [];
  if (declared.length > 0) return declared.length === 1 && declared[0].toLowerCase() === family.provider;
  const providers = new Set((sources.aliases ?? []).filter((alias) => alias.executable === executableId).map((alias) => alias.provider.toLowerCase()));
  if (providers.size > 0) return providers.size === 1 && providers.has(family.provider);
  return family.executables.includes(executableId);
}

function evaluate(executableId: string, sources: SeatPresetSources): FamilyCandidate {
  const label = presetDriverLabel(executableId);
  const aliases = (sources.aliases ?? []).filter((alias) => alias.enabled && alias.executable === executableId);
  const options = seatDeviceOptions(sources.inventory, executableId, label);
  const ready = options.filter((option) => option.support.state === 'ready');
  const selectable = options.filter((option) => option.support.selectable);
  return { executableId, label, aliases, options, ready, usable: ready.length > 0 ? ready : selectable };
}

/** 没有设备能运行某程序时的原因：「没有设备能运行 Claude：本机（未检测到此程序）、node-b（设备离线）」。 */
function blockedReason(label: string, options: readonly SeatDeviceOption[]): string {
  if (options.length === 0) return `没有可运行 ${label} 的设备`;
  if (options.every((option) => option.support.state === 'missing')) return `所有设备都未检测到 ${label}`;
  const shown = options.slice(0, 3).map((option) => `${option.deviceLabel}（${option.support.reason}）`);
  const more = options.length > shown.length ? ` 等 ${options.length} 台` : '';
  return `没有设备能运行 ${label}：${shown.join('、')}${more}`;
}

/** 解析一个工具系列：选可用设备最多的可执行程序；都不可用时给出最贴近的原因。 */
export function resolveFamily(family: SeatFamilySpec, sources: SeatPresetSources): FamilyResolution {
  const ids = knownExecutables(sources).filter((id) => belongsTo(family, id, sources));
  // 常见命令名排在前面（同等条件下优先）
  ids.sort((a, b) => rank(family, a) - rank(family, b));
  if (ids.length === 0) {
    return { family, candidate: null, reason: `尚未接入 ${family.name} 系列的命令行工具`, note: null };
  }
  const evaluated = ids.map((id) => evaluate(id, sources));
  const usable = evaluated
    .filter((item) => item.aliases.length > 0 && item.usable.length > 0)
    .sort((a, b) => b.ready.length - a.ready.length);
  const best = usable[0];
  if (best) {
    const note =
      best.ready.length === 0 ? `尚未探测到可运行 ${best.label} 的设备，是否可用将在运行时确认` : null;
    return { family, candidate: best, reason: null, note };
  }
  if (sources.aliases === null) {
    return { family, candidate: null, reason: '模型别名尚未读取，暂时无法生成方案', note: null };
  }
  // 最贴近的候选：先看设备，再看别名
  const first = evaluated[0];
  const reason =
    first.usable.length === 0 ? blockedReason(first.label, first.options) : `${first.label} 没有已启用的模型别名`;
  return { family, candidate: null, reason, note: null };
}

function rank(family: SeatFamilySpec, executableId: string): number {
  const at = family.executables.indexOf(executableId);
  return at < 0 ? family.executables.length : at;
}

/* ───────────────────────── 方案 ───────────────────────── */

function candidateSeats(candidate: FamilyCandidate, slot: WorkflowSlot): ExecutionSeat[] {
  const alias = candidate.aliases[0];
  const effort = pickEffort(alias, SLOT_PREFERRED_EFFORT[slot]);
  return candidate.usable.slice(0, 1 + PRESET_MAX_FALLBACKS).map((option) => ({
    executableId: candidate.executableId,
    aliasId: alias.id,
    effort,
    deviceId: option.id,
  }));
}

function deviceSpread(candidate: FamilyCandidate): string {
  const [primary, ...rest] = candidate.usable.slice(0, 1 + PRESET_MAX_FALLBACKS);
  const head = `主席位 ${primary.deviceLabel}`;
  return rest.length > 0 ? `${head} · 备选 ${rest.map((option) => option.deviceLabel).join('、')}` : head;
}

function familyPreset(resolution: FamilyResolution): SeatPreset {
  const title = `全 ${resolution.family.name}`;
  const candidate = resolution.candidate;
  if (!candidate) {
    return { id: resolution.family.id, title, description: resolution.reason ?? '', available: false, reason: resolution.reason, note: null, slots: null };
  }
  return {
    id: resolution.family.id,
    title,
    description: `6 个槽位都由 ${candidate.label} 担任 · ${deviceSpread(candidate)}`,
    available: true,
    reason: null,
    note: resolution.note,
    slots: SLOT_ORDER.map((slot) => ({ slot, seats: candidateSeats(candidate, slot) })),
  };
}

function mixedPreset(resolutions: readonly FamilyResolution[]): SeatPreset {
  const ready = resolutions
    .filter((item): item is FamilyResolution & { candidate: FamilyCandidate } => item.candidate !== null)
    .map((item, order) => ({ item, order }))
    .sort((a, b) => b.item.candidate.ready.length - a.item.candidate.ready.length || a.order - b.order)
    .map(({ item }) => item);
  if (ready.length < 2) {
    const reason =
      ready.length === 1
        ? `混搭至少需要两个可用的工具系列，目前只有 ${ready[0].family.name} 可用`
        : '混搭至少需要两个可用的工具系列，目前没有可用的工具系列';
    return { id: 'mixed', title: '混搭', description: reason, available: false, reason, note: null, slots: null };
  }
  const pick = (slot: WorkflowSlot) => ready[MIXED_ROTATION[slot] % ready.length];
  const groups = new Map<string, string[]>();
  for (const slot of SLOT_ORDER) {
    const name = pick(slot).family.name;
    groups.set(name, [...(groups.get(name) ?? []), PRESET_SLOT_LABEL[slot]]);
  }
  const notes = ready.flatMap((item) => (item.note ? [item.note] : []));
  return {
    id: 'mixed',
    title: '混搭',
    description: [...groups].map(([name, slots]) => `${slots.join('、')} → ${name}`).join('；'),
    available: true,
    reason: null,
    note: notes.length > 0 ? notes.join('；') : null,
    slots: SLOT_ORDER.map((slot) => ({ slot, seats: candidateSeats(pick(slot).candidate, slot) })),
  };
}

const CUSTOM_PRESET: SeatPreset = {
  id: 'custom',
  title: '自定义',
  description: '逐个槽位指定主席位与备选席位；不改动现有配置',
  available: true,
  reason: null,
  note: null,
  slots: null,
};

/** 生成五个方案（顺序固定：全 Claude / 全 Codex / 全 Gemini / 混搭 / 自定义）。 */
export function buildSeatPresets(sources: SeatPresetSources): SeatPreset[] {
  const resolutions = SEAT_FAMILIES.map((family) => resolveFamily(family, sources));
  return [...resolutions.map(familyPreset), mixedPreset(resolutions), CUSTOM_PRESET];
}

/** 方案对应的完整 6 槽位计划（「自定义」与置灰方案为 null）。 */
export function presetPlan(preset: SeatPreset): SlotSeatPlan | null {
  return preset.available && preset.slots ? planFromSlots(preset.slots) : null;
}

/** 当前计划与哪个可用方案完全一致；都不一致时为「自定义」。 */
export function matchSeatPreset(plan: SlotSeatPlan, presets: readonly SeatPreset[]): SeatPresetId {
  for (const preset of presets) {
    const target = presetPlan(preset);
    if (target && plansEqual(plan, target)) return preset.id;
  }
  return 'custom';
}
