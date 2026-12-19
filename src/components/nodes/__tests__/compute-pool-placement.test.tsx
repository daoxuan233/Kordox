/**
 * 算力池 · 实时探针放置确认（M1-F04 R2 · M02）组件级测试：真实渲染 ComputePoolTab（ProbeSection）。
 *
 * - 用户经二次确认发起实测连通 → cli_probe 首次以 CONFIRMATION_REQUIRED · placement_confirm 拒绝 → 懒加载统一确认面板
 *   （ConfirmGate），且免费体检 / 实测连通按钮占用（禁用并说明原因）；
 * - 点击「确认并继续」→ cli_probe 收到原冻结请求 + 服务端 confirm 并成功，面板收敛、按钮解除占用；
 * - 挂起期间切换项目 → 确认面板转失效态（按钮禁用并说明原因），点击与旧句柄都不再发出请求，探测按钮解除占用。
 *
 * IPC 经 vi.mock 替换 src/ipc/client 与 src/ipc/events（组件只经 state 层 → client.ts 访问后端，G0）。
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliProbeReq, CliProbeResult, CliStatus, NodeStatus } from '../../../ipc/types';
import { resetAliasesStore } from '../../../state/aliases';
import { resetCliStatusStore, useCliStatusStore } from '../../../state/cliStatus';
import { resetCustomDriversStore } from '../../../state/customDrivers';
import { resetPolicyStore } from '../../../state/policy';
import { resetProbeStore, useProbeStore } from '../../../state/probe';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { ShellContext, type ShellContextValue } from '../../../state/shell';
import { resetUiStore } from '../../../state/ui';
import { PLACEMENT_LIVE_BATCH_NOTE, PLACEMENT_STALE_NOTE, PLACEMENT_TARGETS_COPY } from '../../composer/PlacementConfirmPanel';
import { ComputePoolTab, PROBE_PLACEMENT_LOCK, probePlacementTarget } from '../ComputePoolTab';

const hub = vi.hoisted(() => {
  const fns: Record<string, ReturnType<typeof vi.fn>> = {};
  // 未显式编排的命令一律按「尚未实现」拒绝（懒加载的子面板各自读取，失败时静默）
  const ipc = new Proxy(fns, {
    get: (target, key: string) =>
      (target[key] ??= vi.fn(() => Promise.reject({ code: 'NOT_IMPLEMENTED', message: 'n/a', retryable: false }))),
  });
  return { fns, ipc };
});

vi.mock('../../../ipc/client', () => ({
  ipc: hub.ipc,
  captureIpcBackendGuard: () => () => true,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

vi.mock('../../../ipc/events', () => ({
  useIpcEvent: () => undefined,
}));

vi.setConfig({ testTimeout: 15_000 });
const CHUNK_WAIT = { timeout: 5000 } as const;

const T = Date.UTC(2026, 11, 13, 1, 0, 0);
const DIGEST_A = 'a'.repeat(64);

function cli(executable: string): CliStatus {
  return {
    executable,
    display: executable,
    resolvedPath: `D:\\bin\\${executable}.exe`,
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
  };
}

const CLI: CliStatus[] = [cli('agy'), cli('codex')];

const LOCAL_NODE: NodeStatus = {
  id: 'local',
  display: '本机',
  runner: 'local',
  enabled: true,
  online: true,
  agents: ['agy', 'codex'],
  providers: ['google', 'openai'],
  runningSpans: 0,
  lastProbeAt: T,
  detail: null,
};

/** cli_probe 整体以放置确认拒绝（扁平 detail，附结构化目标）。 */
function challenge(digest: string) {
  return {
    code: 'CONFIRMATION_REQUIRED',
    message: 'Confirmation required',
    retryable: false,
    detail: {
      reason: 'placement_confirm',
      tier: 't2',
      summary: 'Confirm execution on the selected device',
      digest,
      targets: [
        { ruleId: 'r-1', provider: 'google', executable: 'agy', model: null, deviceId: null, local: true, digest: 'd-1' },
        { ruleId: 'r-1', provider: 'openai', executable: 'codex', model: 'gpt-5-codex', deviceId: null, local: true, digest: 'd-2' },
      ],
    },
  };
}

function cliRow(executable: string): CliProbeResult {
  return {
    executable,
    ok: true,
    live: true,
    version: `${executable} 1.0`,
    resolvedPath: `D:\\bin\\${executable}.exe`,
    programKind: null,
    errorCode: null,
    detail: null,
    durationMs: 120,
    probedAt: T,
  };
}

const SHELL: ShellContextValue = {
  boot: {
    phase: 'ready',
    info: { version: '1.0.0+test', ipcVersion: 1, dataDir: '', dbPath: '', aliasesPath: '', platform: 'windows-x86_64 (test)' },
    hints: null,
    settings: null,
    settingsError: null,
  },
  mode: 'mock',
  firstPaint: null,
  readyError: null,
  fonts: 'loaded',
  retryBoot: () => undefined,
};

const probeCalls = (): CliProbeReq[] => (hub.fns.cliProbe?.mock.calls ?? []).map((call) => call[0] as CliProbeReq);

function renderPool() {
  return render(
    <ShellContext.Provider value={SHELL}>
      <ComputePoolTab />
    </ShellContext.Provider>,
  );
}

/** 经二次确认发起「实测连通 · 仅本机」，等首发收到放置挑战后懒加载的确认面板出现。 */
async function startLiveAndOpenGate(): Promise<HTMLElement> {
  const local = await screen.findByRole('button', { name: '仅本机（agy / codex）' });
  fireEvent.click(local);
  fireEvent.click(screen.getByRole('button', { name: '确认实测连通（消耗模型额度）' }));
  return waitFor(() => {
    const gate = document.querySelector<HTMLElement>('[role="alertdialog"][data-reason="placement_confirm"]');
    if (!gate) throw new Error('放置确认面板尚未出现');
    return gate;
  }, CHUNK_WAIT);
}

beforeEach(() => {
  for (const fn of Object.values(hub.fns)) fn.mockReset();
  resetCliStatusStore();
  resetAliasesStore();
  resetPolicyStore();
  resetProbeStore();
  resetCustomDriversStore();
  resetWorkspaceStore();
  resetUiStore();
  window.history.replaceState(null, '', '/');
  useWorkspaceStore.setState({ activeProjectId: 'p-1', activeSessionId: 's-1' });
  useCliStatusStore.setState({ status: 'ready', cli: CLI, nodes: [LOCAL_NODE], cliError: null, nodesError: null });
  hub.ipc.cliStatus.mockImplementation(() => Promise.resolve(CLI));
  hub.ipc.nodeStatus.mockImplementation(() => Promise.resolve([LOCAL_NODE]));
});

afterEach(() => {
  cleanup();
  resetProbeStore();
  resetWorkspaceStore();
});

describe('算力池 · 实时探针放置确认（M02 · 组件级）', () => {
  it('目标描述：探测范围 + 工具名（纯函数）', () => {
    expect(probePlacementTarget('live-local', ['agy', 'codex'])).toBe('本机 · agy、codex');
    expect(probePlacementTarget('live-remote', ['agy', 'ssh'])).toBe('本机与远端设备 · agy、ssh');
    expect(probePlacementTarget('passive', [])).toBe('本机工具');
  });

  it('首发收到 placement_confirm → 渲染 ConfirmGate 且探测按钮占用；确认 → 冻结请求 + confirm 重发并成功，面板收敛', async () => {
    hub.ipc.cliProbe.mockRejectedValueOnce(challenge(DIGEST_A)).mockResolvedValueOnce([cliRow('agy'), cliRow('codex')]);
    renderPool();
    const gate = await startLiveAndOpenGate();

    expect(probeCalls()).toEqual([{ live: true, executables: ['agy', 'codex'] }]);
    // 统一确认面板：操作 = 探测方式，对象 = 脱敏的中文目标描述；结构化目标直接出现在 DOM 文本中
    expect(gate.textContent).toContain('实测连通 · 仅本机');
    expect(gate.textContent).toContain('本机 · agy、codex');
    const targets = within(gate).getByTestId('placement-targets');
    expect(targets.textContent).toContain(PLACEMENT_TARGETS_COPY.pending);
    expect(within(targets).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '本机 · agy · 厂商 google',
      '本机 · codex · 厂商 openai · 模型 gpt-5-codex',
    ]);
    expect(gate.textContent).not.toMatch(/CONFIRMATION_REQUIRED|placement_confirm/);
    // 实测连通整批探测（NEW-M02 · DEC-04）：明示同批免确认工具可能已被调用一次，确认重发会再次执行并额外消耗额度
    expect(within(gate).getByTestId('placement-live-batch').textContent).toBe(PLACEMENT_LIVE_BATCH_NOTE);

    // 挂起期间：免费体检 / 实测连通一律禁用并说明原因（重新探测不得覆盖挂起的挑战）
    const passive = screen.getByRole('button', { name: '免费体检' }) as HTMLButtonElement;
    const local = screen.getByRole('button', { name: '仅本机（agy / codex）' }) as HTMLButtonElement;
    expect(passive.disabled).toBe(true);
    expect(local.disabled).toBe(true);
    expect(local.title).toBe(PROBE_PLACEMENT_LOCK);
    fireEvent.click(passive);
    expect(probeCalls()).toHaveLength(1);

    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));
    await waitFor(() => expect(probeCalls()).toHaveLength(2));
    const [first, resend] = probeCalls();
    expect(resend).toEqual({ ...first, confirm: { reason: 'placement_confirm', digest: DIGEST_A } });

    await waitFor(() => expect(document.querySelector('[data-reason="placement_confirm"]')).toBeNull());
    await screen.findByText(/上次实测连通 · 仅本机/);
    expect(useProbeStore.getState().placement).toBeNull();
    expect((screen.getByRole('button', { name: '免费体检' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: '仅本机（agy / codex）' }) as HTMLButtonElement).disabled).toBe(false);
    expect(probeCalls()).toHaveLength(2);
  });

  it('挂起期间切换项目：确认面板转失效态、确认按钮禁用并说明原因，点击与旧句柄都不再发请求；探测按钮解除占用', async () => {
    hub.ipc.cliProbe.mockRejectedValueOnce(challenge(DIGEST_A)).mockResolvedValue([cliRow('agy')]);
    renderPool();
    const gate = await startLiveAndOpenGate();
    const before = useProbeStore.getState().placement;
    expect(before?.stale).toBe(false);

    act(() => useWorkspaceStore.setState({ activeProjectId: 'p-2' }));
    const note = await within(gate).findByTestId('placement-stale');
    expect(note.textContent).toBe(PLACEMENT_STALE_NOTE);
    const confirm = within(gate).getByRole('button', { name: '确认并继续' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    await act(async () => {
      await before?.confirm();
      await useProbeStore.getState().placement?.confirm();
    });
    expect(probeCalls()).toHaveLength(1);

    // 失效后不再占用：可以放弃后重新发起探测
    expect((screen.getByRole('button', { name: '仅本机（agy / codex）' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(within(gate).getByRole('button', { name: '放弃' }));
    await waitFor(() => expect(document.querySelector('[data-reason="placement_confirm"]')).toBeNull());
    expect(useProbeStore.getState().placement).toBeNull();
    expect(probeCalls()).toHaveLength(1);
  });

  it('R2 · 免费体检（passive）收到放置挑战：不显示整批实测的额外消耗提示（只有实测连通才会调用模型）', async () => {
    hub.ipc.cliProbe.mockRejectedValueOnce(challenge(DIGEST_A));
    renderPool();
    fireEvent.click(await screen.findByRole('button', { name: '免费体检' }));
    const gate = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[role="alertdialog"][data-reason="placement_confirm"]');
      if (!found) throw new Error('放置确认面板尚未出现');
      return found;
    }, CHUNK_WAIT);
    expect(useProbeStore.getState().placement?.mode).toBe('passive');
    expect(probeCalls()).toEqual([{ live: false }]);
    expect(within(gate).queryByTestId('placement-live-batch')).toBeNull();
    expect(gate.textContent).not.toContain(PLACEMENT_LIVE_BATCH_NOTE);
  });
});
