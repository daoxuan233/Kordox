/**
 * FE-N2 ·「角色与席位」页（SeatsTab）组件测试：
 * - 4 台设备中 3 台装有 claude：在「中控」选 node-b 上的 Claude、在「执行」选 node-a 上的 Claude，保存时服务端要求两段确认（T2）：
 *   确认面板逐槽位列出变更；「确认保存」保持同一 requestId 携带 confirm 重发；「取消」不写入、草稿保留；
 * - CAS 冲突（DECISION_STALE · slot_seats_revision_conflict）：提示版本变化并重读最新配置，草稿保留，可在新版本上重新保存；
 * - 协作方案：缺工具的方案置灰并写明原因（点击无效）；套用方案只改草稿；后端诊断（issues）与设备不可用徽标按槽位显示。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（组件只经 state 层 → client.ts 访问后端；不引用开发态 mock 目录，G0）。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AliasSnapshot, AliasView, CliStatus, DeviceView, ExecutionSeat, NodeStatus, SlotSeatsView, WorkflowSlot } from '../../../ipc/types';
import { resetAliasesStore } from '../../../state/aliases';
import { resetCliStatusStore } from '../../../state/cliStatus';
import { SEAT_LOCAL_DEVICE } from '../../../state/seatInventory';
import { SLOT_ORDER, resetSlotSeatsStore } from '../../../state/slotSeats';
import { SeatsTab } from '../SeatsTab';

const ipcMock = vi.hoisted(() => ({
  exeCapsList: vi.fn(),
  deviceList: vi.fn(),
  cliStatus: vi.fn(),
  nodeStatus: vi.fn(),
  aliasesSnapshot: vi.fn(),
  slotSeatsGet: vi.fn(),
  slotSeatsSet: vi.fn(),
}));
vi.mock('../../../ipc/client', () => ({ ipc: ipcMock }));

vi.setConfig({ testTimeout: 15_000 });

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

function alias(id: string, executable: string, provider: string): AliasView {
  return { id, display: id, provider, executable, enabled: true, cliModel: null, efforts: [], notes: null };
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

/** 只含本页用到的字段（模型别名与可执行程序的厂商声明）。 */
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
  aliases: [alias('sonnet', 'claude', 'anthropic'), alias('gpt', 'codex', 'openai')],
  executables: [
    { id: 'claude', display: 'Claude Code', enabled: true, localEnabled: true, localDisabledReason: null, supportsProviders: ['anthropic'] },
    { id: 'codex', display: 'Codex CLI', enabled: true, localEnabled: true, localDisabledReason: null, supportsProviders: ['openai'] },
  ],
  runners: [],
  nodes: [],
} as unknown as AliasSnapshot;

const DIGEST = 'c7'.repeat(32);
const CHALLENGE = {
  code: 'CONFIRMATION_REQUIRED',
  message: 'Slot seat plan change requires confirmation',
  retryable: false,
  detail: { reason: 'policy_change', tier: 't2', summary: 'Slot seat plan change requires confirmation', digest: DIGEST },
};

function seat(executableId: string, aliasId: string, deviceId: string, effort: ExecutionSeat['effort'] = 'high'): ExecutionSeat {
  return { executableId, aliasId, effort, deviceId };
}

function view(revision: number, slots: Partial<Record<WorkflowSlot, ExecutionSeat[]>> = {}, issues: Partial<Record<WorkflowSlot, SlotSeatsView['slots'][number]['issues']>> = {}): SlotSeatsView {
  return { revision, slots: SLOT_ORDER.map((slot) => ({ slot, seats: slots[slot] ?? [], issues: issues[slot] ?? [] })) };
}

beforeEach(() => {
  resetSlotSeatsStore();
  resetAliasesStore();
  resetCliStatusStore();
  for (const fn of Object.values(ipcMock)) fn.mockReset();
  ipcMock.exeCapsList.mockResolvedValue({ entries: [], enabledModules: [] });
  ipcMock.deviceList.mockResolvedValue(DEVICES);
  ipcMock.cliStatus.mockResolvedValue(CLI);
  ipcMock.nodeStatus.mockResolvedValue(NODES);
  ipcMock.aliasesSnapshot.mockResolvedValue(SNAPSHOT);
  ipcMock.slotSeatsGet.mockResolvedValue(view(0));
});

afterEach(() => {
  cleanup();
  resetSlotSeatsStore();
});

/* ───────────────────────── helpers ───────────────────────── */

function row(slot: WorkflowSlot): HTMLElement {
  const el = document.querySelector<HTMLElement>(`tr[data-slot="${slot}"]`);
  if (!el) throw new Error(`槽位行 ${slot} 未渲染`);
  return el;
}

function cell(slot: WorkflowSlot, field: 'primary' | 'fallbacks' | 'issues'): HTMLElement {
  const el = row(slot).querySelector<HTMLElement>(`[data-field="${field}"]`);
  if (!el) throw new Error(`单元格 ${slot}.${field} 未渲染`);
  return el;
}

function radio(name: RegExp): HTMLElement {
  return screen.getByRole('radio', { name });
}

/** 渲染并等待席位配置、设备库存与别名快照都就绪（「全 Claude」方案变为可用）。 */
async function renderTab(): Promise<void> {
  render(<SeatsTab />);
  await screen.findByRole('table', { name: '逻辑槽位与执行席位' });
  await waitFor(() => expect(radio(/全 Claude/).getAttribute('aria-disabled')).toBeNull());
  await screen.findByText(/配置版本 \d+/);
}

/** 打开某槽位的调整区，选择可执行程序与设备后设为主席位。 */
function setPrimary(slot: WorkflowSlot, label: string, executableId: string, deviceId: string): void {
  fireEvent.click(within(row(slot)).getByRole('button', { name: `调整${label}席位` }));
  const editor = screen.getByRole('group', { name: `${label} · 调整席位` });
  fireEvent.change(within(editor).getByLabelText('席位可执行程序'), { target: { value: executableId } });
  fireEvent.change(within(editor).getByLabelText('席位设备'), { target: { value: deviceId } });
  fireEvent.click(within(editor).getByRole('button', { name: '设为主席位' }));
}

/* ───────────────────────── 用例 ───────────────────────── */

describe('SeatsTab · 4 台设备 3 台有 claude：逐槽位选择席位并保存', () => {
  it('中控用 node-b Claude、执行用 node-a Claude → 保存触发 T2 两段确认 → 同一 requestId 携带 confirm 重发', async () => {
    ipcMock.slotSeatsSet
      .mockRejectedValueOnce(CHALLENGE)
      .mockResolvedValueOnce(view(1, { controller: [seat('claude', 'sonnet', 'dev-lan-2')], executor: [seat('claude', 'sonnet', 'dev-lan-1')] }));
    await renderTab();
    expect(screen.getByRole('radio', { name: /自定义/ }).getAttribute('aria-checked')).toBe('true');
    for (const slot of SLOT_ORDER) expect(cell(slot, 'primary').textContent).toBe('自动匹配');
    expect((screen.getByRole('button', { name: '保存席位配置' }) as HTMLButtonElement).disabled).toBe(true);

    // 中控：设备选项按库存筛选（本机未装 claude → 暂不可用），选 node-b
    fireEvent.click(within(row('controller')).getByRole('button', { name: '调整中控席位' }));
    const controllerEditor = screen.getByRole('group', { name: '中控 · 调整席位' });
    const devices = within(controllerEditor).getByLabelText('席位设备') as HTMLSelectElement;
    expect([...devices.options].map((option) => [option.textContent, option.disabled])).toEqual([
      ['Claude · node-a', false],
      ['Claude · node-b', false],
      ['Claude · node-c', false],
      ['Claude · 本机（未检测到此程序）', true],
    ]);
    fireEvent.change(devices, { target: { value: 'dev-lan-2' } });
    fireEvent.click(within(controllerEditor).getByRole('button', { name: '设为主席位' }));
    expect(cell('controller', 'primary').textContent).toContain('Claude');
    expect(cell('controller', 'primary').textContent).toContain('sonnet · 高 @ node-b');
    expect(within(controllerEditor).getByTestId('seat-editor-note').textContent).toBe('中控的主席位已设为 Claude · sonnet · 高 @ node-b');

    // 执行：打开执行的调整区时中控的调整区收起；选 node-a
    setPrimary('executor', '执行', 'claude', 'dev-lan-1');
    expect(screen.queryByRole('group', { name: '中控 · 调整席位' })).toBeNull();
    expect(cell('executor', 'primary').textContent).toContain('sonnet · 高 @ node-a');
    expect(screen.getByTestId('seats-dirty').textContent).toBe('有未保存的修改（2 个槽位）');
    expect(ipcMock.slotSeatsSet).not.toHaveBeenCalled();

    // 保存：服务端要求确认 → T2 确认面板逐槽位列出变更
    fireEvent.click(screen.getByRole('button', { name: '保存席位配置' }));
    const gate = await screen.findByRole('alertdialog', { name: /保存角色与席位/ });
    expect(within(gate).getByTestId('confirm-gate-tier').textContent).toBe('T2');
    expect(within(gate).getByTestId('confirm-gate-facts').textContent).toContain('安全策略变更');
    const changes = within(within(gate).getByRole('list', { name: '本次变更' })).getAllByRole('listitem').map((item) => item.textContent);
    expect(changes).toEqual(['中控：自动匹配 → Claude · sonnet · 高 @ node-b', '执行：自动匹配 → Claude · sonnet · 高 @ node-a']);
    expect((screen.getByRole('button', { name: '等待确认…' }) as HTMLButtonElement).disabled).toBe(true);
    expect(ipcMock.slotSeatsSet).toHaveBeenCalledTimes(1);
    const first = ipcMock.slotSeatsSet.mock.calls[0][0];
    expect(first).toEqual({
      requestId: expect.any(String),
      expectedRevision: 0,
      slots: [
        { slot: 'controller', seats: [seat('claude', 'sonnet', 'dev-lan-2')] },
        { slot: 'executor', seats: [seat('claude', 'sonnet', 'dev-lan-1')] },
      ],
    });

    fireEvent.click(within(gate).getByRole('button', { name: '确认保存' }));
    await waitFor(() => expect(ipcMock.slotSeatsSet).toHaveBeenCalledTimes(2));
    expect(ipcMock.slotSeatsSet.mock.calls[1][0]).toEqual({ ...first, confirm: { reason: 'policy_change', digest: DIGEST } });
    expect((await screen.findByTestId('seats-saved')).textContent).toBe('已保存 · 配置版本 1。新的席位从下一次运行起生效。');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('seats-dirty').textContent).toBe('与已保存的配置一致');
    expect(cell('controller', 'primary').textContent).toContain('node-b');
    expect(cell('executor', 'primary').textContent).toContain('node-a');
    expect(screen.getByText(/配置版本 1 · 已指定 2 \/ 6 个槽位/)).toBeTruthy();
  });

  it('取消确认：不写入、草稿保留，可再次保存（新的 requestId）', async () => {
    ipcMock.slotSeatsSet.mockRejectedValueOnce(CHALLENGE).mockRejectedValueOnce(CHALLENGE);
    await renderTab();
    setPrimary('planner', '规划', 'codex', SEAT_LOCAL_DEVICE);
    fireEvent.click(screen.getByRole('button', { name: '保存席位配置' }));
    const gate = await screen.findByRole('alertdialog', { name: /保存角色与席位/ });
    fireEvent.click(within(gate).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(ipcMock.slotSeatsSet).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('seats-dirty').textContent).toBe('有未保存的修改（1 个槽位）');
    expect(cell('planner', 'primary').textContent).toContain('gpt · 高 @ 本机');

    fireEvent.click(screen.getByRole('button', { name: '保存席位配置' }));
    await screen.findByRole('alertdialog', { name: /保存角色与席位/ });
    expect(ipcMock.slotSeatsSet).toHaveBeenCalledTimes(2);
    expect(ipcMock.slotSeatsSet.mock.calls[1][0].requestId).not.toBe(ipcMock.slotSeatsSet.mock.calls[0][0].requestId);
  });

  it('CAS 冲突：提示版本变化并重读最新配置，草稿保留；在新版本上重新保存', async () => {
    ipcMock.slotSeatsGet.mockResolvedValueOnce(view(0)).mockResolvedValue(view(2, { verifier: [seat('codex', 'gpt', SEAT_LOCAL_DEVICE)] }));
    ipcMock.slotSeatsSet
      .mockRejectedValueOnce({
        code: 'DECISION_STALE',
        message: 'Slot seat plan revision changed; reload before saving',
        retryable: false,
        detail: { reason: 'slot_seats_revision_conflict', expectedRevision: 0, actualRevision: 2 },
      })
      .mockImplementationOnce((req: { slots: { slot: WorkflowSlot; seats: ExecutionSeat[] }[] }) =>
        Promise.resolve(view(3, Object.fromEntries(req.slots.map((entry) => [entry.slot, entry.seats])))),
      );
    await renderTab();
    fireEvent.click(radio(/全 Claude/));
    expect(screen.getByTestId('seats-notice').textContent).toBe(
      '已套用「全 Claude」：6 个槽位都由 Claude 担任 · 主席位 node-a · 备选 node-b、node-c。保存后生效。',
    );
    expect(radio(/全 Claude/).getAttribute('aria-checked')).toBe('true');
    expect(cell('verifier', 'fallbacks').textContent).toContain('node-b');

    fireEvent.click(screen.getByRole('button', { name: '保存席位配置' }));
    expect((await screen.findByTestId('seats-conflict')).textContent).toContain('（版本 0 → 2）');
    await screen.findByText(/配置版本 2 · 已指定 1 \/ 6 个槽位/);
    expect(ipcMock.slotSeatsGet).toHaveBeenCalledTimes(2);
    // 草稿保留：仍是「全 Claude」，可直接在新版本上重新保存
    expect(radio(/全 Claude/).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('seats-dirty').textContent).toBe('有未保存的修改（6 个槽位）');

    fireEvent.click(screen.getByRole('button', { name: '保存席位配置' }));
    await waitFor(() => expect(ipcMock.slotSeatsSet).toHaveBeenCalledTimes(2));
    expect(ipcMock.slotSeatsSet.mock.calls[1][0]).toMatchObject({ expectedRevision: 2 });
    expect(ipcMock.slotSeatsSet.mock.calls[1][0].slots).toHaveLength(6);
    expect((await screen.findByTestId('seats-saved')).textContent).toContain('配置版本 3');
    expect(screen.queryByTestId('seats-conflict')).toBeNull();
  });
});

describe('SeatsTab · 协作方案与诊断', () => {
  it('缺工具的方案置灰并写明原因；套用方案只改草稿；后端诊断与设备不可用徽标按槽位显示', async () => {
    ipcMock.slotSeatsGet.mockResolvedValue(
      view(
        3,
        { executor: [seat('codex', 'gpt', 'dev-ssh-3')] },
        {
          executor: [
            {
              seat: { executableId: 'codex', aliasId: 'gpt', deviceId: 'dev-ssh-3' },
              code: 'NODE_UNAVAILABLE',
              message: 'Seat device does not match the resolved node',
            },
          ],
        },
      ),
    );
    await renderTab();

    // 方案：全 Gemini 未接入 → 置灰（仍可聚焦）并写明原因，点击无效；混搭按轮换分配
    const gemini = radio(/全 Gemini/);
    expect(gemini.getAttribute('aria-disabled')).toBe('true');
    expect(gemini.textContent).toContain('尚未接入 Gemini 系列的命令行工具');
    fireEvent.click(gemini);
    expect(screen.queryByTestId('seats-notice')).toBeNull();
    expect(radio(/混搭/).textContent).toContain('中控、规划、综合、执行 → Claude；审查、验证 → Codex');
    expect(radio(/自定义/).getAttribute('aria-checked')).toBe('true');
    expect(radio(/自定义/).textContent).toContain('当前');

    // 后端诊断：按槽位显示中文标题，原文只作悬停提示；席位所在设备未检测到此程序时附徽标
    const issue = cell('executor', 'issues').querySelector<HTMLElement>('li[data-code="NODE_UNAVAILABLE"]');
    expect(issue?.textContent?.startsWith('Codex · gpt @ node-c：')).toBe(true);
    expect(issue?.getAttribute('title')).toBe('Seat device does not match the resolved node');
    expect(within(cell('executor', 'primary')).getByTestId('seat-chip-device').textContent).toBe('node-c：未检测到此程序');
    expect(cell('controller', 'issues').textContent).toBe('无');

    // 套用「全 Codex」只改草稿，不调用保存；放弃修改恢复已保存的配置
    fireEvent.click(radio(/全 Codex/));
    expect(radio(/全 Codex/).getAttribute('aria-checked')).toBe('true');
    expect(cell('controller', 'primary').textContent).toContain('gpt · 中 @ 本机');
    expect(cell('controller', 'fallbacks').textContent).toContain('node-a');
    expect(within(cell('executor', 'issues')).getByText('以上诊断针对已保存的配置，保存后重新诊断')).toBeTruthy();
    expect(ipcMock.slotSeatsSet).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '放弃修改' }));
    expect(cell('controller', 'primary').textContent).toBe('自动匹配');
    expect(cell('executor', 'primary').textContent).toContain('gpt · 高 @ node-c');
    expect(radio(/自定义/).getAttribute('aria-checked')).toBe('true');
  });

  it('调整区：添加备选（同一席位不重复）、上移设为主席位、改回自动匹配', async () => {
    await renderTab();
    setPrimary('reviewer', '审查', 'claude', 'dev-lan-1');
    const editor = screen.getByRole('group', { name: '审查 · 调整席位' });
    fireEvent.click(within(editor).getByRole('radio', { name: '添加为备选' }));
    fireEvent.change(within(editor).getByLabelText('席位设备'), { target: { value: 'dev-ssh-3' } });
    fireEvent.click(within(editor).getByRole('button', { name: '添加为备选' }));
    expect(within(editor).getByTestId('seat-editor-note').textContent).toBe('已添加第 1 个备选席位：Claude · sonnet · 高 @ node-c');
    // 同一工具 · 别名 · 设备不能重复
    fireEvent.click(within(editor).getByRole('button', { name: '添加为备选' }));
    expect(within(editor).getByTestId('seat-editor-note').textContent).toContain('这个席位已经在该槽位中');
    expect(cell('reviewer', 'fallbacks').textContent).toContain('node-c');

    const order = within(editor).getByRole('list', { name: '审查席位顺序' });
    fireEvent.click(within(within(order).getAllByRole('listitem')[1]).getByRole('button', { name: '上移席位' }));
    expect(cell('reviewer', 'primary').textContent).toContain('@ node-c');
    expect(cell('reviewer', 'fallbacks').textContent).toContain('@ node-a');

    fireEvent.click(within(editor).getByRole('button', { name: '改为自动匹配' }));
    expect(cell('reviewer', 'primary').textContent).toBe('自动匹配');
    expect(screen.getByTestId('seats-dirty').textContent).toBe('与已保存的配置一致');
  });

  it('读取失败：显示错误卡片，可重试', async () => {
    ipcMock.slotSeatsGet.mockRejectedValueOnce({ code: 'NOT_IMPLEMENTED', message: 'missing', retryable: false });
    render(<SeatsTab />);
    const retry = await screen.findByRole('button', { name: /重试/ });
    expect(screen.queryByRole('table', { name: '逻辑槽位与执行席位' })).toBeNull();
    fireEvent.click(retry);
    await screen.findByRole('table', { name: '逻辑槽位与执行席位' });
    expect(ipcMock.slotSeatsGet).toHaveBeenCalledTimes(2);
  });
});
