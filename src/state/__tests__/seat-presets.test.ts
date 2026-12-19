/**
 * FE-N2 · 协作方案预设（state/seatPresets）与槽位席位状态（state/slotSeats）的纯函数 / store 单测：
 * - 4 台设备中 3 台装有 claude（本机未装、另装 codex）时「全 Claude / 全 Codex / 全 Gemini / 混搭 / 自定义」的生成；
 * - 缺工具的方案置灰并给出中文原因（未接入 / 所有设备未检测到 / 设备离线 / 没有已启用的别名 / 别名未读取）；
 * - 系列识别完全由数据驱动（别名快照的厂商声明），不内置任何「某系列只能担任某槽位」的限制；
 * - 两段确认（同一 requestId 携带 confirm 重发）、CAS 冲突（记录版本并重读）与全量替换的提交载荷。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AliasView, CliStatus, DeviceView, ExecutableView, NodeStatus, SlotSeatsView } from '../../ipc/types';
import { SEAT_LOCAL_DEVICE, buildSeatInventory } from '../seatInventory';
import {
  PRESET_MAX_FALLBACKS,
  SEAT_PRESET_ORDER,
  buildSeatPresets,
  matchSeatPreset,
  pickEffort,
  presetEfforts,
  presetPlan,
  type SeatPreset,
} from '../seatPresets';
import {
  MAX_SEATS_PER_SLOT,
  SLOT_ORDER,
  emptySlotSeatPlan,
  planFromSlots,
  planToSlots,
  readSlotSeatsConflict,
  resetSlotSeatsStore,
  useSlotSeatsStore,
} from '../slotSeats';

const ipcMock = vi.hoisted(() => ({
  slotSeatsGet: vi.fn(),
  slotSeatsSet: vi.fn(),
}));
vi.mock('../../ipc/client', () => ({ ipc: ipcMock }));

/* ───────────────────────── fixtures ───────────────────────── */

function cliRow(executable: string, patch: Partial<CliStatus> = {}): CliStatus {
  return {
    executable, display: executable, resolvedPath: null, programKind: null, version: null, state: 'ready', proxyEnv: 'n/a',
    apiKeyEnvMasked: [], runningSpans: 0, lastProbeAt: null, detail: null, localEnabled: true, disabledReason: null, ...patch,
  };
}

function deviceView(id: string, displayName: string, drivers: readonly string[], patch: Partial<DeviceView> = {}): DeviceView {
  return {
    id, displayName, os: 'macos', arch: 'aarch64', transportKind: 'lan', endpoint: { kind: 'lan', address: `${id}.local:49210` },
    pubkey: null, enabled: true, lastSeenAt: 1,
    executors: drivers.map((driverId) => ({
      driverId, resolvedPath: `/usr/local/bin/${driverId}`, version: '1.0.0', models: [], providers: [], lastProbedAt: 1,
    })),
    ...patch,
  };
}

function nodeRow(id: string, patch: Partial<NodeStatus> = {}): NodeStatus {
  return {
    id, display: id, runner: 'lan', enabled: true, online: true, agents: [], providers: [], runningSpans: 0, lastProbeAt: null,
    detail: null, ...patch,
  };
}

function alias(id: string, executable: string, provider: string, patch: Partial<AliasView> = {}): AliasView {
  return { id, display: id, provider, executable, enabled: true, cliModel: null, efforts: [], notes: null, ...patch };
}

function exe(id: string, providers: string[]): Pick<ExecutableView, 'id' | 'enabled' | 'supportsProviders'> {
  return { id, enabled: true, supportsProviders: providers };
}

const LOCAL_VIEW: DeviceView = {
  ...deviceView(SEAT_LOCAL_DEVICE, 'Local', []), transportKind: 'local', endpoint: { kind: 'local' }, lastSeenAt: null,
};

/** 4 台设备：本机未装 claude（装有 codex），node-a / node-b / node-c 均装有 claude，node-a 另装 codex。 */
const CLI = [cliRow('claude', { state: 'missing' }), cliRow('codex', { version: '0.171.0' })];
const DEVICES = [
  LOCAL_VIEW,
  deviceView('dev-lan-1', 'node-a', ['claude', 'codex']),
  deviceView('dev-lan-2', 'node-b', ['claude']),
  deviceView('dev-ssh-3', 'node-c', ['claude'], { transportKind: 'ssh' }),
];
const NODES = [nodeRow('dev-lan-1'), nodeRow('dev-lan-2'), nodeRow('dev-ssh-3', { runner: 'ssh' })];
const INVENTORY = buildSeatInventory({ cli: CLI, devices: DEVICES, nodes: NODES });

const SONNET = alias('sonnet', 'claude', 'anthropic', {
  efforts: [
    { effort: 'medium', cliModel: null, verified: 'live', verifiedAt: null, verifiedVia: null },
    { effort: 'high', cliModel: null, verified: 'live', verifiedAt: null, verifiedVia: null },
    { effort: 'max', cliModel: null, verified: 'pending', verifiedAt: null, verifiedVia: null },
  ],
});
const GPT = alias('gpt', 'codex', 'openai');
const ALIASES = [SONNET, GPT];
const EXECUTABLES = [exe('claude', ['anthropic']), exe('codex', ['openai'])];

function presetsOf(sources: Partial<Parameters<typeof buildSeatPresets>[0]> = {}): Record<string, SeatPreset> {
  const list = buildSeatPresets({ inventory: INVENTORY, aliases: ALIASES, executables: EXECUTABLES, ...sources });
  return Object.fromEntries(list.map((preset) => [preset.id, preset]));
}

/* ───────────────────────── 预设 ───────────────────────── */

describe('seatPresets · 按设备 × 工具库存生成方案', () => {
  it('顺序固定：全 Claude / 全 Codex / 全 Gemini / 混搭 / 自定义；「自定义」始终可选且不带席位', () => {
    const list = buildSeatPresets({ inventory: INVENTORY, aliases: ALIASES, executables: EXECUTABLES });
    expect(list.map((preset) => preset.id)).toEqual([...SEAT_PRESET_ORDER]);
    expect(list.map((preset) => preset.title)).toEqual(['全 Claude', '全 Codex', '全 Gemini', '混搭', '自定义']);
    const custom = list[4];
    expect(custom).toMatchObject({ available: true, reason: null, slots: null });
    expect(presetPlan(custom)).toBeNull();
  });

  it('全 Claude：6 个槽位都由 Claude 担任；主席位取第一台已探活设备 node-a，其余已探活设备依次备选；思考强度按槽位偏好', () => {
    const claude = presetsOf().claude;
    expect(claude.available).toBe(true);
    expect(claude.reason).toBeNull();
    expect(claude.note).toBeNull();
    expect(claude.description).toBe('6 个槽位都由 Claude 担任 · 主席位 node-a · 备选 node-b、node-c');
    const plan = presetPlan(claude);
    expect(plan).not.toBeNull();
    // 没有任何「某系列只能担任某槽位」的限制：六个槽位（含执行、验证）都可以由 Claude 担任
    for (const slot of SLOT_ORDER) {
      expect(plan?.[slot].map((seat) => [seat.executableId, seat.aliasId, seat.deviceId])).toEqual([
        ['claude', 'sonnet', 'dev-lan-1'],
        ['claude', 'sonnet', 'dev-lan-2'],
        ['claude', 'sonnet', 'dev-ssh-3'],
      ]);
      expect(plan?.[slot].length).toBeLessThanOrEqual(1 + PRESET_MAX_FALLBACKS);
      expect(plan?.[slot].length).toBeLessThanOrEqual(MAX_SEATS_PER_SLOT);
    }
    expect(plan?.controller[0].effort).toBe('medium');
    expect(plan?.planner[0].effort).toBe('high');
    expect(plan?.executor[0].effort).toBe('high');
    expect(plan?.verifier[0].effort).toBe('medium');
  });

  it('全 Codex：本机已探活在前（主席位本机、备选 node-a）；别名未列出档位时全部可选', () => {
    const codex = presetsOf().codex;
    expect(codex.available).toBe(true);
    expect(codex.description).toBe('6 个槽位都由 Codex 担任 · 主席位 本机 · 备选 node-a');
    expect(presetPlan(codex)?.executor).toEqual([
      { executableId: 'codex', aliasId: 'gpt', effort: 'high', deviceId: SEAT_LOCAL_DEVICE },
      { executableId: 'codex', aliasId: 'gpt', effort: 'high', deviceId: 'dev-lan-1' },
    ]);
  });

  it('缺工具的方案置灰并说明原因：未接入 Gemini 系列；混搭按「规划 ≠ 审查、执行 ≠ 验证」轮换（可用设备多的系列优先）', () => {
    const presets = presetsOf();
    expect(presets.gemini).toMatchObject({
      available: false,
      reason: '尚未接入 Gemini 系列的命令行工具',
      description: '尚未接入 Gemini 系列的命令行工具',
      slots: null,
    });
    const mixed = presets.mixed;
    expect(mixed.available).toBe(true);
    expect(mixed.description).toBe('中控、规划、综合、执行 → Claude；审查、验证 → Codex');
    const plan = presetPlan(mixed);
    expect(SLOT_ORDER.map((slot) => plan?.[slot][0].executableId)).toEqual(['claude', 'claude', 'codex', 'claude', 'claude', 'codex']);
    expect(plan?.planner[0].executableId).not.toBe(plan?.reviewer[0].executableId);
    expect(plan?.executor[0].executableId).not.toBe(plan?.verifier[0].executableId);
  });

  it('所有设备都未检测到 / 设备离线 / 没有已启用的别名 / 别名尚未读取：分别给出中文原因', () => {
    const missing = buildSeatInventory({ cli: CLI, devices: [LOCAL_VIEW, deviceView('dev-lan-2', 'node-b', ['codex'])] });
    expect(presetsOf({ inventory: missing }).claude).toMatchObject({ available: false, reason: '所有设备都未检测到 Claude' });

    const offline = buildSeatInventory({
      cli: CLI,
      devices: [LOCAL_VIEW, deviceView('dev-lan-2', 'node-b', ['claude'])],
      nodes: [nodeRow('dev-lan-2', { online: false })],
    });
    expect(presetsOf({ inventory: offline }).claude.reason).toBe('没有设备能运行 Claude：本机（未检测到此程序）、node-b（设备离线）');

    const disabled = presetsOf({ aliases: [{ ...SONNET, enabled: false }, GPT] });
    expect(disabled.claude).toMatchObject({ available: false, reason: 'Claude 没有已启用的模型别名' });
    // 只剩一个可用系列：混搭置灰
    expect(disabled.mixed).toMatchObject({ available: false, reason: '混搭至少需要两个可用的工具系列，目前只有 Codex 可用' });

    const unread = presetsOf({ aliases: null, executables: null });
    expect(unread.claude).toMatchObject({ available: false, reason: '模型别名尚未读取，暂时无法生成方案' });
    expect(unread.codex.available).toBe(false);
    expect(unread.mixed.reason).toBe('混搭至少需要两个可用的工具系列，目前没有可用的工具系列');
    expect(unread.custom.available).toBe(true);
  });

  it('系列识别由数据驱动：按别名快照中声明的唯一厂商归类（多厂商工具不归入任何系列），常见命令名只作兜底', () => {
    const inventory = buildSeatInventory({ cli: [cliRow('acme-gem'), cliRow('omni'), cliRow('agy', { state: 'missing' })] });
    const presets = presetsOf({
      inventory,
      aliases: [alias('gem-pro', 'acme-gem', 'google'), alias('omni-1', 'omni', 'google')],
      executables: [exe('acme-gem', ['google']), exe('omni', ['google', 'anthropic'])],
    });
    expect(presets.gemini.available).toBe(true);
    expect(presetPlan(presets.gemini)?.controller[0]).toMatchObject({ executableId: 'acme-gem', aliasId: 'gem-pro' });
    // omni 声明了多个厂商：不会被当作 Claude 或 Gemini 系列
    expect(presets.claude.reason).toBe('尚未接入 Claude 系列的命令行工具');
  });

  it('设备尚无探测记录时不阻止选择：方案可用，但提示将在运行时确认', () => {
    const unknown = buildSeatInventory({});
    const claude = presetsOf({ inventory: unknown }).claude;
    expect(claude.available).toBe(true);
    expect(claude.note).toBe('尚未探测到可运行 Claude 的设备，是否可用将在运行时确认');
    expect(presetPlan(claude)?.planner).toEqual([{ executableId: 'claude', aliasId: 'sonnet', effort: 'high', deviceId: SEAT_LOCAL_DEVICE }]);
  });

  it('思考强度：跳过待实测档位，偏好不可用时就近选择（距离相同取较高档）；方案匹配', () => {
    expect(presetEfforts(SONNET)).toEqual(['medium', 'high']);
    expect(pickEffort(SONNET, 'xhigh')).toBe('high');
    expect(pickEffort(SONNET, 'low')).toBe('medium');
    expect(pickEffort(GPT, 'xhigh')).toBe('xhigh');
    const onlyLowMax = alias('x', 'claude', 'anthropic', {
      efforts: [
        { effort: 'low', cliModel: null, verified: 'live', verifiedAt: null, verifiedVia: null },
        { effort: 'max', cliModel: null, verified: 'listed', verifiedAt: null, verifiedVia: null },
      ],
    });
    expect(pickEffort(onlyLowMax, 'high')).toBe('max');

    const list = buildSeatPresets({ inventory: INVENTORY, aliases: ALIASES, executables: EXECUTABLES });
    const claudePlan = presetPlan(list[0]);
    expect(claudePlan && matchSeatPreset(claudePlan, list)).toBe('claude');
    expect(matchSeatPreset(emptySlotSeatPlan(), list)).toBe('custom');
    if (claudePlan) expect(matchSeatPreset({ ...claudePlan, verifier: [] }, list)).toBe('custom');
  });
});

/* ───────────────────────── 槽位席位 store ───────────────────────── */

function view(revision: number, slots: Partial<Record<(typeof SLOT_ORDER)[number], SlotSeatsView['slots'][number]['seats']>> = {}): SlotSeatsView {
  return { revision, slots: SLOT_ORDER.map((slot) => ({ slot, seats: slots[slot] ?? [], issues: [] })) };
}

const DIGEST = 'ab'.repeat(32);
const SEAT = { executableId: 'claude', aliasId: 'sonnet', effort: 'high', deviceId: 'dev-lan-2' } as const;

describe('slotSeats · 全量替换 / 两段确认 / CAS 冲突', () => {
  beforeEach(() => {
    resetSlotSeatsStore();
    ipcMock.slotSeatsGet.mockReset();
    ipcMock.slotSeatsSet.mockReset();
  });
  afterEach(() => resetSlotSeatsStore());

  it('提交载荷只含有席位的槽位（省略 = 恢复自动路由）；视图规范化为 6 个槽位', async () => {
    const plan = { ...emptySlotSeatPlan(), controller: [SEAT] };
    expect(planToSlots(plan)).toEqual([{ slot: 'controller', seats: [SEAT] }]);
    expect(planFromSlots([{ slot: 'executor', seats: [SEAT] }]).executor).toEqual([SEAT]);
    ipcMock.slotSeatsGet.mockResolvedValue({ revision: 4, slots: [{ slot: 'verifier', seats: [SEAT], issues: [] }] });
    const loaded = await useSlotSeatsStore.getState().load();
    expect(loaded?.slots.map((entry) => entry.slot)).toEqual([...SLOT_ORDER]);
    expect(loaded?.slots.find((entry) => entry.slot === 'verifier')?.seats).toEqual([SEAT]);
  });

  it('首次保存返回 CONFIRMATION_REQUIRED → 挂起；确认后保持同一 requestId 与参数携带 confirm 重发', async () => {
    ipcMock.slotSeatsGet.mockResolvedValue(view(0));
    ipcMock.slotSeatsSet
      .mockRejectedValueOnce({ code: 'CONFIRMATION_REQUIRED', message: 'confirm', retryable: false, detail: { reason: 'policy_change', digest: DIGEST, tier: 't2' } })
      .mockResolvedValueOnce(view(1, { controller: [SEAT] }));
    const outcome = useSlotSeatsStore.getState().save({ ...emptySlotSeatPlan(), controller: [SEAT] });
    await vi.waitFor(() => expect(useSlotSeatsStore.getState().pendingConfirm).not.toBeNull());
    const first = ipcMock.slotSeatsSet.mock.calls[0][0];
    expect(first).toEqual({ requestId: expect.any(String), expectedRevision: 0, slots: [{ slot: 'controller', seats: [SEAT] }] });
    expect(useSlotSeatsStore.getState().pendingConfirm?.challenge).toMatchObject({ gate: { reason: 'policy_change', digest: DIGEST }, tier: 't2' });

    await useSlotSeatsStore.getState().confirmPending();
    await expect(outcome).resolves.toBe('saved');
    expect(ipcMock.slotSeatsSet.mock.calls[1][0]).toEqual({ ...first, confirm: { reason: 'policy_change', digest: DIGEST } });
    expect(useSlotSeatsStore.getState()).toMatchObject({ pendingConfirm: null, lastSavedRevision: 1, saving: false });
    expect(useSlotSeatsStore.getState().view?.revision).toBe(1);
  });

  it('取消确认：配置保持原样，保存流程以 cancelled 落定', async () => {
    ipcMock.slotSeatsGet.mockResolvedValue(view(0));
    ipcMock.slotSeatsSet.mockRejectedValueOnce({ code: 'CONFIRMATION_REQUIRED', message: 'c', retryable: false, detail: { confirm: { reason: 'policy_change', digest: DIGEST } } });
    const outcome = useSlotSeatsStore.getState().save({ ...emptySlotSeatPlan(), planner: [SEAT] });
    await vi.waitFor(() => expect(useSlotSeatsStore.getState().pendingConfirm).not.toBeNull());
    useSlotSeatsStore.getState().cancelPending();
    await expect(outcome).resolves.toBe('cancelled');
    expect(ipcMock.slotSeatsSet).toHaveBeenCalledTimes(1);
    expect(useSlotSeatsStore.getState().view?.revision).toBe(0);
  });

  it('CAS 冲突（DECISION_STALE · slot_seats_revision_conflict）：记录版本、强制重读；下一次保存以新版本做 CAS', async () => {
    ipcMock.slotSeatsGet.mockResolvedValueOnce(view(0)).mockResolvedValue(view(2, { verifier: [SEAT] }));
    const stale = {
      code: 'DECISION_STALE', message: 'stale', retryable: false,
      detail: { reason: 'slot_seats_revision_conflict', expectedRevision: 0, actualRevision: 2 },
    };
    ipcMock.slotSeatsSet.mockRejectedValueOnce(stale).mockResolvedValueOnce(view(3, { executor: [SEAT] }));
    const plan = { ...emptySlotSeatPlan(), executor: [SEAT] };
    await expect(useSlotSeatsStore.getState().save(plan)).resolves.toBe('conflict');
    expect(useSlotSeatsStore.getState().conflict).toEqual({ expectedRevision: 0, actualRevision: 2 });
    await vi.waitFor(() => expect(useSlotSeatsStore.getState().view?.revision).toBe(2));
    expect(readSlotSeatsConflict({ code: 'DECISION_STALE', detail: { reason: 'other' } })).toBeNull();

    await expect(useSlotSeatsStore.getState().save(plan)).resolves.toBe('saved');
    expect(ipcMock.slotSeatsSet.mock.calls[1][0]).toMatchObject({ expectedRevision: 2 });
    expect(useSlotSeatsStore.getState().conflict).toBeNull();
  });

  it('其他失败记为 saveError；读取失败不抛出，以错误态呈现', async () => {
    ipcMock.slotSeatsGet.mockRejectedValueOnce({ code: 'NOT_IMPLEMENTED', message: 'n/a', retryable: false });
    await expect(useSlotSeatsStore.getState().load()).resolves.toBeNull();
    expect(useSlotSeatsStore.getState()).toMatchObject({ status: 'error' });
    expect(useSlotSeatsStore.getState().loadError?.code).toBe('NOT_IMPLEMENTED');

    ipcMock.slotSeatsGet.mockResolvedValue(view(0));
    await useSlotSeatsStore.getState().load({ force: true });
    ipcMock.slotSeatsSet.mockRejectedValueOnce({ code: 'INVALID_ARGUMENT', message: 'Duplicate seat in workflow slot', retryable: false });
    await expect(useSlotSeatsStore.getState().save({ ...emptySlotSeatPlan(), reviewer: [SEAT] })).resolves.toBe('error');
    expect(useSlotSeatsStore.getState().saveError?.code).toBe('INVALID_ARGUMENT');
  });
});
