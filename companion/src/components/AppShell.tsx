// 应用壳：标题与连接状态胶囊、提示条、按路由懒加载的十二个交互屏（Suspense）与底部导航。
// 屏组件经 useStore 取普通值（不接触 signal）；诊断叠层在设置中开启后浮在各屏之上。
// live 模式（已配对）：胶囊显示真实路径（局域网 / Tailnet 直连、加密中继、重连中），点按进入设置查看路径链路；
// 收件箱徽标取 live 收件箱中手机可处理的卡片数；诊断叠层显示真实路径、事件序号与时间偏移。未配对保持演示态。
// Phase 1 R2：
// - 壳内兜底：离线（navigator.onLine = false）或电脑不可达（live 模式下连接已断开 / 出错 / 连接中超时）且没有已连上的
//   实时通道时，直接渲染本模块内的静态连接状态面板——它随预缓存的入口一起离线可用，不依赖任何 lazy 懒块；面板只有
//   「重新连接」与「重新扫码配对」入口，不挂载业务路由、不展示任何事项摘要（电脑不可达而网络仍在时放行配对与设置屏）；
// - 单一在途签署：签署在途时离开所见即所签屏即在顶部提示，等待本机确认期间底部导航停用（只能返回核对或放弃）。
// Phase 1 R3：
// - 断链判定覆盖「曾经连上、掉线后正在重连」：已配对且本会话内连上过电脑（liveResumeStore.connects > 0）之后，只要
//   不处于稳态已连接（连接中 / 重新加载中 / 断开 / 出错 / 连接中超时），业务路由一律不挂载、改渲染壳内面板，内存中
//   仍保留的旧快照与摘要不外露；冷启动首连期间（收件箱已清空、尚无业务数据）照常挂载路由以展示连接进度；
// - 收件箱数字徽标只在网络在线且（live 模式下）稳态已连接时显示：离线 / 断链 / 重连期间一律隐藏，绝不展示旧快照
//   算出的计数；配对与设置屏在电脑不可达而网络仍在时继续放行（重新配对、自吊销须可达）。
// Phase 1 R4：
// - 离线兜底不再等待传输断开：浏览器一报 offline（无论传输状态是否仍为 connected），立即改渲染壳内零业务数据的离线
//   面板——全部业务路由（含配对 / 设置）卸载、旧摘要不外露、收件箱徽标隐藏；online 事件到达后才恢复挂载。

import { DEMO_INBOX } from '../app/demo';
import { actionableCount } from '../app/inbox';
import { liveAuthStore, liveConnectionStore, liveReachStore, liveResumeStore, startLive } from '../app/live';
import { cancelSigning, liveFlowStore, livePathKind, useLiveMode } from '../app/live-ui';
import { go, routeStore, titleFor, type RouteId } from '../app/router';
import { createStore, useStore } from '../app/store';
import {
  cyclePath,
  dismissToast,
  inboxFeedStore,
  sessionStore,
  settingsStore,
  showToast,
  toastStore,
} from '../app/ui-state';
import { Suspense, useEffect } from '../ui/runtime';
import { SCREENS } from './screens';
import { PATH_LABEL } from './ui/labels';
import { RouteLink } from './ui/RouteLink';

const NAV: readonly { readonly id: RouteId; readonly label: string }[] = [
  { id: 'today', label: '今天' },
  { id: 'inbox', label: '收件箱' },
  { id: 'compose', label: '＋ 下发' },
  { id: 'settings', label: '设置' },
];

/** 手机上可以处理的收件箱卡片数（导航徽标）。 */
const PENDING = actionableCount(DEMO_INBOX.cards);

/** 电脑不可达而网络仍在时仍可进入的路由（配对与设置不展示事项内容，且自吊销须在此可达）。 */
const FALLBACK_EXEMPT: ReadonlySet<RouteId> = new Set<RouteId>(['pair', 'settings']);

function readOnline(): boolean {
  return globalThis.navigator?.onLine !== false;
}

/** 浏览器网络状态（online / offline 事件驱动）。 */
const networkStore = createStore<{ readonly online: boolean }>({ online: readOnline() });

function useNetworkWatch(): void {
  useEffect(() => {
    const sync = (): void => networkStore.set({ online: readOnline() });
    sync();
    globalThis.addEventListener('online', sync);
    globalThis.addEventListener('offline', sync);
    return () => {
      globalThis.removeEventListener('online', sync);
      globalThis.removeEventListener('offline', sync);
    };
  }, []);
}

function retryConnection(): void {
  networkStore.set({ online: readOnline() });
  if (liveAuthStore.get().paired) startLive().catch(() => undefined);
}

/** 壳内静态兜底面板：零业务数据，只给重试与配对入口。 */
function ConnectionFallback({ offline }: { readonly offline: boolean }) {
  return (
    <section class="card" aria-label="连接状态" data-fallback={offline ? 'offline' : 'unreachable'}>
      <h2 class="card-title">{offline ? '当前处于离线状态' : '暂时连不上电脑'}</h2>
      <p class="muted">
        {offline ? '网络恢复后再重试；离线时不显示任何事项内容。' : '需与电脑同网或开启中继；重新连上之前不显示任何事项内容。'}
      </p>
      <div class="actions">
        <button type="button" class="btn btn-primary" onClick={retryConnection}>
          重新连接
        </button>
        {!offline && (
          <RouteLink to="pair" class="btn btn-ghost">
            重新扫码配对
          </RouteLink>
        )}
      </div>
    </section>
  );
}

/** 签署在途而用户位于其他屏：明示锁定原因，并给出返回核对 / 放弃入口。 */
function SigningLockBanner({ awaiting }: { readonly awaiting: boolean }) {
  return (
    <section class="card" aria-label="签署进行中" data-sign-lock="true">
      <p class="muted">
        {awaiting ? '有一项签署等待你核对确认，完成或放弃后才能发起新的签署。' : '有一项签署正在提交，请稍候再发起新的签署。'}
      </p>
      {awaiting && (
        <div class="actions">
          <RouteLink to="sign" class="btn btn-primary">
            返回核对
          </RouteLink>
          <button type="button" class="btn btn-ghost" onClick={cancelSigning}>
            放弃本次签署
          </button>
        </div>
      )}
    </section>
  );
}

function DiagnosticsOverlay() {
  const connection = useStore(sessionStore, (state) => state.connection);
  return (
    <aside class="diag" aria-label="诊断叠层">
      <span>路径 {PATH_LABEL[connection.path]}</span>
      <span>往返 {connection.rttMs === null ? '—' : `${connection.rttMs} ms`}</span>
      <span>序号 {connection.seq}</span>
      <span>时间偏移 {connection.serverOffsetMs} ms</span>
    </aside>
  );
}

function LiveDiagnosticsOverlay() {
  const path = useStore(liveConnectionStore, (state) => livePathKind(state));
  const seq = useStore(inboxFeedStore, (state) => state.afterSeq);
  const offset = useStore(liveAuthStore, (state) => state.serverOffsetMs);
  return (
    <aside class="diag" aria-label="诊断叠层">
      <span>路径 {PATH_LABEL[path]}</span>
      <span>往返 —</span>
      <span>序号 {seq}</span>
      <span>时间偏移 {offset === null ? '—' : `${offset} ms`}</span>
    </aside>
  );
}

export function AppShell() {
  useNetworkWatch();
  const route = useStore(routeStore, (state) => state.route);
  const demoPath = useStore(sessionStore, (state) => state.connection.path);
  const livePath = useStore(liveConnectionStore, (state) => livePathKind(state));
  const phase = useStore(liveConnectionStore, (state) => state.phase);
  const unreachable = useStore(liveReachStore, (state) => state.unreachable);
  const everConnected = useStore(liveResumeStore, (state) => state.connects > 0);
  const online = useStore(networkStore, (state) => state.online);
  const livePending = useStore(inboxFeedStore, (state) => actionableCount(state.cards));
  const submitting = useStore(liveFlowStore, (state) => state.submitting);
  const awaiting = useStore(liveFlowStore, (state) => state.awaiting);
  const toast = useStore(toastStore, (state) => state.message);
  const diagnostics = useStore(settingsStore, (state) => state.diagnostics);
  const live = useLiveMode();
  const path = live ? livePath : demoPath;
  const connected = phase === 'connected';
  // 断链（未就绪）：断开 / 出错 / 连接中超时，或本会话内连上过之后掉线、正在重连（含「重新连接」触发的加载中）。
  const desktopDown = live && !connected && (unreachable || phase === 'closed' || phase === 'error' || everConnected);
  // 离线优先：浏览器一报 offline 即兜底（不等传输断开——offline 事件可能先于链路关闭到达）；电脑不可达时放行配对与设置。
  const fallback = !online || (desktopDown && !FALLBACK_EXEMPT.has(route));
  // 数字徽标只在在线且（live 模式下）稳态已连接时显示：离线 / 断链 / 重连期间绝不展示旧快照算出的计数。
  const pending = !online || (live && !connected) ? 0 : live ? livePending : PENDING;
  const signing = live && (submitting || awaiting);
  const navLocked = live && awaiting;
  const Current = SCREENS[route];

  return (
    <div class="shell">
      <header class="shell-header">
        <h1 class="shell-title">{titleFor(route)}</h1>
        {live ? (
          <button
            type="button"
            class={`conn-chip path-${path}`}
            aria-label={`当前连接：${PATH_LABEL[path]}，点按查看路径链路`}
            onClick={() => go('settings')}
          >
            <span class="status-dot" aria-hidden="true" />
            {PATH_LABEL[path]}
          </button>
        ) : (
          <button
            type="button"
            class={`conn-chip path-${path}`}
            aria-label={`当前连接：${PATH_LABEL[path]}，点按切换路径（演示）`}
            onClick={() => showToast(`已切换到${PATH_LABEL[cyclePath()]}`)}
          >
            <span class="status-dot" aria-hidden="true" />
            {PATH_LABEL[path]}
          </button>
        )}
      </header>
      {toast && (
        <div class="toast" role="status">
          <span>{toast}</span>
          <button type="button" class="btn btn-ghost" onClick={dismissToast}>
            知道了
          </button>
        </div>
      )}
      {diagnostics && (live ? <LiveDiagnosticsOverlay /> : <DiagnosticsOverlay />)}
      {signing && route !== 'sign' && <SigningLockBanner awaiting={awaiting} />}
      <main class="shell-main">
        {fallback ? (
          <ConnectionFallback offline={!online} />
        ) : (
          <Suspense fallback={<p class="muted loading">正在加载…</p>}>
            <Current />
          </Suspense>
        )}
      </main>
      <nav class="shell-nav" aria-label="主导航">
        {NAV.map((item) =>
          navLocked ? (
            <span
              key={item.id}
              class={item.id === 'compose' ? 'nav-link nav-compose' : 'nav-link'}
              aria-disabled="true"
              aria-current={item.id === route ? 'page' : undefined}
            >
              {item.label}
            </span>
          ) : (
            <RouteLink
              key={item.id}
              to={item.id}
              class={item.id === 'compose' ? 'nav-link nav-compose' : 'nav-link'}
              aria-current={item.id === route ? 'page' : undefined}
            >
              {item.label}
              {item.id === 'inbox' && pending > 0 && <span class="badge">{pending}</span>}
            </RouteLink>
          ),
        )}
      </nav>
    </div>
  );
}
