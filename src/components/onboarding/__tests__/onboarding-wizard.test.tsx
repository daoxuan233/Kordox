/**
 * V1.1 首次启动 4 步授权引导测试：
 * - 触发：consent_get 返回 null（从未做过决定）→ 自动打开；返回记录 → 不打扰；读取失败 → 静默跳过；
 * - 第 1 步：4 项授权，推荐设置只勾前两项（零额度消耗）；「按推荐设置授权并开始检测」逐项写入 consent_grant；
 *   「暂不扫描，先进入工作台」写入全部不授权并关闭；
 * - 第 2 步：自动执行免费体检（cli_probe live = false）与 driver_list，统一 4 态色点 + 悬停说明，提供「接入自定义 CLI」；
 * - 第 3 步：默认标准模式，policy_update 写入预设；第 4 步：角色匹配摘要，「完成并进入编排」切到编排画布。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（组件只经 state 层 → client.ts 访问后端；不引用开发态 mock 目录）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliStatus, ConsentGrantReq, PolicyProfile, PolicyUpdateReq } from '../../../ipc/types';
import { resetAliasesStore } from '../../../state/aliases';
import { resetCliStatusStore } from '../../../state/cliStatus';
import { resetCustomDriversStore } from '../../../state/customDrivers';
import { resetProbeStore } from '../../../state/nodes';
import { CONSENT_VERSION, resetOnboardingStore, useOnboardingStore } from '../../../state/onboarding';
import { resetPolicyStore } from '../../../state/policy';
import { resetUiStore, useUiStore } from '../../../state/ui';
import { OnboardingSlot } from '../../layout/OnboardingSlot';
import { CONSENT_ITEMS, toolHint, toolTone } from '../OnboardingWizard';

const hub = vi.hoisted(() => ({
  ipc: {
    consentGet: vi.fn(),
    consentGrant: vi.fn(),
    cliProbe: vi.fn(),
    cliStatus: vi.fn(),
    nodeStatus: vi.fn(),
    driverList: vi.fn(),
    aliasesSnapshot: vi.fn(),
    policyGet: vi.fn(),
    policyUpdate: vi.fn(),
  },
}));

vi.mock('../../../ipc/client', () => ({ ipc: hub.ipc }));

vi.setConfig({ testTimeout: 15_000 });
const CHUNK_WAIT = { timeout: 5000 } as const;

const T = Date.UTC(2026, 11, 2, 3, 0, 0);

function cli(executable: string, patch: Partial<CliStatus> = {}): CliStatus {
  return {
    executable,
    display: executable === 'agy' ? 'Antigravity CLI' : executable === 'codex' ? 'OpenAI Codex CLI' : executable,
    resolvedPath: `C:\\tools\\${executable}.exe`,
    programKind: 'exe',
    version: `${executable} 1.0`,
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: T,
    detail: null,
    localEnabled: true,
    disabledReason: null,
    ...patch,
  };
}

const CLI: CliStatus[] = [cli('agy'), cli('codex', { state: 'missing', resolvedPath: null, version: null })];

function profile(id: PolicyProfile['id'], allow: boolean): PolicyProfile {
  return { id, active: true, rules: { allowLocalAnthropic: allow }, passthroughAllowlist: {}, updatedAt: T };
}

beforeEach(() => {
  resetOnboardingStore();
  resetPolicyStore();
  resetCustomDriversStore();
  resetAliasesStore();
  resetCliStatusStore();
  resetProbeStore();
  resetUiStore();
  hub.ipc.consentGet.mockImplementation(() => Promise.resolve(null));
  hub.ipc.consentGrant.mockImplementation((req: ConsentGrantReq) =>
    Promise.resolve({ id: `c-${req.scope}`, scope: req.scope, granted: req.granted, version: req.version, decidedAt: T }),
  );
  hub.ipc.cliProbe.mockImplementation(() => Promise.resolve([]));
  hub.ipc.cliStatus.mockImplementation(() => Promise.resolve(CLI));
  hub.ipc.nodeStatus.mockImplementation(() => Promise.resolve([]));
  hub.ipc.driverList.mockImplementation(() => Promise.resolve([]));
  hub.ipc.aliasesSnapshot.mockImplementation(() => Promise.reject({ code: 'NOT_IMPLEMENTED', message: 'n/a', retryable: false }));
  hub.ipc.policyGet.mockImplementation(() => Promise.resolve(profile('standard', true)));
  hub.ipc.policyUpdate.mockImplementation((req: PolicyUpdateReq) => Promise.resolve(profile(req.id, req.rules?.allowLocalAnthropic ?? false)));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('初始化向导 · 触发条件', () => {
  it('consent_get 返回 null：自动打开；只检查一次', async () => {
    await useOnboardingStore.getState().check();
    expect(hub.ipc.consentGet).toHaveBeenCalledWith({ scope: 'local_cli_scan' });
    expect(useOnboardingStore.getState()).toMatchObject({ open: true, reason: 'first-run', checkStatus: 'pending' });
    await useOnboardingStore.getState().check();
    expect(hub.ipc.consentGet).toHaveBeenCalledTimes(1);
  });

  it('已有授权记录（无论同意与否）：不打扰；读取失败：静默跳过', async () => {
    hub.ipc.consentGet.mockImplementationOnce(() =>
      Promise.resolve({ id: 'c1', scope: 'local_cli_scan', granted: false, version: CONSENT_VERSION, decidedAt: T }),
    );
    await useOnboardingStore.getState().check();
    expect(useOnboardingStore.getState()).toMatchObject({ open: false, checkStatus: 'decided' });

    resetOnboardingStore();
    hub.ipc.consentGet.mockImplementationOnce(() => Promise.reject({ code: 'NOT_IMPLEMENTED', message: 'n/a', retryable: false }));
    await useOnboardingStore.getState().check();
    expect(useOnboardingStore.getState()).toMatchObject({ open: false, checkStatus: 'unavailable' });
  });

  it('工具 4 态与悬停说明（纯函数）', () => {
    expect(toolTone(cli('agy'), false, null)).toBe('ok');
    expect(toolTone(cli('agy'), true, null)).toBe('run');
    expect(toolTone(cli('codex', { state: 'missing' }), false, null)).toBe('idle');
    expect(toolTone(cli('agy', { state: 'error', proxyEnv: 'missing' }), false, null)).toBe('warn');
    expect(toolTone(cli('claude'), false, false)).toBe('warn');
    expect(toolTone(cli('claude'), false, true)).toBe('ok');
    expect(toolHint(cli('codex', { state: 'missing' }), 'idle')).toContain('没有在本机找到');
    expect(toolHint(cli('agy', { state: 'error', proxyEnv: 'missing' }), 'warn')).toContain('代理');
  });
});

describe('初始化向导 · 4 步闭环', () => {
  async function openWizard(): Promise<HTMLElement> {
    render(<OnboardingSlot />);
    act(() => useOnboardingStore.getState().openWizard('first-run'));
    return screen.findByTestId('onboarding-wizard', undefined, CHUNK_WAIT);
  }

  it('推荐授权 → 免费体检 → 标准模式 → 完成并进入编排', async () => {
    const wizard = await openWizard();
    expect(wizard.getAttribute('data-step')).toBe('1');
    expect(screen.getByRole('dialog', { name: '欢迎使用 Kordox' })).toBe(wizard);

    // 第 1 步：4 项授权，推荐只勾前两项
    const boxes = within(wizard).getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes).toHaveLength(4);
    expect(boxes.map((box) => box.checked)).toEqual([true, true, false, false]);
    expect(CONSENT_ITEMS.map((item) => item.scope)).toEqual(['local_cli_scan', 'env_name_check', 'mdns_discovery', 'live_probe']);
    expect(wizard.textContent).toContain('绝不读取或上传变量的值');

    fireEvent.click(within(wizard).getByRole('button', { name: /按推荐设置授权并开始检测/ }));
    await waitFor(() => expect(hub.ipc.consentGrant).toHaveBeenCalledTimes(4));
    expect(hub.ipc.consentGrant.mock.calls.map((call) => call[0])).toEqual([
      { scope: 'local_cli_scan', granted: true, version: CONSENT_VERSION },
      { scope: 'env_name_check', granted: true, version: CONSENT_VERSION },
      { scope: 'mdns_discovery', granted: false, version: CONSENT_VERSION },
      { scope: 'live_probe', granted: false, version: CONSENT_VERSION },
    ]);

    // 第 2 步：自动免费体检 + 读取自定义 CLI；统一 4 态色点
    await waitFor(() => expect(wizard.getAttribute('data-step')).toBe('2'));
    await waitFor(() => expect(hub.ipc.cliProbe).toHaveBeenCalledWith({ live: false }));
    expect(hub.ipc.driverList).toHaveBeenCalled();
    const tools = await within(wizard).findByRole('list', { name: '本机工具检测结果' });
    await waitFor(() => expect(tools.querySelector('[data-tool="agy"]')?.getAttribute('data-tone')).toBe('ok'));
    expect(tools.querySelector('[data-tool="codex"]')?.getAttribute('data-tone')).toBe('idle');
    expect(tools.querySelector('[data-tool="codex"]')?.getAttribute('title')).toContain('没有在本机找到');
    expect(within(wizard).getByRole('button', { name: /接入自定义 CLI/ })).toBeTruthy();
    // 未授权实测连通：不提供实测按钮，也从未发起 live 探针
    expect(within(wizard).queryByRole('button', { name: /实测连通/ })).toBeNull();
    expect(hub.ipc.cliProbe.mock.calls.every((call) => (call[0] as { live: boolean }).live === false)).toBe(true);

    // 第 3 步：默认标准模式
    fireEvent.click(within(wizard).getByRole('button', { name: /下一步/ }));
    expect(wizard.getAttribute('data-step')).toBe('3');
    const standard = within(wizard).getByRole('radio', { name: /标准模式（推荐）/ });
    expect(standard.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(wizard).getByRole('button', { name: /应用并继续/ }));
    await waitFor(() =>
      expect(hub.ipc.policyUpdate).toHaveBeenCalledWith({ id: 'standard', rules: { allowLocalAnthropic: true }, passthroughAllowlist: {} }),
    );

    // 第 4 步：完成并进入编排
    await waitFor(() => expect(wizard.getAttribute('data-step')).toBe('4'));
    fireEvent.click(within(wizard).getByRole('button', { name: /完成并进入编排/ }));
    expect(useOnboardingStore.getState().open).toBe(false);
    expect(useUiStore.getState().view).toBe('canvas');
    await waitFor(() => expect(screen.queryByTestId('onboarding-wizard')).toBeNull());
  });

  it('选择严格隔离：policy_update 写入 strict', async () => {
    const wizard = await openWizard();
    fireEvent.click(within(wizard).getByRole('button', { name: /按推荐设置授权并开始检测/ }));
    await waitFor(() => expect(wizard.getAttribute('data-step')).toBe('2'));
    fireEvent.click(within(wizard).getByRole('button', { name: /下一步/ }));
    fireEvent.click(within(wizard).getByRole('radio', { name: /严格隔离模式/ }));
    fireEvent.click(within(wizard).getByRole('button', { name: /应用并继续/ }));
    await waitFor(() =>
      expect(hub.ipc.policyUpdate).toHaveBeenCalledWith({ id: 'strict', rules: { allowLocalAnthropic: false }, passthroughAllowlist: {} }),
    );
    await waitFor(() => expect(wizard.getAttribute('data-step')).toBe('4'));
    fireEvent.click(within(wizard).getByRole('button', { name: '留在工作台' }));
    expect(useOnboardingStore.getState().open).toBe(false);
    expect(useUiStore.getState().view).toBe('chat');
  });

  it('暂不扫描：写入全部不授权并关闭，不发起任何检测', async () => {
    const wizard = await openWizard();
    fireEvent.click(within(wizard).getByRole('button', { name: '暂不扫描，先进入工作台' }));
    await waitFor(() => expect(useOnboardingStore.getState().open).toBe(false));
    expect(hub.ipc.consentGrant.mock.calls.map((call) => (call[0] as ConsentGrantReq).granted)).toEqual([false, false, false, false]);
    expect(hub.ipc.cliProbe).not.toHaveBeenCalled();
    expect(useOnboardingStore.getState().consents).toEqual({
      local_cli_scan: false,
      env_name_check: false,
      mdns_discovery: false,
      live_probe: false,
    });
  });

  it('勾选变化后主按钮文案切换；Esc 关闭（未做决定，下次启动仍会提示）', async () => {
    const wizard = await openWizard();
    fireEvent.click(within(wizard).getByRole('checkbox', { name: /自动发现局域网内的算力设备/ }));
    expect(within(wizard).getByRole('button', { name: /按所选设置授权并开始检测/ })).toBeTruthy();
    fireEvent.keyDown(wizard, { key: 'Escape' });
    expect(useOnboardingStore.getState().open).toBe(false);
    expect(hub.ipc.consentGrant).not.toHaveBeenCalled();
  });
});
