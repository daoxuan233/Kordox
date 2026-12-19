// M4-M01 壳平台屏内回归（globalThis.Capacitor 注入一个契约正确的 KordoxPlatform 替身：share = true，本设备无 Passkey 路径）：
// ④ #/race 关闭态：DOM 无复制 / 分享控件，注入的原生 KordoxPlatform.share 调用 0 次（V4-05 ②③ 手机部分）；开启态经
//    原生系统分享面板（native-sheet），文本原样；
// ② T2：平台 webauthn.path = 'none' 时，所见即所签屏放行后不弹任何 Passkey、不发第二段，横幅显示「请在桌面确认」。
// 本文件的平台记忆化（getPlatform）只在首次调用时建立：Capacitor 替身须在任何调用之前注入（beforeAll）。

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetLiveState, startLive } from '../../src/app/live';
import * as liveRuntimeModule from '../../src/app/live-runtime';
import { approveSigning as approveLiveSigning, liveFlowStore, resetLiveUi, runConfirmable } from '../../src/app/live-ui';
import { routeStore } from '../../src/app/router';
import { resetUiState } from '../../src/app/ui-state';
import { AppShell } from '../../src/components/AppShell';
import { FlowBanner } from '../../src/components/ui/LiveBits';
import { getPlatform } from '../../src/platform';
import { FakeClock } from '../../src/transport/fake-transport';
import { isSecondStage, liveGateway, NOW, provisionedStore, random, RP_ID, type Responder } from './support/live-gateway';
import { at, connected, FLOW_TIMEOUT, LAZY, ok, resetEventSeq, script, twoStage } from './support/live-harness';

const SHARE_TEXT = '赛马战绩：family-a 胜出';

const nativeShare = vi.fn(async () => ({ shared: true }));
const plugin = {
  getCapabilities: vi.fn(async () => ({
    contract: 1,
    sdkInt: 34,
    webauthn: { path: 'none', reason: 'unsupported-runtime' },
    push: { mode: 'none', reason: 'no-distributor' },
    share: true,
  })),
  credentialsCreate: vi.fn(async () => ({ responseJson: '{}' })),
  credentialsGet: vi.fn(async () => ({ responseJson: '{}' })),
  credentialsCancel: vi.fn(async () => undefined),
  pushEnable: vi.fn(async () => ({ state: 'no-distributor' })),
  pushTakeEndpoint: vi.fn(async () => ({ endpoint: null })),
  pushDisable: vi.fn(async () => ({ state: 'unregistered' })),
  share: nativeShare,
  addListener: vi.fn(async () => ({ remove: async () => undefined })),
};

const REPORT = {
  schema: 'kordox.race-report/1',
  date: '2026-12-17',
  window: null,
  outcome: 'winner',
  windowEnded: true,
  seats: [],
  tests: { valid: 2, flaky: 0, invalid: 0 },
  adversarialInsufficient: false,
  winner: null,
  evidence: null,
  truncated: false,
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
  nativeShare.mockClear();
});

afterEach(() => {
  cleanup();
  resetLiveState();
  resetLiveUi();
  resetUiState();
});

/** 已配对设备启动 live（不注入 Passkey 替身：凭据一律经 platform.credentials）。 */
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

async function openRace(runId: string): Promise<HTMLElement> {
  act(() => {
    window.location.hash = `#/race?run=${runId}`;
    routeStore.set({ route: 'race' });
  });
  render(<AppShell />);
  return at('race');
}

describe('shell platform with a healthy bridge', () => {
  it('handshakes once and reports the native capabilities', async () => {
    const platform = await getPlatform();
    expect(platform.kind).toBe('android-shell');
    expect(platform.capabilities).toEqual({
      kind: 'android-shell',
      webauthn: { path: 'none', reason: 'unsupported-runtime' },
      push: { mode: 'none', reason: 'no-distributor' },
      share: 'native-sheet',
    });
    expect(platform.serviceWorker).toBe(false);
    expect(plugin.getCapabilities).toHaveBeenCalledTimes(1);
  });

  it(
    '④ closed race report: no copy / share control and the native KordoxPlatform.share spy is never called',
    async () => {
      await bootShell(script({ 'race.report.get': () => ok({ report: REPORT, reportState: 'disabled', shareText: SHARE_TEXT }) }));
      const view = await openRace('run-1');
      await waitFor(() => expect(screen.getByRole('article', { name: '赛马战绩卡' })).toBeTruthy(), LAZY);
      await getPlatform();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(screen.queryByRole('button', { name: '分享' })).toBeNull();
      expect(screen.queryByRole('button', { name: '复制摘要' })).toBeNull();
      expect(view.textContent).not.toMatch(/复制|分享/);
      expect(nativeShare).not.toHaveBeenCalled();
    },
    FLOW_TIMEOUT,
  );

  it(
    '④ open race report: 分享 goes to the native sheet with the host text verbatim',
    async () => {
      await bootShell(script({ 'race.report.get': () => ok({ report: REPORT, reportState: 'enabled', shareText: SHARE_TEXT }) }));
      await openRace('run-1');
      await waitFor(() => expect(screen.getByRole('button', { name: '分享' })).toBeTruthy(), LAZY);
      fireEvent.click(screen.getByRole('button', { name: '分享' }));
      await waitFor(() => expect(nativeShare).toHaveBeenCalledTimes(1), LAZY);
      expect(nativeShare).toHaveBeenCalledWith({ text: SHARE_TEXT });
    },
    FLOW_TIMEOUT,
  );

  it(
    '② T2 without a passkey path: no assertion, no second stage, the banner says 请在桌面确认',
    async () => {
      const gateway = await bootShell(script({ 'decision.resolve': twoStage({ choice: 'proceed' }) }));
      const pending = runConfirmable(
        'decision.resolve',
        { runId: 'run-1', decisionId: 'dec-1', expectedRev: 3, choice: 'proceed' },
        { title: '拍板', returnTo: 'decision' },
      );
      await waitFor(() => expect(liveFlowStore.get().awaiting).toBe(true), LAZY);
      await act(async () => {
        await approveLiveSigning();
      });
      expect(await pending).toBeNull();
      expect(liveFlowStore.get()).toMatchObject({ outcome: 'refused', submitting: false, awaiting: false, approving: false });
      expect(liveFlowStore.get().message).toContain('请在桌面确认');
      expect(gateway.requests('decision.resolve').filter(isSecondStage)).toHaveLength(0);
      expect(plugin.credentialsGet).not.toHaveBeenCalled();
      render(<FlowBanner route="decision" />);
      expect(screen.getByRole('alert').textContent).toContain('请在桌面确认');
    },
    FLOW_TIMEOUT,
  );
});
