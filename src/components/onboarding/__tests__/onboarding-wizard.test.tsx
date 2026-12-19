/**
 * V1.1 首次启动 4 步授权引导测试：
 * - 触发：consent_get 返回 null（从未做过决定）→ 自动打开；返回记录 → 不打扰；读取失败 → 静默跳过；
 * - 第 1 步：4 项授权，推荐设置只勾前两项（零额度消耗）；「按推荐设置授权并开始检测」逐项写入 consent_grant；
 *   「暂不扫描，先进入工作台」写入全部不授权并关闭；
 * - 第 2 步：自动执行免费体检（cli_probe live = false）与 driver_list，统一 4 态色点 + 悬停说明，提供「接入自定义 CLI」；
 * - 第 3 步：默认标准模式，policy_update 写入预设；第 4 步（FE-N5「协作方案」）：复用 seatPresets 的方案卡片，缺工具的
 *   方案置灰并写明原因；缺省「自定义」不写入席位、保留「上一步」；选择其他方案时完成前经 slot_seats_set 两段确认保存，
 *   取消则停留在第 4 步；「完成并进入编排」切到编排画布。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（组件只经 state 层 → client.ts 访问后端；不引用开发态 mock 目录）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AliasSnapshot,
  CliStatus,
  ConsentGrantReq,
  PlacementRule,
  PolicyProfile,
  PolicyUpdateReq,
  SlotSeats,
  SlotSeatsSetReq,
  SlotSeatsView,
} from '../../../ipc/types';
import { SLOT_ORDER, resetSlotSeatsStore } from '../../../state/slotSeats';
import { resetAliasesStore } from '../../../state/aliases';
import { resetCliStatusStore } from '../../../state/cliStatus';
import { resetCustomDriversStore } from '../../../state/customDrivers';
import { resetProbeStore, useProbeStore } from '../../../state/nodes';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { PLACEMENT_LIVE_BATCH_NOTE, PLACEMENT_STALE_NOTE } from '../../composer/PlacementConfirmPanel';
import { LIVE_PROBE_MIXED_NOTE } from '../../nodes/LiveProbeConfirm';
import { CONSENT_VERSION, resetOnboardingStore, useOnboardingStore } from '../../../state/onboarding';
import {
  POLICY_DENIED_REASON,
  isLocalExecutableAllowed,
  localPlacementResolver,
  resetPolicyStore,
} from '../../../state/policy';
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
    // FE-N5 · 第 4 步「协作方案」：设备库存与槽位席位
    deviceList: vi.fn(),
    exeCapsList: vi.fn(),
    slotSeatsGet: vi.fn(),
    slotSeatsSet: vi.fn(),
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

function profile(id: PolicyProfile['id'], placementRules: PlacementRule[] = []): PolicyProfile {
  return { id, active: true, rules: { placementRules }, passthroughAllowlist: {}, updatedAt: T };
}

/** 别名快照中声明的工具与厂商（厂商条件只在工具声明唯一厂商时参与匹配，与后端一致）。 */
const EXECUTABLES: AliasSnapshot['executables'] = (
  [
    ['agy', 'google'],
    ['codex', 'openai'],
    ['claude', 'anthropic'],
  ] as const
).map(([id, provider]) => ({
  id,
  display: id,
  enabled: true,
  localEnabled: true,
  localDisabledReason: null,
  supportsProviders: [provider],
}));

/** slot_seats_get / slot_seats_set 的视图：始终 6 个槽位，未出现的槽位为空（自动匹配）。 */
function seatsView(revision: number, slots: readonly SlotSeats[] = []): SlotSeatsView {
  return {
    revision,
    slots: SLOT_ORDER.map((slot) => ({ slot, seats: slots.find((entry) => entry.slot === slot)?.seats ?? [], issues: [] })),
  };
}

function localRule(id: string, selector: Omit<PlacementRule['selector'], 'deviceScope'>, effect: PlacementRule['effect']): PlacementRule {
  return { id, enabled: true, selector: { ...selector, deviceScope: 'local' }, effect, origin: 'user' };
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
  hub.ipc.policyGet.mockImplementation(() => Promise.resolve(profile('standard')));
  hub.ipc.policyUpdate.mockImplementation((req: PolicyUpdateReq) => Promise.resolve(profile(req.id)));
  hub.ipc.deviceList.mockImplementation(() => Promise.resolve([]));
  hub.ipc.exeCapsList.mockImplementation(() => Promise.resolve({ entries: [], enabledModules: [] }));
  hub.ipc.slotSeatsGet.mockImplementation(() => Promise.resolve(seatsView(0)));
  hub.ipc.slotSeatsSet.mockImplementation((req: SlotSeatsSetReq) => Promise.resolve(seatsView(1, req.slots)));
  resetSlotSeatsStore();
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

  it('本机判定来自通用放置规则评估：规则按顺序命中，不针对某个工具或厂商写死', () => {
    const snapshot = { executables: EXECUTABLES };
    const tones = (rules: PlacementRule[]): Record<string, string> => {
      const allowed = localPlacementResolver(profile('custom', rules), snapshot);
      return Object.fromEntries(['agy', 'codex', 'claude'].map((id) => [id, toolTone(cli(id), false, allowed(id))]));
    };

    // 没有规则 = 全部开放
    expect(tones([])).toEqual({ agy: 'ok', codex: 'ok', claude: 'ok' });
    // 按厂商禁止本机：只锁定声明该厂商的工具；换一个厂商，同一套机制锁定另一个工具
    expect(tones([localRule('deny-anthropic', { provider: 'anthropic' }, 'deny')])).toEqual({ agy: 'ok', codex: 'ok', claude: 'warn' });
    expect(tones([localRule('deny-google', { provider: 'google' }, 'deny')])).toEqual({ agy: 'warn', codex: 'ok', claude: 'ok' });
    // 按可执行文件禁止；「需确认」视为允许（运行时确认在后续版本接入）
    expect(tones([localRule('deny-codex', { executable: 'codex' }, 'deny')])).toEqual({ agy: 'ok', codex: 'warn', claude: 'ok' });
    expect(tones([localRule('confirm-codex', { executable: 'codex' }, 'confirm')])).toEqual({ agy: 'ok', codex: 'ok', claude: 'ok' });
    // 第一条命中的规则生效：前面的放行规则覆盖后面的禁止规则；停用的规则与只作用于远端的规则不参与本机判定
    expect(
      tones([localRule('allow-claude', { executable: 'claude' }, 'allow'), localRule('deny-all', {}, 'deny')]),
    ).toEqual({ agy: 'warn', codex: 'warn', claude: 'ok' });
    expect(tones([{ ...localRule('off', { provider: 'anthropic' }, 'deny'), enabled: false }])).toEqual({
      agy: 'ok',
      codex: 'ok',
      claude: 'ok',
    });
    expect(
      tones([{ ...localRule('remote', {}, 'deny'), selector: { deviceScope: 'remote' } }]),
    ).toEqual({ agy: 'ok', codex: 'ok', claude: 'ok' });

    // 策略未就绪（或厂商条件缺少快照）→ null：只看后端状态
    expect(isLocalExecutableAllowed(null, null, 'claude')).toBeNull();
    expect(isLocalExecutableAllowed(profile('custom', [localRule('d', { provider: 'anthropic' }, 'deny')]), null, 'claude')).toBeNull();
    expect(toolTone(cli('claude'), false, null)).toBe('ok');
    // 后端仍带着旧的策略禁止原因，但新策略已放行 → 可用；其他原因的禁用仍需设置
    const stale = cli('claude', { localEnabled: false, disabledReason: POLICY_DENIED_REASON });
    expect(toolTone(stale, false, true)).toBe('ok');
    expect(toolTone(stale, false, null)).toBe('warn');
    expect(toolTone(cli('claude', { localEnabled: false, disabledReason: '用户已在设置中停用' }), false, true)).toBe('warn');
    expect(toolHint(cli('claude'), 'warn', false)).toContain('放置规则未允许在本机运行');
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
      expect(hub.ipc.policyUpdate).toHaveBeenCalledWith({ id: 'standard', rules: { placementRules: [] }, passthroughAllowlist: {} }),
    );

    // 第 4 步：提供「上一步」可返回第 3 步并继续回到第 4 步，不重复提交未变更的策略
    await waitFor(() => expect(wizard.getAttribute('data-step')).toBe('4'));
    const callsBeforeBack = hub.ipc.policyUpdate.mock.calls.length;
    fireEvent.click(within(wizard).getByRole('button', { name: /上一步/ }));
    expect(wizard.getAttribute('data-step')).toBe('3');
    fireEvent.click(within(wizard).getByRole('button', { name: /应用并继续/ }));
    await waitFor(() => expect(wizard.getAttribute('data-step')).toBe('4'));
    expect(hub.ipc.policyUpdate).toHaveBeenCalledTimes(callsBeforeBack);

    // 第 4 步：完成并进入编排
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
      expect(hub.ipc.policyUpdate).toHaveBeenCalledWith({ id: 'strict', rules: { placementRules: [] }, passthroughAllowlist: {} }),
    );
    await waitFor(() => expect(wizard.getAttribute('data-step')).toBe('4'));
    fireEvent.click(within(wizard).getByRole('button', { name: '留在工作台' }));
    expect(useOnboardingStore.getState().open).toBe(false);
    expect(useUiStore.getState().view).toBe('chat');
  });

  it('第 3 步 · 两段确认（MAJOR-1）：在本步内展开确认；取消不报错也不卡住，重新应用并确认后进入第 4 步', async () => {
    const digest = 'e5'.repeat(32);
    const challenge = {
      code: 'CONFIRMATION_REQUIRED',
      message: 'Policy change requires confirmation',
      retryable: false,
      detail: { confirm: { reason: 'policy_change', digest }, tier: 't2', summary: '安全策略预设变更' },
    };
    hub.ipc.policyUpdate
      .mockImplementationOnce(() => Promise.reject(challenge))
      .mockImplementationOnce(() => Promise.reject(challenge));
    const wizard = await openWizard();
    fireEvent.click(within(wizard).getByRole('button', { name: /按推荐设置授权并开始检测/ }));
    await waitFor(() => expect(wizard.getAttribute('data-step')).toBe('2'));
    fireEvent.click(within(wizard).getByRole('button', { name: /下一步/ }));
    fireEvent.click(within(wizard).getByRole('radio', { name: /严格隔离模式/ }));
    fireEvent.click(within(wizard).getByRole('button', { name: /应用并继续/ }));

    let gate = await within(wizard).findByRole('alertdialog', { name: /保存安全策略/ });
    expect(gate.className).toContain('onb-policy-confirm');
    expect(within(gate).getByTestId('confirm-gate-tier').textContent).toBe('T2');
    expect(within(gate).getByTestId('confirm-gate-facts').textContent).toContain('安全策略变更');
    expect((within(wizard).getByRole('button', { name: '等待确认…' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(wizard).getByRole('button', { name: /上一步/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(wizard).getByRole('radio', { name: /标准模式/ }) as HTMLButtonElement).disabled).toBe(true);

    // 取消：停留在第 3 步，不显示保存失败，控件恢复可用（可返回上一步或重新应用）
    fireEvent.click(within(gate).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(within(wizard).queryByRole('alertdialog', { name: /保存安全策略/ })).toBeNull());
    expect(wizard.getAttribute('data-step')).toBe('3');
    expect(wizard.textContent).not.toContain('安全策略没有保存成功');
    expect((within(wizard).getByRole('button', { name: /上一步/ }) as HTMLButtonElement).disabled).toBe(false);
    const apply = within(wizard).getByRole('button', { name: /应用并继续/ }) as HTMLButtonElement;
    expect(apply.disabled).toBe(false);

    // 重新应用 → 服务端再次要求确认 →「确认保存」带回摘要后进入第 4 步
    fireEvent.click(within(wizard).getByRole('radio', { name: /严格隔离模式/ }));
    fireEvent.click(apply);
    gate = await within(wizard).findByRole('alertdialog', { name: /保存安全策略/ });
    fireEvent.click(within(gate).getByRole('button', { name: '确认保存' }));
    await waitFor(() => expect(wizard.getAttribute('data-step')).toBe('4'));
    expect(hub.ipc.policyUpdate).toHaveBeenCalledTimes(3);
    expect(hub.ipc.policyUpdate).toHaveBeenLastCalledWith({
      id: 'strict',
      rules: { placementRules: [] },
      passthroughAllowlist: {},
      confirm: { reason: 'policy_change', digest },
    });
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

describe('初始化向导 · 第 4 步「协作方案」（FE-N5）', () => {
  const SEATS_DIGEST = 'd4'.repeat(32);
  const SEATS_CHALLENGE = {
    code: 'CONFIRMATION_REQUIRED',
    message: 'Slot seat plan change requires confirmation',
    retryable: false,
    detail: { reason: 'policy_change', tier: 't2', summary: 'Slot seat plan change requires confirmation', digest: SEATS_DIGEST },
  };
  /** 别名快照：agy（google）与 codex（openai）各有一个已启用的模型别名；本机只装了 agy。 */
  const SNAPSHOT = {
    schemaVersion: '2.0',
    revision: 'rev-1',
    sourcePath: 'model-aliases.json',
    sourceSha256: 'ab'.repeat(32),
    loadedAt: 0,
    issues: [],
    policies: { placementRules: [], envStripPatterns: [], envStripNames: [] },
    limits: {},
    roles: [],
    aliases: [
      { id: 'gemini-pro', display: 'Gemini Pro', provider: 'google', executable: 'agy', enabled: true, cliModel: null, efforts: [], notes: null },
      { id: 'gpt-codex', display: 'GPT Codex', provider: 'openai', executable: 'codex', enabled: true, cliModel: null, efforts: [], notes: null },
    ],
    executables: EXECUTABLES.filter((item) => item.id !== 'claude'),
    runners: [],
    nodes: [],
  } as unknown as AliasSnapshot;

  /** 推荐授权 → 免费体检 → 标准模式 → 第 4 步。 */
  async function toPlanStep(): Promise<HTMLElement> {
    render(<OnboardingSlot />);
    act(() => useOnboardingStore.getState().openWizard('first-run'));
    const wizard = await screen.findByTestId('onboarding-wizard', undefined, CHUNK_WAIT);
    fireEvent.click(within(wizard).getByRole('button', { name: /按推荐设置授权并开始检测/ }));
    await waitFor(() => expect(wizard.getAttribute('data-step')).toBe('2'));
    fireEvent.click(within(wizard).getByRole('button', { name: /下一步/ }));
    fireEvent.click(within(wizard).getByRole('button', { name: /应用并继续/ }));
    await waitFor(() => expect(wizard.getAttribute('data-step')).toBe('4'));
    return wizard;
  }

  it('缺工具的方案置灰并写明原因；缺省「自定义」直接完成、不写入席位；第 4 步保留「上一步」', async () => {
    const wizard = await toPlanStep();
    expect(within(wizard).getByText('第 4 / 4 步 · 协作方案')).toBeTruthy();
    const plans = within(wizard).getByRole('radiogroup', { name: '协作方案' });
    const claude = within(plans).getByRole('radio', { name: /全 Claude/ });
    expect(claude.getAttribute('aria-disabled')).toBe('true');
    expect(claude.textContent).toContain('尚未接入 Claude 系列的命令行工具');
    // agy 已在本机探活，但别名快照读取失败：写明原因而不是静默隐藏
    expect(within(plans).getByRole('radio', { name: /全 Gemini/ }).textContent).toContain('模型别名尚未读取');
    expect(within(plans).getByRole('radio', { name: /混搭/ }).getAttribute('aria-disabled')).toBe('true');
    const custom = within(plans).getByRole('radio', { name: /自定义/ });
    expect(custom.getAttribute('aria-checked')).toBe('true');
    expect(custom.textContent).toContain('暂不指定，六个槽位按自动匹配');
    // 置灰的方案点击无效
    fireEvent.click(claude);
    expect(custom.getAttribute('aria-checked')).toBe('true');
    await waitFor(() => expect(hub.ipc.slotSeatsGet).toHaveBeenCalled());

    // 「上一步」仍可返回第 3 步，再回到第 4 步
    fireEvent.click(within(wizard).getByRole('button', { name: /上一步/ }));
    expect(wizard.getAttribute('data-step')).toBe('3');
    fireEvent.click(within(wizard).getByRole('button', { name: /应用并继续/ }));
    await waitFor(() => expect(wizard.getAttribute('data-step')).toBe('4'));

    fireEvent.click(within(wizard).getByRole('button', { name: /完成并进入编排/ }));
    expect(useOnboardingStore.getState().open).toBe(false);
    expect(useUiStore.getState().view).toBe('canvas');
    expect(hub.ipc.slotSeatsSet).not.toHaveBeenCalled();
  });

  it('选择「全 Gemini」：完成前经两段确认保存席位；取消停留在第 4 步，确认后同一请求携带 confirm 重发并进入编排', async () => {
    hub.ipc.aliasesSnapshot.mockImplementation(() => Promise.resolve(SNAPSHOT));
    hub.ipc.slotSeatsSet
      .mockImplementationOnce(() => Promise.reject(SEATS_CHALLENGE))
      .mockImplementationOnce(() => Promise.reject(SEATS_CHALLENGE));
    const wizard = await toPlanStep();
    const plans = within(wizard).getByRole('radiogroup', { name: '协作方案' });
    const gemini = await waitFor(() => {
      const item = within(plans).getByRole('radio', { name: /全 Gemini/ });
      expect(item.getAttribute('aria-disabled')).toBeNull();
      return item;
    });
    expect(gemini.textContent).toContain('6 个槽位都由 Gemini（agy） 担任 · 主席位 本机');
    // 本机未装 codex：全 Codex 置灰；只有一个系列可用：混搭置灰
    expect(within(plans).getByRole('radio', { name: /全 Codex/ }).textContent).toContain('所有设备都未检测到 Codex');
    expect(within(plans).getByRole('radio', { name: /混搭/ }).textContent).toContain('目前只有 Gemini 可用');

    fireEvent.click(gemini);
    expect(gemini.getAttribute('aria-checked')).toBe('true');
    const preview = within(wizard).getByRole('list', { name: '方案预览' });
    expect(preview.querySelector('[data-slot="controller"] .onb-role-tool')?.textContent).toBe('Gemini（agy） · gemini-pro · 中 @ 本机');
    expect(preview.querySelector('[data-slot="executor"] .onb-role-tool')?.textContent).toBe('Gemini（agy） · gemini-pro · 高 @ 本机');

    // 完成 → 服务端要求确认：在本步内展开 T2 确认，向导不关闭，底栏按钮禁用
    fireEvent.click(within(wizard).getByRole('button', { name: /完成并进入编排/ }));
    let gate = await within(wizard).findByRole('alertdialog', { name: /保存角色与席位/ });
    expect(within(gate).getByTestId('confirm-gate-tier').textContent).toBe('T2');
    expect(useOnboardingStore.getState().open).toBe(true);
    expect((within(wizard).getByRole('button', { name: /上一步/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(wizard).getByRole('button', { name: /完成并进入编排/ }) as HTMLButtonElement).disabled).toBe(true);

    // 取消：停留在第 4 步，控件恢复可用，不写入
    fireEvent.click(within(gate).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(within(wizard).queryByRole('alertdialog')).toBeNull());
    expect(wizard.getAttribute('data-step')).toBe('4');
    expect(useOnboardingStore.getState().open).toBe(true);
    expect((within(wizard).getByRole('button', { name: /上一步/ }) as HTMLButtonElement).disabled).toBe(false);

    // 再次完成 → 确认保存 → 同一 requestId 携带 confirm 重发 → 完成并进入编排
    fireEvent.click(within(wizard).getByRole('button', { name: /完成并进入编排/ }));
    gate = await within(wizard).findByRole('alertdialog', { name: /保存角色与席位/ });
    fireEvent.click(within(gate).getByRole('button', { name: '确认保存' }));
    await waitFor(() => expect(useOnboardingStore.getState().open).toBe(false));
    expect(useUiStore.getState().view).toBe('canvas');
    const calls = hub.ipc.slotSeatsSet.mock.calls.map((call) => call[0] as SlotSeatsSetReq);
    expect(calls).toHaveLength(3);
    expect(calls[0].requestId).not.toBe(calls[1].requestId);
    expect(calls[2]).toEqual({ ...calls[1], confirm: { reason: 'policy_change', digest: SEATS_DIGEST } });
    expect(calls[2].expectedRevision).toBe(0);
    expect(calls[2].slots.map((entry) => entry.slot)).toEqual([...SLOT_ORDER]);
    expect(calls[2].slots.every((entry) => entry.seats.every((item) => item.executableId === 'agy' && item.deviceId === 'local'))).toBe(true);
  });
});

describe('初始化向导 · 实测连通放置确认（M02 · 组件级）', () => {
  const DIGEST = 'e'.repeat(64);
  const placementChallenge = {
    code: 'CONFIRMATION_REQUIRED',
    message: 'Confirmation required',
    retryable: false,
    detail: { reason: 'placement_confirm', tier: 't2', summary: 'Confirm execution on the selected device', digest: DIGEST },
  };
  const GATE = '[role="alertdialog"][data-reason="placement_confirm"]';
  const liveCalls = (): Array<{ live: boolean; executables?: string[]; confirm?: unknown }> =>
    hub.ipc.cliProbe.mock.calls.map((call) => call[0] as { live: boolean }).filter((req) => req.live);

  beforeEach(() => {
    resetWorkspaceStore();
    useWorkspaceStore.setState({ activeProjectId: 'p-1', activeSessionId: 's-1' });
  });

  afterEach(() => {
    cleanup();
    resetProbeStore();
    resetWorkspaceStore();
  });

  /** 授权（含实测连通）→ 第 2 步自动免费体检完成 → 二次确认后发起实测连通；返回向导与实测触发按钮。 */
  async function startLive(): Promise<{ wizard: HTMLElement; trigger: HTMLButtonElement }> {
    render(<OnboardingSlot />);
    act(() => useOnboardingStore.getState().openWizard('first-run'));
    const wizard = await screen.findByTestId('onboarding-wizard', undefined, CHUNK_WAIT);
    fireEvent.click(within(wizard).getAllByRole('checkbox')[3]);
    fireEvent.click(within(wizard).getByRole('button', { name: /按所选设置授权并开始检测/ }));
    await waitFor(() => expect(wizard.getAttribute('data-step')).toBe('2'));
    await waitFor(() => expect(hub.ipc.cliProbe).toHaveBeenCalledWith({ live: false }));
    const trigger = within(wizard).getByRole('button', { name: /实测连通（消耗少量额度）/ }) as HTMLButtonElement;
    await waitFor(() => expect(trigger.disabled).toBe(false));
    fireEvent.click(trigger);
    fireEvent.click(within(wizard).getByRole('button', { name: '确认实测连通' }));
    return { wizard, trigger };
  }

  async function findGate(): Promise<HTMLElement> {
    return waitFor(() => {
      const gate = document.querySelector<HTMLElement>(GATE);
      if (!gate) throw new Error('放置确认面板尚未出现');
      return gate;
    }, CHUNK_WAIT);
  }

  it('R3 · NEW-M02：第 2 步初次实测的确认框明示整批额外消耗（LIVE_PROBE_MIXED_NOTE，与算力池 / 放置确认面板同文）；取消不发起实测', async () => {
    render(<OnboardingSlot />);
    act(() => useOnboardingStore.getState().openWizard('first-run'));
    const wizard = await screen.findByTestId('onboarding-wizard', undefined, CHUNK_WAIT);
    fireEvent.click(within(wizard).getAllByRole('checkbox')[3]);
    fireEvent.click(within(wizard).getByRole('button', { name: /按所选设置授权并开始检测/ }));
    await waitFor(() => expect(wizard.getAttribute('data-step')).toBe('2'));
    await waitFor(() => expect(hub.ipc.cliProbe).toHaveBeenCalledWith({ live: false }));
    const trigger = within(wizard).getByRole('button', { name: /实测连通（消耗少量额度）/ }) as HTMLButtonElement;
    await waitFor(() => expect(trigger.disabled).toBe(false));

    fireEvent.click(trigger);
    const confirm = within(wizard).getByRole('alertdialog', { name: '确认实测连通' });
    expect(within(confirm).getByTestId('live-probe-mixed').textContent).toBe(LIVE_PROBE_MIXED_NOTE);
    expect(LIVE_PROBE_MIXED_NOTE).toBe(PLACEMENT_LIVE_BATCH_NOTE);
    expect(liveCalls()).toHaveLength(0);

    fireEvent.click(within(confirm).getByRole('button', { name: '取消' }));
    expect(within(wizard).queryByRole('alertdialog', { name: '确认实测连通' })).toBeNull();
    expect(liveCalls()).toHaveLength(0);
  });

  it('首发收到 placement_confirm → 第 2 步渲染 ConfirmGate、重新检测与实测按钮禁用；确认 → 冻结请求 + confirm 重发并收敛', async () => {
    hub.ipc.cliProbe
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(placementChallenge)
      .mockResolvedValueOnce([]);
    const { wizard, trigger } = await startLive();
    const gate = await findGate();
    expect(wizard.contains(gate)).toBe(true);
    expect(gate.textContent).toContain('实测连通 · 仅本机');
    expect(gate.textContent).not.toMatch(/CONFIRMATION_REQUIRED|placement_confirm/);
    expect(liveCalls()).toHaveLength(1);
    expect(trigger.disabled).toBe(true);
    expect((within(wizard).getByRole('button', { name: '重新检测' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));
    await waitFor(() => expect(liveCalls()).toHaveLength(2));
    const [first, resend] = liveCalls();
    expect(resend).toEqual({ ...first, confirm: { reason: 'placement_confirm', digest: DIGEST } });
    await waitFor(() => expect(document.querySelector(GATE)).toBeNull());
    expect(useProbeStore.getState().placement).toBeNull();
    await waitFor(() => expect(trigger.disabled).toBe(false));
    expect(liveCalls()).toHaveLength(2);
  });

  it('挂起期间切换项目：确认面板转失效态且不再发请求；关闭向导后槽位收敛、不残留确认面板', async () => {
    hub.ipc.cliProbe.mockResolvedValueOnce([]).mockRejectedValueOnce(placementChallenge).mockResolvedValue([]);
    const { wizard } = await startLive();
    const gate = await findGate();
    const pending = useProbeStore.getState().placement;

    act(() => useWorkspaceStore.setState({ activeProjectId: 'p-2' }));
    expect((await within(gate).findByTestId('placement-stale')).textContent).toBe(PLACEMENT_STALE_NOTE);
    const confirm = within(gate).getByRole('button', { name: '确认并继续' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    await act(async () => {
      await pending?.confirm();
    });
    expect(liveCalls()).toHaveLength(1);

    fireEvent.click(within(wizard).getByRole('button', { name: '关闭初始化向导（Esc）' }));
    await waitFor(() => expect(screen.queryByTestId('onboarding-wizard')).toBeNull());
    expect(useProbeStore.getState().placement).toBeNull();
    expect(document.querySelector(GATE)).toBeNull();
    expect(liveCalls()).toHaveLength(1);
  });

  it('首发在途时关闭向导：迟到的放置挑战静默丢弃，不发布到探针槽位', async () => {
    let reject!: (reason: unknown) => void;
    hub.ipc.cliProbe
      .mockResolvedValueOnce([])
      .mockImplementationOnce(() => new Promise((_, fail) => (reject = fail)));
    const { wizard } = await startLive();
    await waitFor(() => expect(liveCalls()).toHaveLength(1));
    expect(useProbeStore.getState().running).toBe('live-local');

    fireEvent.click(within(wizard).getByRole('button', { name: '关闭初始化向导（Esc）' }));
    await waitFor(() => expect(screen.queryByTestId('onboarding-wizard')).toBeNull());
    await act(async () => {
      reject(placementChallenge);
      await new Promise((done) => setTimeout(done, 0));
    });
    await act(async () => {
      await new Promise((done) => setTimeout(done, 20));
    });
    expect(useProbeStore.getState().placement).toBeNull();
    expect(useProbeStore.getState().running).toBeNull();
    expect(liveCalls()).toHaveLength(1);
  });
});
