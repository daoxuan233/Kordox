/**
 * FE-03 截图就绪标记单测（state/boot.ts · useBootSequence）：
 * - boot 就绪即由启动序列发起侧栏的 project_list + session_list 与 cli_status + node_status 读取（不挂载侧栏组件）；
 * - 读取落定（成功或失败）之前 screenReady = false，落定之后才为 true（scripts/fe-screens.ps1 -Strict 轮询该标记）；
 * - boot 失败时不发起任何侧栏读取，screenReady 照常落定（失败页同样可截图）。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（测试不直接引用开发态 mock 目录，G0）。
 */

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetBoot, resetFirstPaint, useBootSequence } from '../boot';
import { resetCliStatusStore, useCliStatusStore } from '../cliStatus';
import { resetWorkspaceStore, useWorkspaceStore } from '../projects';

const fake = vi.hoisted(() => {
  const ipc = {
    appInfo: vi.fn(async () => ({
      version: '1.0.0+test',
      ipcVersion: 1,
      dataDir: '',
      dbPath: '',
      aliasesPath: '',
      platform: 'windows-x86_64 (test)',
    })),
    settingsGet: vi.fn(async () => ({
      theme: 'dark',
      sidebarCollapsed: false,
      drawerWidth: 396,
      debugDirectTarget: false,
    })),
    appMarkReady: vi.fn(async (_req: { firstPaintMs: number }) => undefined),
    projectList: vi.fn(async (): Promise<unknown[]> => []),
    sessionList: vi.fn(async (_req?: unknown): Promise<unknown[]> => []),
    cliStatus: vi.fn(async (): Promise<unknown[]> => []),
    nodeStatus: vi.fn(async (): Promise<unknown[]> => []),
  };
  return { ipc };
});

vi.mock('../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
  resetBoot();
  resetFirstPaint();
  resetWorkspaceStore();
  resetCliStatusStore();
});

afterEach(() => {
  cleanup();
  resetBoot();
  resetFirstPaint();
  resetWorkspaceStore();
  resetCliStatusStore();
});

describe('useBootSequence · FE-03 截图就绪标记', () => {
  it('boot 就绪即发起侧栏读取（无需挂载侧栏）；project_list 落定之前 screenReady=false，落定之后为 true', async () => {
    let releaseProjects: (value: unknown[]) => void = () => undefined;
    fake.ipc.projectList.mockImplementationOnce(
      () =>
        new Promise<unknown[]>((resolve) => {
          releaseProjects = resolve;
        }),
    );

    const { result } = renderHook(() => useBootSequence());
    await waitFor(() => expect(result.current.boot.phase).toBe('ready'));
    await waitFor(() => expect(result.current.firstPaint).not.toBeNull());
    await waitFor(() => expect(useCliStatusStore.getState().status).toBe('ready'));

    expect(fake.ipc.projectList).toHaveBeenCalledTimes(1);
    expect(fake.ipc.sessionList).toHaveBeenCalledTimes(1);
    expect(fake.ipc.cliStatus).toHaveBeenCalledTimes(1);
    expect(fake.ipc.nodeStatus).toHaveBeenCalledTimes(1);
    expect(useWorkspaceStore.getState().status).toBe('loading');
    expect(result.current.screenReady).toBe(false);

    await act(async () => {
      releaseProjects([]);
    });
    await waitFor(() => expect(result.current.screenReady).toBe(true));
    expect(useWorkspaceStore.getState()).toMatchObject({ status: 'ready', sessionsStatus: 'ready' });
    // 读取是幂等的：之后侧栏挂载时的同名调用不会重复请求
    await useWorkspaceStore.getState().load();
    await useCliStatusStore.getState().load();
    expect(fake.ipc.projectList).toHaveBeenCalledTimes(1);
    expect(fake.ipc.cliStatus).toHaveBeenCalledTimes(1);
  });

  it('侧栏读取失败同样算落定：screenReady=true，错误留给侧栏展示', async () => {
    const stub = { code: 'NOT_IMPLEMENTED', message: 'stub', retryable: false };
    fake.ipc.projectList.mockRejectedValueOnce(stub);
    fake.ipc.cliStatus.mockRejectedValueOnce(stub);

    const { result } = renderHook(() => useBootSequence());
    await waitFor(() => expect(result.current.screenReady).toBe(true));
    expect(useWorkspaceStore.getState().status).toBe('error');
    expect(useWorkspaceStore.getState().error?.code).toBe('NOT_IMPLEMENTED');
    expect(useCliStatusStore.getState()).toMatchObject({ status: 'ready' });
    expect(useCliStatusStore.getState().cliError?.code).toBe('NOT_IMPLEMENTED');
  });

  it('boot 失败：不发起任何侧栏读取，screenReady 照常落定', async () => {
    fake.ipc.appInfo.mockRejectedValueOnce({ code: 'DB_ERROR', message: 'database is locked', retryable: true });

    const { result } = renderHook(() => useBootSequence());
    await waitFor(() => expect(result.current.boot.phase).toBe('failed'));
    await waitFor(() => expect(result.current.screenReady).toBe(true));
    expect(fake.ipc.projectList).not.toHaveBeenCalled();
    expect(fake.ipc.sessionList).not.toHaveBeenCalled();
    expect(fake.ipc.cliStatus).not.toHaveBeenCalled();
    expect(fake.ipc.nodeStatus).not.toHaveBeenCalled();
  });
});
