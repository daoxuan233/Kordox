/**
 * 启动序列（FE-00 链路 → FE-01 首帧兜底 → FE-02 设置对齐），由 App.tsx 驱动、AppShell 展示。
 *
 * 1. bootOnce：app_info（校验 ipcVersion）→ 开发态舞台提示 → settings_get。模块级缓存保证 StrictMode 的
 *    「挂载 → 卸载 → 再挂载」只调用一次；失败后由「重试」显式清除缓存。settings_get 失败不阻断启动
 *    （界面继续使用 localStorage 镜像，并以 Toast 提示；NOT_IMPLEMENTED 静默）。
 * 2. 成功渲染后的下一帧调用 app_mark_ready{ firstPaintMs }：rAF 为主；完全没有帧可等时（Edge headless 的
 *    --virtual-time-budget、最小化启动的 WebView）由 FIRST_PAINT_FALLBACK_MS 兜底定时器接手（scheduleAfterPaint）。
 *    触发路径写入 data-first-paint-via（raf | timeout）。
 * 3. 打包字体探测（useFontStatus）：FontFaceSet.load 主动确认 IBM Plex 已可用；超时如实记为 timeout。
 * 截图就绪标记 data-screen-ready = boot 终态 + 首帧上报结束 + 字体探测结束（scripts/fe-screens.ps1 轮询该标记）；
 * FE-03 起 boot 就绪时还要等侧栏的项目 / 会话树与 CLI 胶囊读取落定（成功或失败均可）；这两项读取也由本序列
 * 在 boot 就绪时发起（幂等），就绪标记不依赖侧栏组件是否挂载。
 */

import { useCallback, useEffect, useState } from 'react';
import { getDevUiHints, ipc } from '../ipc/client';
import { AppError, toAppError } from '../ipc/errors';
import { IPC_VERSION, type AppInfo, type DevUiHints, type Settings } from '../ipc/types';
import { isChatSettled, useChatStore } from './chat';
import { isCliStatusSettled, useCliStatusStore } from './cliStatus';
import { isWorkspaceSettled, useWorkspaceStore } from './projects';
import { hydrateReview } from './review';
import { useWriteIsolationStore } from './writeIsolation';

/* ───────────────────────── boot ───────────────────────── */

export interface BootResult {
  info: AppInfo;
  hints: DevUiHints | null;
  /** DB 设置；读取失败时为 null（见 settingsError）。 */
  settings: Settings | null;
  settingsError: AppError | null;
}

export type BootState =
  | { phase: 'booting' }
  | ({ phase: 'ready' } & BootResult)
  | { phase: 'failed'; error: AppError };

export type BootPhase = BootState['phase'];

let bootPromise: Promise<BootResult> | null = null;

/** app_info + 舞台提示 + settings_get，只调用一次（StrictMode 安全）。 */
export function bootOnce(): Promise<BootResult> {
  bootPromise ??= (async (): Promise<BootResult> => {
    const info = await ipc.appInfo();
    if (info.ipcVersion !== IPC_VERSION) {
      throw new AppError(
        'CLIENT_IPC_VERSION_MISMATCH',
        `IPC 版本不一致：后端 ipcVersion=${info.ipcVersion}，前端期望 ${IPC_VERSION}`,
        { detail: { backend: info.ipcVersion, frontend: IPC_VERSION } },
      );
    }
    const hints = await getDevUiHints();
    let settings: Settings | null = null;
    let settingsError: AppError | null = null;
    try {
      settings = await ipc.settingsGet();
      hydrateReview(settings.review);
      useWriteIsolationStore.getState().hydrate(settings.writeIsolation);
    } catch (error) {
      settingsError = toAppError(error);
    }
    return { info, hints, settings, settingsError };
  })();
  return bootPromise;
}

/** 清除 boot 缓存（「重试」与测试隔离使用）。 */
export function resetBoot(): void {
  bootPromise = null;
}

/* ───────────────────────── 首帧上报 ───────────────────────── */

/** 首帧上报由哪条路径触发：raf = 正常的下一帧；timeout = 没有帧可等，兜底定时器接手。 */
export type PaintTrigger = 'raf' | 'timeout';

export interface FirstPaintReport {
  ms: number;
  via: PaintTrigger;
}

let readyPromise: Promise<FirstPaintReport> | null = null;

/** 首帧耗时：优先取 first-contentful-paint，缺失时退回 performance.now()；取整（后端为整数毫秒）。 */
export function measureFirstPaintMs(): number {
  const entries =
    typeof performance.getEntriesByName === 'function'
      ? performance.getEntriesByName('first-contentful-paint')
      : [];
  const fcp = entries.length > 0 ? entries[0].startTime : 0;
  const ms = fcp > 0 ? fcp : performance.now();
  return Math.max(0, Math.round(ms));
}

/**
 * 首帧上报的兜底定时器时长。真实窗口里 rAF 在一个 vsync（约 16 ms）内就会到，兜底不会抢先；
 * 只有完全没有帧可等时才接手（headless 虚拟时间快进、隐藏 / 最小化的 WebView 暂停 rAF）。
 */
export const FIRST_PAINT_FALLBACK_MS = 250;

/** 在下一帧（或兜底定时器，取先到者）回调且只回调一次；返回取消函数（StrictMode 卸载 → 再挂载安全）。 */
export function scheduleAfterPaint(callback: (via: PaintTrigger) => void): () => void {
  let done = false;
  let frame: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = (): void => {
    done = true;
    if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    if (timer !== null) clearTimeout(timer);
  };
  const fire = (via: PaintTrigger): void => {
    if (done) return;
    cancel();
    callback(via);
  };
  if (typeof requestAnimationFrame === 'function') {
    frame = requestAnimationFrame(() => fire('raf'));
  }
  timer = setTimeout(() => fire('timeout'), FIRST_PAINT_FALLBACK_MS);
  return cancel;
}

/** app_mark_ready 只上报一次（第一个触发者决定 via）。 */
export function markReadyOnce(via: PaintTrigger): Promise<FirstPaintReport> {
  readyPromise ??= (async (): Promise<FirstPaintReport> => {
    const firstPaintMs = measureFirstPaintMs();
    await ipc.appMarkReady({ firstPaintMs });
    return { ms: firstPaintMs, via };
  })();
  return readyPromise;
}

/** 测试隔离：清除首帧上报缓存。 */
export function resetFirstPaint(): void {
  readyPromise = null;
}

/* ───────────────────────── 打包字体探测 ───────────────────────── */

export const FONT_PROBES = [
  { id: 'sans-400', family: 'IBM Plex Sans', weight: 400 },
  { id: 'sans-500', family: 'IBM Plex Sans', weight: 500 },
  { id: 'sans-600', family: 'IBM Plex Sans', weight: 600 },
  { id: 'sans-700', family: 'IBM Plex Sans', weight: 700 },
  { id: 'mono-400', family: 'IBM Plex Mono', weight: 400 },
  { id: 'mono-500', family: 'IBM Plex Mono', weight: 500 },
  { id: 'mono-600', family: 'IBM Plex Mono', weight: 600 },
] as const;

/** 单个探针：loaded = 打包字体可用；missing = 无匹配 @font-face 或加载失败；timeout = 超时未完成。 */
export type FontProbeState = 'loaded' | 'missing' | 'timeout';
/** null = 探测中；{} = 环境不支持 FontFaceSet。 */
export type FontStatus = Readonly<Record<string, FontProbeState>> | null;
/** 汇总写入 #app-root[data-fonts]，scripts/fe-screens.ps1 记入截图清单（-Strict 要求 loaded）。 */
export type FontSummary = 'pending' | 'loaded' | 'missing' | 'timeout' | 'unsupported';

/**
 * 字体探测超时。打包字体通常几十毫秒内即可加载完；超时仍未完成的探针如实记为 timeout（不冒充已加载），
 * 保证截图就绪标记必然落定。headless 的虚拟时间在网络请求进行中暂停推进，不会在下载途中被「快进」误触发。
 */
export const FONT_PROBE_TIMEOUT_MS = 4000;

/** 用 FontFaceSet.load 主动加载并确认打包字体可用（返回空数组 = 没有匹配的 @font-face，即回落系统字体）。 */
export function useFontStatus(): FontStatus {
  const [status, setStatus] = useState<FontStatus>(null);
  useEffect(() => {
    const fonts = typeof document === 'undefined' ? undefined : document.fonts;
    if (!fonts || typeof fonts.load !== 'function') {
      setStatus({});
      return undefined;
    }
    let active = true;
    const results: Partial<Record<string, FontProbeState>> = {};
    // 全部完成或超时，二者取先到者落定一次；超时时尚未返回的探针记为 timeout。
    // settle 只会被异步调用（定时器 / Promise 回调），此时下方的 const timer 早已初始化。
    const settle = (): void => {
      if (!active) return;
      active = false;
      clearTimeout(timer);
      setStatus(
        Object.fromEntries(
          FONT_PROBES.map((probe) => [probe.id, results[probe.id] ?? 'timeout'] as const),
        ),
      );
    };
    const timer = setTimeout(settle, FONT_PROBE_TIMEOUT_MS);
    Promise.all(
      FONT_PROBES.map((probe) =>
        fonts.load(`${probe.weight} 16px "${probe.family}"`, 'Aa').then(
          (faces) => {
            results[probe.id] = faces.length > 0 ? 'loaded' : 'missing';
          },
          () => {
            results[probe.id] = 'missing';
          },
        ),
      ),
    ).then(settle);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);
  return status;
}

export function summarizeFonts(status: FontStatus): FontSummary {
  if (status === null) return 'pending';
  const states = Object.values(status);
  if (states.length === 0) return 'unsupported';
  if (states.every((state) => state === 'loaded')) return 'loaded';
  return states.includes('timeout') ? 'timeout' : 'missing';
}

/* ───────────────────────── 组合 hook ───────────────────────── */

export interface BootSequence {
  boot: BootState;
  firstPaint: FirstPaintReport | null;
  readyError: AppError | null;
  fonts: FontSummary;
  /** boot 终态 + 首帧上报结束 + 字体探测结束。 */
  screenReady: boolean;
  retry: () => void;
}

/** App 根组件使用的完整启动序列。 */
export function useBootSequence(): BootSequence {
  const fontStatus = useFontStatus();
  const [attempt, setAttempt] = useState(0);
  const [boot, setBoot] = useState<BootState>({ phase: 'booting' });
  const [firstPaint, setFirstPaint] = useState<FirstPaintReport | null>(null);
  const [readyError, setReadyError] = useState<AppError | null>(null);

  useEffect(() => {
    let active = true;
    bootOnce().then(
      (result) => {
        if (active) setBoot({ phase: 'ready', ...result });
      },
      (error: unknown) => {
        if (active) setBoot({ phase: 'failed', error: toAppError(error) });
      },
    );
    return () => {
      active = false;
    };
  }, [attempt]);

  const ready = boot.phase === 'ready';

  useEffect(() => {
    if (!ready) return undefined;
    let active = true;
    const cancel = scheduleAfterPaint((via) => {
      markReadyOnce(via).then(
        (report) => {
          if (active) setFirstPaint(report);
        },
        (error: unknown) => {
          if (active) setReadyError(toAppError(error));
        },
      );
    });
    return () => {
      active = false;
      cancel();
    };
  }, [ready]);

  // FE-03：截图就绪要等侧栏数据落定，所以读取也在这里随 boot 就绪发起，不依赖侧栏组件是否已挂载
  // （例如侧栏渲染出错被 ErrorBoundary 兜底时，就绪标记照样能落定）。两个 load 都是幂等的：
  // 处于 loading / ready 时直接跳过，侧栏挂载时再调一次不会重复请求。
  // FE-04：开发态舞台提示的默认会话（如 ?stage=remote-running → s-mock-5）在会话列表就绪后自动选中；
  // URL ?session= 与用户的显式选择优先（adoptSession 内部判断），真实 IPC 下 hints 为 null。
  const hintSessionId = boot.phase === 'ready' ? (boot.hints?.activeSessionId ?? null) : null;
  useEffect(() => {
    if (!ready) return;
    if (hintSessionId !== null) useWorkspaceStore.getState().adoptSession(hintSessionId);
    void useWorkspaceStore.getState().load();
    void useCliStatusStore.getState().load();
  }, [ready, hintSessionId]);

  // FE-04：当前会话的详情随选中变化读取（幂等；ChatWorkbench 挂载时的同名调用不会重复请求），
  // 就绪标记不依赖对话视图是否挂载
  const activeSessionId = useWorkspaceStore((state) => state.activeSessionId);
  useEffect(() => {
    if (!ready) return;
    void useChatStore.getState().open(activeSessionId);
  }, [ready, activeSessionId]);

  const retry = useCallback(() => {
    resetBoot();
    setBoot({ phase: 'booting' });
    setAttempt((n) => n + 1);
  }, []);

  const firstPaintSettled = firstPaint !== null || readyError !== null;
  // FE-03：侧栏的项目 / 会话树与 CLI 胶囊落定（成功或失败）后才算截图就绪，避免抓到骨架行
  const workspaceSettled = useWorkspaceStore(isWorkspaceSettled);
  const cliSettled = useCliStatusStore(isCliStatusSettled);
  // FE-04：选中会话时还要等会话详情落定（成功或失败），避免截到轮次骨架；未选会话视为已落定
  const chatSettled = useChatStore((state) => isChatSettled(state, activeSessionId));
  const screenReady =
    fontStatus !== null &&
    (boot.phase === 'failed' ||
      (boot.phase === 'ready' && firstPaintSettled && workspaceSettled && cliSettled && chatSettled));

  return {
    boot,
    firstPaint,
    readyError,
    fonts: summarizeFonts(fontStatus),
    screenReady,
    retry,
  };
}
