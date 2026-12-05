/**
 * settings_update 防抖同步（FE-02 · FE-09 重载一致性）。
 *
 * - 连续的界面操作（来回切主题、连按 Ctrl+B）合并为一次 settings_update：补丁按键合并，最后一次取值为准，
 *   静默 SETTINGS_SYNC_DELAY_MS 后发出。请求串行排队，保证落库顺序与操作顺序一致。
 * - 失败不回滚界面（localStorage 镜像已保存，下次冷启动首帧不受影响），交由 onError 提示一次。
 *   NOT_IMPLEMENTED（后端尚未提供该命令，如 BE-02 合入前的桌面壳）静默忽略，只记 console.info。
 * - 页面隐藏 / 卸载（pagehide）时立即 flush，尽量不丢最后一次修改。
 * - FE-09 · 待确认日志（`journal: true`，AppShell 启用）：补丁在发出前先写入 localStorage 的
 *   SETTINGS_JOURNAL_KEY，后端确认落库后按键移除。Webview 重载（Ctrl+R）若打断了防抖或在途请求，下次启动时：
 *   ① 首个启用日志的同步器读取一次「启动日志」并重新发送（每个页面生命周期只发一次，StrictMode 安全）；
 *   ② AppShell 用 applySettingsJournal 把启动日志叠加到 settings_get 的结果上（用户最后一次操作为准），
 *   因此主题 / 侧栏 / 抽屉宽度重载前后一致，并最终与数据库一致。
 */

import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import type { Settings, SettingsUpdateReq } from '../ipc/types';

export const SETTINGS_SYNC_DELAY_MS = 400;
/** FE-09：尚未确认落库的设置补丁（JSON）。 */
export const SETTINGS_JOURNAL_KEY = 'arrangement-studio:settings-pending';

export interface SettingsSyncOptions {
  update?: (req: SettingsUpdateReq) => Promise<Settings>;
  delayMs?: number;
  onError?: (error: AppError, patch: SettingsUpdateReq) => void;
  onSaved?: (settings: Settings, patch: SettingsUpdateReq) => void;
  /** FE-09：启用 localStorage 待确认日志（缺省关闭；只有壳层的同步器启用）。 */
  journal?: boolean;
}

export interface SettingsSync {
  /** 合并补丁并（重新）开始防抖计时。 */
  schedule(patch: SettingsUpdateReq): void;
  /** 立即发出尚未发送的补丁；返回该次请求（以及之前排队请求）完成的 Promise。 */
  flush(): Promise<void>;
  /** 丢弃尚未发送的补丁（不影响已发出的请求）。 */
  cancel(): void;
  /** 尚未发送的补丁（测试 / 诊断用）。 */
  pending(): SettingsUpdateReq | null;
  /** 停止监听 pagehide 并 flush。 */
  dispose(): Promise<void>;
}

/* ───────────────────────── 待确认日志（FE-09） ───────────────────────── */

interface JournalStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function browserStorage(): JournalStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null; // 受限 WebView / 隐私模式
  }
}

/** 解析日志内容；只保留 Settings 中合法的字段，其余丢弃。 */
export function parseSettingsJournal(raw: string | null): SettingsUpdateReq | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const patch: SettingsUpdateReq = {};
    if (record.theme === 'dark' || record.theme === 'light' || record.theme === 'system') patch.theme = record.theme;
    if (typeof record.sidebarCollapsed === 'boolean') patch.sidebarCollapsed = record.sidebarCollapsed;
    if (typeof record.drawerWidth === 'number' && Number.isFinite(record.drawerWidth)) {
      patch.drawerWidth = record.drawerWidth;
    }
    if (typeof record.debugDirectTarget === 'boolean') patch.debugDirectTarget = record.debugDirectTarget;
    return Object.keys(patch).length > 0 ? patch : null;
  } catch {
    return null;
  }
}

export function readSettingsJournal(storage: JournalStorage | null = browserStorage()): SettingsUpdateReq | null {
  if (!storage) return null;
  try {
    return parseSettingsJournal(storage.getItem(SETTINGS_JOURNAL_KEY));
  } catch {
    return null;
  }
}

function writeJournal(storage: JournalStorage | null, patch: SettingsUpdateReq | null): void {
  if (!storage) return;
  try {
    if (patch === null || Object.keys(patch).length === 0) storage.removeItem(SETTINGS_JOURNAL_KEY);
    else storage.setItem(SETTINGS_JOURNAL_KEY, JSON.stringify(patch));
  } catch {
    // 写入失败只影响重载兜底，不影响界面与本次落库
  }
}

/** 记录待确认补丁（与日志中已有的键合并，后值为准）。 */
function journalAdd(storage: JournalStorage | null, patch: SettingsUpdateReq): void {
  writeJournal(storage, { ...(readSettingsJournal(storage) ?? {}), ...patch });
}

/** 后端确认落库：移除取值与已保存补丁相同的键（期间被再次修改的键保留）。 */
function journalConfirm(storage: JournalStorage | null, patch: SettingsUpdateReq): void {
  const current = readSettingsJournal(storage);
  if (!current) return;
  const next: Record<string, unknown> = { ...current };
  const saved = patch as Record<string, unknown>;
  for (const key of Object.keys(saved)) {
    if (next[key] === saved[key]) delete next[key];
  }
  writeJournal(storage, next as SettingsUpdateReq);
}

/** 把未确认的补丁叠加到 DB 设置上（用户最后一次操作为准）。 */
export function applySettingsJournal(settings: Settings, journal: SettingsUpdateReq | null): Settings {
  return journal ? { ...settings, ...journal } : settings;
}

/** 本页面生命周期内首次读取到的启动日志（undefined = 尚未读取）。 */
let startupJournal: SettingsUpdateReq | null | undefined;
let startupJournalResent = false;

/** 启动时（首个启用日志的同步器创建时）读到的待确认补丁；AppShell 据此修正 boot.settings。 */
export function getStartupSettingsJournal(): SettingsUpdateReq | null {
  if (startupJournal === undefined) startupJournal = readSettingsJournal();
  return startupJournal;
}

/** 测试隔离：重新读取启动日志。 */
export function resetSettingsJournalStartup(): void {
  startupJournal = undefined;
  startupJournalResent = false;
}

/* ───────────────────────── 同步器 ───────────────────────── */

export function createSettingsSync(options: SettingsSyncOptions = {}): SettingsSync {
  const update = options.update ?? ((req: SettingsUpdateReq) => ipc.settingsUpdate(req));
  const delayMs = options.delayMs ?? SETTINGS_SYNC_DELAY_MS;
  const journal = options.journal === true ? browserStorage() : null;
  let pendingPatch: SettingsUpdateReq | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let chain: Promise<void> = Promise.resolve();

  const clearTimer = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const send = (patch: SettingsUpdateReq): Promise<void> => {
    chain = chain.then(async () => {
      try {
        const saved = await update(patch);
        journalConfirm(journal, patch);
        options.onSaved?.(saved, patch);
      } catch (error) {
        const appError = toAppError(error);
        if (appError.is('NOT_IMPLEMENTED')) {
          // 只有本地镜像模式：日志没有可重发的目标
          journalConfirm(journal, patch);
          console.info(`[settings] settings_update 尚未实现，已仅保存本地镜像：${appError.message}`);
          return;
        }
        // 其他失败保留日志：下次启动时重新发送
        options.onError?.(appError, patch);
      }
    });
    return chain;
  };

  const flush = (): Promise<void> => {
    clearTimer();
    const patch = pendingPatch;
    pendingPatch = null;
    if (!patch || Object.keys(patch).length === 0) return chain;
    return send(patch);
  };

  const schedule = (patch: SettingsUpdateReq): void => {
    pendingPatch = { ...(pendingPatch ?? {}), ...patch };
    journalAdd(journal, patch);
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, delayMs);
  };

  const onPageHide = (): void => {
    void flush();
  };
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);

  // FE-09：上次运行未确认落库的补丁 → 重新发送一次（每个页面生命周期只发一次）
  if (journal) {
    const pendingAtStartup = getStartupSettingsJournal();
    if (pendingAtStartup && !startupJournalResent) {
      startupJournalResent = true;
      schedule(pendingAtStartup);
    }
  }

  return {
    schedule,
    flush,
    cancel() {
      clearTimer();
      pendingPatch = null;
    },
    pending() {
      return pendingPatch ? { ...pendingPatch } : null;
    },
    dispose() {
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
      return flush();
    },
  };
}
