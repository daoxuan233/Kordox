/**
 * 壳层 URL 参数（FE-02）：`?stage=&sidebar=&drawer=`，以及 FE-01 的 `?theme=`。
 *
 * - 取值词表与开发态 mock 的参数解析、scripts/fe-screens.ps1 的矩阵参数完全一致（宽松解析：trim + 小写）；
 *   无法识别的取值返回 null，交由下一优先级（localStorage 镜像 / DB 设置 / 缺省值）决定，不抛错。
 * - `stage` 是 mock 舞台名，同时决定当前视图：board → 工作看板、canvas → 编排画布，其余舞台都属于对话视图。
 *   另接受 `session` 作为对话视图的别名。
 * - 写回一律 history.replaceState：不新增历史记录、不触发导航或重载。`stage` 总是同步（重载后回到当前视图）；
 *   `sidebar` / `drawer` / `theme` 只在 URL 已带该参数时同步——Tauri 生产窗口的 URL 保持干净，
 *   带参数的验证 / 截图链接在交互后重载仍得到当前界面。
 * - FE-03：`?session=` 随侧栏选中会话总是同步（无选中时删除），重载后由 projects store 在会话列表就绪时恢复。
 */

import { M2_STAGE_VIEWS, type DrawerHint, type UiView } from '../ipc/types';

export const STAGE_PARAM = 'stage';
export const SIDEBAR_PARAM = 'sidebar';
export const DRAWER_PARAM = 'drawer';
export const THEME_PARAM = 'theme';
/** FE-03：当前选中的会话（侧栏选中 → 总是同步；重载后由侧栏在会话列表就绪时恢复选中）。 */
export const SESSION_PARAM = 'session';

/** `?session=` 允许的会话 ID 形态（UUIDv7 / mock ID 均满足；其余取值一律视为无效并丢弃）。 */
export const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** `?session=` → 会话 ID；空值或形态不符返回 null。 */
export function parseSessionParam(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  return SESSION_ID_RE.test(value) ? value : null;
}

/** 属于对话视图的舞台（mock 的 MOCK_STAGES 中除 board / canvas 之外的全部，外加别名 session）。 */
const CHAT_STAGES: readonly string[] = [
  'chat',
  'session',
  'empty',
  'running',
  'failed',
  'remote-running',
  'remote-unknown',
  'u01-locked',
  'onboarding',
  'no-plugins',
];

function normalize(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return value === '' ? null : value;
}

/** `?stage=` → 视图；无法识别返回 null。 */
export function viewForStage(raw: string | null | undefined): UiView | null {
  const value = normalize(raw);
  if (value === null) return null;
  if (import.meta.env.DEV && value === 'm4-guard') return 'chat';
  if (value === 'board') return 'board';
  if (value === 'canvas') return 'canvas';
  if (Object.hasOwn(M2_STAGE_VIEWS, value)) return M2_STAGE_VIEWS[value as keyof typeof M2_STAGE_VIEWS];
  return CHAT_STAGES.includes(value) ? 'chat' : null;
}

/** `?sidebar=` → 是否收起；open / expanded / 1 / true = 展开，collapsed / closed / 0 / false = 收起。 */
export function parseSidebarParam(raw: string | null | undefined): boolean | null {
  const value = normalize(raw);
  if (value === null) return null;
  if (['collapsed', 'closed', '0', 'false'].includes(value)) return true;
  if (['open', 'expanded', '1', 'true'].includes(value)) return false;
  return null;
}

/** `?drawer=` → 抽屉内容；closed / none / 0 / false = 关闭，artifact / open / 1 / true = 产物，files = 文件。 */
export function parseDrawerParam(raw: string | null | undefined): DrawerHint | null {
  const value = normalize(raw);
  if (value === null) return null;
  if (['closed', 'none', '0', 'false'].includes(value)) return 'closed';
  if (['artifact', 'open', '1', 'true'].includes(value)) return 'artifact';
  if (value === 'files' || value === 'audit') return value;
  return null;
}

function currentSearch(): string {
  return typeof window === 'undefined' ? '' : window.location.search;
}

export function readSearchParam(name: string, search: string = currentSearch()): string | null {
  try {
    return new URLSearchParams(search).get(name);
  } catch {
    return null;
  }
}

/**
 * 切换到 view 时 `?stage=` 应写成什么：当前舞台已属于该视图时保持原值（例如 mock 的 running 舞台切回对话
 * 视图不会被改写成 chat，重载后仍是同一份舞台数据）；否则写视图名本身。
 */
export function stageForView(view: UiView, currentStage: string | null): string {
  return viewForStage(currentStage) === view && currentStage !== null ? currentStage : view;
}

/** 以 replaceState 改写查询参数；value = null 表示删除。没有实际变化时不写历史。 */
export function replaceSearchParams(updates: Readonly<Record<string, string | null>>): void {
  if (typeof window === 'undefined' || typeof window.history?.replaceState !== 'function') return;
  let url: URL;
  try {
    url = new URL(window.location.href);
  } catch {
    return;
  }
  const before = url.search;
  for (const [name, value] of Object.entries(updates)) {
    if (value === null) url.searchParams.delete(name);
    else url.searchParams.set(name, value);
  }
  if (url.search === before) return;
  try {
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // 受限环境（如 file:// 或沙箱）下 replaceState 可能抛错：URL 同步只是便利功能，忽略即可
  }
}

/** 只在 URL 已带该参数时同步（sidebar / drawer / theme）。 */
export function syncPresentSearchParam(name: string, value: string): void {
  if (readSearchParam(name) === null) return;
  replaceSearchParams({ [name]: value });
}

/** 视图切换后同步 `?stage=`（总是写入）。 */
export function syncStageParam(view: UiView): void {
  const current = readSearchParam(STAGE_PARAM);
  const next = stageForView(view, current);
  if (next !== current) replaceSearchParams({ [STAGE_PARAM]: next });
}

/** 选中会话后同步 `?session=`（总是写入；null = 删除参数）。 */
export function syncSessionParam(sessionId: string | null): void {
  const current = readSearchParam(SESSION_PARAM);
  if (current === sessionId) return;
  replaceSearchParams({ [SESSION_PARAM]: sessionId });
}
