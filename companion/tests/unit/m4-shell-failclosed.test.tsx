// M4-M01 ②：壳平台 fail-closed 的屏内后果（globalThis.Capacitor 已报告 Android，KordoxPlatform 替身存在但契约不符 contract = 2）：
// - getPlatform() → kind 仍为 'android-shell'，webauthn / push / share 全不可用（'bridge-unavailable'），serviceWorker = false；
// - T2（decision.resolve）与部分 T3（worktree.discard + 4 位确认码）放行后均不弹 Passkey、不发第二段，横幅「请在桌面确认」；
// - 开启态赛马战绩同样不渲染复制 / 分享控件（share = 'none'），插件的任何方法（握手除外）调用 0 次。

import { act, cleanup, render, screen, waitFor } from '@testing-library/preact';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetLiveState, startLive } from '../../src/app/live';
import * as liveRuntimeModule from '../../src/app/live-runtime';
import { approveSigning as approveLiveSigning, liveFlowStore, resetLiveUi, runConfirmable } from '../../src/app/live-ui';
import { routeStore } from '../../src/app/router';
import { resetUiState } from '../../src/app/ui-state';
import { AppShell } from '../../src/components/AppShell';
import { getPlatform } from '../../src/platform';
import { FakeClock } from '../../src/transport/fake-transport';
import { isSecondStage, liveGateway, NOW, provisionedStore, random, RP_ID, type Responder } from './support/live-gateway';
import { at, connected, FLOW_TIMEOUT, LAZY, ok, resetEventSeq, script, twoStage } from './support/live-harness';

const plugin = {
  getCapabilities: vi.fn(async () => ({
    contract: 2,
    sdkInt: 34,
    webauthn: { path: 'webview' },
    push: { mode: 'unifiedpush' },
    share: true,
  })),
  credentialsCreate: vi.fn(async () => ({ responseJson: '{}' })),
  credentialsGet: vi.fn(async () => ({ responseJson: '{}' })),
  credentialsCancel: vi.fn(async () => undefined),
  pushEnable: vi.fn(async () => ({ state: 'pending' })),
  pushTakeEndpoint: vi.fn(async () => ({ endpoint: null })),
  pushDisable: vi.fn(async () => ({ state: 'unregistered' })),
  share: vi.fn(async () => ({ shared: true })),
  addListener: vi.fn(async () => ({ remove: async () => undefined })),
};

beforeAll(() => {
  (globalThis as { Capacitor?: unknown }).Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    Plugins: { KordoxPlatform: plugin },
  };
});

afterAll(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
});

beforeEach(() => {
  resetEventSeq();
  resetLiveState();
  resetLiveUi();
  resetUiState();
  routeStore.set({ route: 'today' });
  window.location.hash = '';
});

afterEach(() => {
  cleanup();
  resetLiveState();
  resetLiveUi();
  resetUiState();
});

async function bootShell(respond: Responder) {
  const gateway = liveGateway();
  gateway.respond = respond;
  const stores = await provisionedStore(gateway.keys);
  await startLive({
    load: async () => liveRuntimeModule,
    rpId: RP_ID,
    openKeyStore: () => stores.open(),
    dialer: gateway.dialer,
    clock: new FakeClock(NOW),
    now: () => NOW,
    random,
  });
  await connected(gateway);
  return gateway;
}

function expectUntouchedBridge(): void {
  for (const name of ['credentialsCreate', 'credentialsGet', 'credentialsCancel', 'pushEnable', 'share', 'addListener'] as const) {
    expect(plugin[name], name).not.toHaveBeenCalled();
  }
}

describe('② shell fail-closed (contract mismatch)', () => {
  it('getPlatform() keeps kind android-shell and disables every native capability', async () => {
    const platform = await getPlatform();
    expect(platform.kind).toBe('android-shell');
    expect(platform.serviceWorker).toBe(false);
    expect(platform.capabilities).toEqual({
      kind: 'android-shell',
      webauthn: { path: 'none', reason: 'bridge-unavailable' },
      push: { mode: 'none', reason: 'bridge-unavailable' },
      share: 'none',
    });
    expectUntouchedBridge();
  });

  it.each([
    [
      'T2 decision.resolve',
      'decision.resolve' as const,
      { runId: 'run-1', decisionId: 'dec-1', expectedRev: 3, choice: 'proceed' },
      { confirmCode: false },
    ],
    ['partial T3 worktree.discard', 'worktree.discard' as const, { worktreeId: 'wt-1', snapshot: true }, { confirmCode: true }],
  ])(
    '%s: no passkey prompt, no second stage, 请在桌面确认',
    async (_name, method, requestParams, options) => {
      const gateway = await bootShell(script({ [method]: twoStage({ target: 'demo' }, {}, options) }));
      const pending = runConfirmable(method, requestParams as never, { title: '签署', returnTo: 'diff' });
      await waitFor(() => expect(liveFlowStore.get().awaiting).toBe(true), LAZY);
      await act(async () => {
        await approveLiveSigning(options.confirmCode ? '1234' : undefined);
      });
      expect(await pending).toBeNull();
      expect(liveFlowStore.get().outcome).toBe('refused');
      expect(liveFlowStore.get().message).toContain('请在桌面确认');
      expect(gateway.requests(method).filter(isSecondStage)).toHaveLength(0);
      expectUntouchedBridge();
    },
    FLOW_TIMEOUT,
  );

  it(
    'an open race report still renders no copy / share control (share = none)',
    async () => {
      await bootShell(
        script({
          'race.report.get': () =>
            ok({
              report: {
                schema: 'kordox.race-report/1',
                date: '2026-12-17',
                window: null,
                outcome: 'inconclusive',
                windowEnded: true,
                seats: [],
                tests: { valid: 0, flaky: 0, invalid: 0 },
                adversarialInsufficient: true,
                winner: null,
                evidence: null,
                truncated: false,
              },
              reportState: 'enabled',
              shareText: '赛马战绩：未决出胜者',
            }),
        }),
      );
      act(() => {
        window.location.hash = '#/race?run=run-1';
        routeStore.set({ route: 'race' });
      });
      render(<AppShell />);
      const view = await at('race');
      await waitFor(() => expect(screen.getByRole('article', { name: '赛马战绩卡' })).toBeTruthy(), LAZY);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(view.textContent).not.toMatch(/复制|分享/);
      expectUntouchedBridge();
    },
    FLOW_TIMEOUT,
  );
});
