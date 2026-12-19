// M2-P02 Phase 1 R2 · MAJOR 8：壳内兜底面板（jsdom + @testing-library/preact 真渲染；内存网关，零网络 I/O）。
// navigator.onLine 在任何模块求值之前（vi.hoisted）即为离线：AppShell 的网络状态按真实冷启动口径初始化，
// 因此「冷启动离线」用例必须是本文件的第一个用例。
// - 冷启动离线：首帧即渲染壳内静态面板（随入口一起预缓存，不依赖任何懒块），从不挂载业务路由、不展示任何事项摘要，
//   离线时配对屏同样不放行；online 事件到达后才挂载路由；
// - 电脑不可达（连接中持续 UNREACHABLE_HINT_MS 仍未连上——冷启动即连不上，或会话中链路中断后重拨一直失败）：面板只给
//   「重新连接」与「重新扫码配对」，业务路由不挂载，内存中仍保留的旧收件箱摘要不外露；配对与设置屏放行；
//   电脑恢复并「重新连接」连上之后才重新挂载业务路由。
// Phase 1 R4 · MAJOR 8：浏览器先报 offline、传输状态仍为 connected——立即切入壳内离线面板（不等链路断开）：任何路由
//   （含配对 / 设置）都不挂载、旧摘要不外露、收件箱徽标隐藏；online 事件到达后才恢复挂载。

import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEMO_INBOX_EVENTS } from '../../src/app/demo';
import { inboxEventSummary } from '../../src/app/inbox';
import { liveConnectionStore, liveReachStore, resetLiveState, UNREACHABLE_HINT_MS } from '../../src/app/live';
import { resetLiveUi } from '../../src/app/live-ui';
import { go, routeStore, type RouteId } from '../../src/app/router';
import { inboxFeedStore, resetUiState } from '../../src/app/ui-state';
import { at, boot, connected, emit, FLOW_TIMEOUT, LAZY, navigate, renderApp, resetEventSeq } from './support/live-harness';

const network = vi.hoisted(() => {
  const state = { online: false };
  Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => state.online });
  return state;
});

const DECISION = {
  title: '选择缓存策略',
  tier: 't1',
  opens: 'decision',
  decisionId: 'dec-1',
  rev: 3,
  // 冻结的 DecisionChoiceKind 选项标识（未知标识在手机上一律丢弃，事项随之只读）。
  options: [{ id: 'adopt_claude', title: '方案 A：内存缓存', recommended: true }],
};

/** 不放行的业务路由：兜底期间切过去也只能看到面板。 */
const BUSINESS_ROUTES: readonly RouteId[] = ['today', 'inbox', 'decision', 'diff', 'evidence', 'resume', 'compose'];

/** 记录渲染期间挂载过的每一个业务屏（含随后又被卸下的）。 */
function watchMountedScreens(): { readonly mounted: string[]; stop(): void } {
  const mounted: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        for (const el of [node, ...node.querySelectorAll('[data-screen]')]) {
          const id = el.getAttribute('data-screen');
          if (id !== null) mounted.push(id);
        }
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return { mounted, stop: () => observer.disconnect() };
}

/** 给懒块足够的时间（即使被意外触发也会在此期间加载并挂载）。 */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

/** 只读 textContent：接受 render() 返回的 container（类型为 Element）。 */
function expectNoSummaries(container: Element): void {
  for (const event of DEMO_INBOX_EVENTS) expect(container.textContent).not.toContain(inboxEventSummary(event).title);
  expect(container.textContent).not.toContain(DECISION.title);
}

beforeEach(() => {
  resetEventSeq();
  resetLiveState();
  resetLiveUi();
  resetUiState();
  routeStore.set({ route: 'today' });
  window.location.hash = '';
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: false, json: async () => null })),
  );
});

afterEach(() => {
  cleanup();
  resetLiveState();
  resetLiveUi();
  resetUiState();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('MAJOR 8: a cold start while offline', () => {
  it('renders the precached in-shell panel from the first frame, never mounts a route and shows no summary until back online', async () => {
    const watch = watchMountedScreens();
    const { container } = renderApp('today');
    const panel = container.querySelector('[data-fallback="offline"]') as HTMLElement | null;
    expect(panel).not.toBeNull();
    expect(within(panel as HTMLElement).getByRole('heading', { name: '当前处于离线状态' })).toBeTruthy();
    expect(within(panel as HTMLElement).getByRole('button', { name: '重新连接' })).toBeTruthy();
    expect(within(panel as HTMLElement).queryByRole('link', { name: '重新扫码配对' })).toBeNull();

    // 离线时任何路由（含配对）都只显示面板；「重新连接」不改变离线事实。
    for (const route of [...BUSINESS_ROUTES, 'pair', 'settings'] as const) {
      act(() => go(route));
      expect(container.querySelector('[data-fallback="offline"]')).not.toBeNull();
    }
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }));
    await settle();
    expect(container.querySelector('[data-fallback="offline"]')).not.toBeNull();
    expect(container.querySelector('[data-screen]')).toBeNull();
    expect(watch.mounted).toEqual([]);
    expectNoSummaries(container);

    // 网络恢复：online 事件到达后才挂载路由。
    network.online = true;
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await at('settings');
    expect(container.querySelector('[data-fallback]')).toBeNull();
    watch.stop();
  });
});

describe('MAJOR 8: the desktop is unreachable', () => {
  beforeEach(() => {
    network.online = true;
  });

  it(
    'a cold start that never reaches the desktop swaps the route for the panel once the unreachable hint fires',
    async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      const h = await boot({ reachable: false });
      await waitFor(() => expect(liveConnectionStore.get().phase).toBe('connecting'), LAZY);
      const { container } = renderApp('inbox');
      await at('inbox');

      act(() => {
        vi.advanceTimersByTime(UNREACHABLE_HINT_MS);
      });
      expect(liveReachStore.get().unreachable).toBe(true);
      const panel = container.querySelector('[data-fallback="unreachable"]') as HTMLElement | null;
      expect(panel).not.toBeNull();
      expect(within(panel as HTMLElement).getByRole('heading', { name: '暂时连不上电脑' })).toBeTruthy();
      expect(within(panel as HTMLElement).getByRole('button', { name: '重新连接' })).toBeTruthy();
      expect(within(panel as HTMLElement).getByRole('link', { name: '重新扫码配对' })).toBeTruthy();
      expect(container.querySelector('[data-screen]')).toBeNull();
      expectNoSummaries(container);
      expect(h.gateway.sessions).toHaveLength(0);
    },
    FLOW_TIMEOUT,
  );

  it(
    'after the link drops and redials keep failing, the panel replaces every business route and hides the stale inbox; pair and settings stay reachable; reconnecting restores the routes',
    async () => {
      const h = await boot();
      await emit(h.gateway, 'run-1', DECISION);
      const { container } = renderApp('today');
      await at('today');
      await waitFor(() => expect(container.textContent).toContain(DECISION.title), LAZY);

      // 电脑离线：当前链路中断，随后每次重拨都失败；连接中持续到提示计时到点。
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      h.desktop.reachable = false;
      act(() => h.links[h.links.length - 1].close());
      await waitFor(() => expect(liveConnectionStore.get().phase).toBe('connecting'), LAZY);
      act(() => {
        vi.advanceTimersByTime(UNREACHABLE_HINT_MS);
      });
      expect(liveReachStore.get().unreachable).toBe(true);

      const watch = watchMountedScreens();
      expect(container.querySelector('[data-fallback="unreachable"]')).not.toBeNull();
      expect(container.querySelector('[data-screen]')).toBeNull();
      // 旧摘要仍在内存（快照与事件不因断线清空），但一律不外露。
      expect(inboxFeedStore.get().events.length).toBeGreaterThan(0);
      expectNoSummaries(container);
      for (const route of BUSINESS_ROUTES) {
        act(() => go(route));
        expect(container.querySelector('[data-fallback="unreachable"]')).not.toBeNull();
      }
      await settle();
      expect(watch.mounted).toEqual([]);
      expectNoSummaries(container);

      // 配对与设置放行（重新配对、自吊销须在此可达）。
      await navigate('settings');
      expect(screen.getByRole('button', { name: '本机退出并吊销' })).toBeTruthy();
      await navigate('pair');
      act(() => go('inbox'));
      expect(container.querySelector('[data-fallback="unreachable"]')).not.toBeNull();
      watch.stop();

      // 电脑恢复：「重新连接」立即重拨，连上之后才重新挂载业务路由。
      h.desktop.reachable = true;
      fireEvent.click(screen.getByRole('button', { name: '重新连接' }));
      await connected(h.gateway, 2);
      await at('inbox');
      expect(container.querySelector('[data-fallback]')).toBeNull();
      expect(liveReachStore.get().unreachable).toBe(false);
    },
    FLOW_TIMEOUT,
  );
});

describe('R4 MAJOR 8: the browser reports offline while the transport still says connected', () => {
  beforeEach(() => {
    network.online = true;
  });

  it(
    'swaps every route (pair and settings included) for the offline panel at once, hiding the stale summaries and the inbox badge',
    async () => {
      const h = await boot();
      await emit(h.gateway, 'run-1', DECISION);
      const { container } = renderApp('today');
      await at('today');
      await waitFor(() => expect(container.textContent).toContain(DECISION.title), LAZY);
      await waitFor(() => expect(container.querySelector('.shell-nav .badge')).not.toBeNull(), LAZY);

      // offline 事件先于链路关闭到达：传输状态仍为 connected，兜底照样立即生效。
      network.online = false;
      act(() => {
        window.dispatchEvent(new Event('offline'));
      });
      expect(liveConnectionStore.get().phase).toBe('connected');
      expect(container.querySelector('[data-fallback="offline"]')).not.toBeNull();
      expect(container.querySelector('[data-screen]')).toBeNull();
      expect(container.querySelector('.shell-nav .badge')).toBeNull();
      expectNoSummaries(container);

      const watch = watchMountedScreens();
      for (const route of [...BUSINESS_ROUTES, 'pair', 'settings'] as const) {
        act(() => go(route));
        expect(container.querySelector('[data-fallback="offline"]')).not.toBeNull();
      }
      await settle();
      expect(watch.mounted).toEqual([]);
      expect(container.querySelector('[data-screen]')).toBeNull();
      expectNoSummaries(container);
      watch.stop();
      // 内存中的旧快照与事件仍在（离线不清空），只是一律不外露；传输状态始终未变。
      expect(inboxFeedStore.get().events.length).toBeGreaterThan(0);
      expect(liveConnectionStore.get().phase).toBe('connected');

      // 网络恢复：online 事件到达后才重新挂载路由与徽标。
      network.online = true;
      act(() => {
        window.dispatchEvent(new Event('online'));
      });
      await at('settings');
      expect(container.querySelector('[data-fallback]')).toBeNull();
      await waitFor(() => expect(container.querySelector('.shell-nav .badge')).not.toBeNull(), LAZY);
    },
    FLOW_TIMEOUT,
  );
});
