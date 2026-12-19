/**
 * M1-F05 · 已启用模块（state/kernelModules）与一次性席位定位请求（state/ui · seatSectionRequest）单测。
 *
 * - enabledModules 只取自既有 exe_caps_list：规整（去空白 / 去重 / 保序）、失败即缺席（fail-closed）、读取幂等、
 *   内容不变时引用稳定；
 * - openSeatSection 写入请求并切到画布视图（已在画布时不变）；consumeSeatSectionRequest 取走即清空；
 * - nodesNav 的页签请求接受扩展页签 id（仅类型放宽，请求 / 消费语义不变）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadKernelModules,
  normalizeEnabledModules,
  resetKernelModulesStore,
  useKernelModulesStore,
} from '../kernelModules';
import { consumeNodesTabRequest, openNodesTab, resetNodesNavStore } from '../nodesNav';
import { resetUiStore, useUiStore } from '../ui';

const fake = vi.hoisted(() => ({ ipc: { exeCapsList: vi.fn() } }));

vi.mock('../../ipc/client', () => ({ ipc: fake.ipc }));

beforeEach(() => {
  vi.clearAllMocks();
  resetKernelModulesStore();
  resetUiStore({ search: '', storage: null });
  resetNodesNavStore();
});

afterEach(() => {
  resetKernelModulesStore();
});

describe('已启用模块（exe_caps_list.enabledModules）', () => {
  it('normalizeEnabledModules：只取非空字符串，去首尾空白、去重、保持顺序；非数组视为空', () => {
    expect(normalizeEnabledModules([' gates ', 'smdp', 'gates', '', 7, null, 'drivers'])).toEqual(['gates', 'smdp', 'drivers']);
    expect(normalizeEnabledModules(undefined)).toEqual([]);
    expect(normalizeEnabledModules('gates')).toEqual([]);
    expect(Object.isFrozen(normalizeEnabledModules(['smdp']))).toBe(true);
  });

  it('启动读取一次：成功后缓存，重复调用不再发起；force 时重新读取且内容不变时保持同一引用', async () => {
    fake.ipc.exeCapsList.mockResolvedValue({ entries: [], enabledModules: ['drivers', 'isolation', 'gates', 'context', 'smdp'] });
    expect(useKernelModulesStore.getState()).toMatchObject({ status: 'idle', enabledModules: [] });

    await Promise.all([loadKernelModules(), loadKernelModules()]);
    expect(fake.ipc.exeCapsList).toHaveBeenCalledTimes(1);
    const first = useKernelModulesStore.getState().enabledModules;
    expect(useKernelModulesStore.getState().status).toBe('ready');
    expect(first).toEqual(['drivers', 'isolation', 'gates', 'context', 'smdp']);

    await loadKernelModules();
    expect(fake.ipc.exeCapsList).toHaveBeenCalledTimes(1);

    await loadKernelModules({ force: true });
    expect(fake.ipc.exeCapsList).toHaveBeenCalledTimes(2);
    expect(useKernelModulesStore.getState().enabledModules).toBe(first);
  });

  it('失败即缺席（fail-closed）：读取失败、命令不存在或响应形状不符时 enabledModules 为空数组', async () => {
    fake.ipc.exeCapsList.mockRejectedValue({ code: 'NOT_IMPLEMENTED', message: 'n/a', retryable: false });
    await loadKernelModules();
    expect(useKernelModulesStore.getState()).toMatchObject({ status: 'error', enabledModules: [] });

    resetKernelModulesStore();
    fake.ipc.exeCapsList.mockResolvedValue({ entries: [] });
    await loadKernelModules();
    expect(useKernelModulesStore.getState()).toMatchObject({ status: 'ready', enabledModules: [] });

    resetKernelModulesStore();
    fake.ipc.exeCapsList.mockResolvedValue({ entries: [], enabledModules: ['smdp'] });
    await loadKernelModules();
    expect(useKernelModulesStore.getState().enabledModules).toEqual(['smdp']);
    // 再次失败：撤销已启用模块（不保留可能已失效的旧值）
    fake.ipc.exeCapsList.mockRejectedValue(new Error('backend reset'));
    await loadKernelModules({ force: true });
    expect(useKernelModulesStore.getState()).toMatchObject({ status: 'error', enabledModules: [] });
  });
});

describe('一次性席位定位请求（seatSectionRequest）', () => {
  it('openSeatSection 写入请求并切到画布视图；consumeSeatSectionRequest 取走即清空，只消费一次', () => {
    expect(useUiStore.getState()).toMatchObject({ view: 'chat', seatSectionRequest: null });
    useUiStore.getState().openSeatSection({ templateId: 'wf-1', nodeId: 'check', cardKey: '' });
    expect(useUiStore.getState().view).toBe('canvas');
    expect(useUiStore.getState().seatSectionRequest).toEqual({ templateId: 'wf-1', nodeId: 'check' });

    const taken = useUiStore.getState().consumeSeatSectionRequest();
    expect(taken).toEqual({ templateId: 'wf-1', nodeId: 'check' });
    expect(useUiStore.getState().seatSectionRequest).toBeNull();
    expect(useUiStore.getState().consumeSeatSectionRequest()).toBeNull();
  });

  it('已在画布时只写入请求；同一目标的再次请求是新对象（视为新的一次定位）', () => {
    useUiStore.getState().setView('canvas');
    const viewSource = useUiStore.getState().viewSource;
    useUiStore.getState().openSeatSection({ cardKey: 'TC-01' });
    const first = useUiStore.getState().seatSectionRequest;
    useUiStore.getState().openSeatSection({ cardKey: 'TC-01' });
    const second = useUiStore.getState().seatSectionRequest;
    expect(first).toEqual({ cardKey: 'TC-01' });
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(useUiStore.getState()).toMatchObject({ view: 'canvas', viewSource });
  });

  it('resetUiStore 清空待处理请求', () => {
    useUiStore.getState().openSeatSection({ nodeId: 'gemini' });
    resetUiStore({ search: '', storage: null });
    expect(useUiStore.getState().seatSectionRequest).toBeNull();
  });
});

describe('「设备与模型」页签请求（nodesNav）', () => {
  it('接受扩展页签 id：请求 / 消费语义不变', () => {
    openNodesTab('drivers.exe-caps');
    expect(useUiStore.getState().modal).toBe('nodes');
    expect(consumeNodesTabRequest()).toBe('drivers.exe-caps');
    expect(consumeNodesTabRequest()).toBeNull();
  });
});
