/**
 * 项目与会话树 store（FE-03 · CP §8.1 的 `projects` store）：项目、会话摘要、当前选中、侧栏筛选与展开状态。
 *
 * 数据：
 *   - load：boot 就绪后由侧栏触发一次，project_list 与 session_list 并行读取、各自容错（会话读取失败不影响项目
 *     分组的显示）。StrictMode 的重复挂载不会重复请求（loading / ready 时跳过，「重试」显式 force）。
 *   - 之后以 `session:changed` 事件增量合并（applySessionChanged，按 id upsert）。FE-09：事件由壳层全局事件桥
 *     （state/eventBridge.ts）只订阅一次；updatedAt 较旧的摘要不覆盖较新的（乱序保护）；session_list 在途期间
 *     收到的事件在列表落定时保留（mergeSessionList），侧栏标题与 Chat 会话栏同源（useActiveSession）。
 *
 * 选中（供 FE-04 / FE-06 消费的壳层上下文）：
 *   - activeSessionId / activeProjectId；useActiveSession() / useActiveProject() 订阅。
 *   - 选中总是同步 URL `?session=`（replaceState）；冷启动时 URL 中的会话在会话列表就绪后恢复选中，并临时展开
 *     所在项目（不写库）；不存在则清除参数并提示。
 *
 * 持久化规则（与 FE-02 settings_update 一致：只有用户的显式操作才写库）：
 *   - 项目折叠 / 展开 → 乐观更新 + 按项目防抖 project_update{ uiCollapsed }（COLLAPSE_SYNC_DELAY_MS）；
 *     URL 恢复选中、筛选期间的展开只是临时覆盖，不写库。失败不回滚界面，NOT_IMPLEMENTED 静默。
 *   - 筛选面板开合与「仅在跑 / 待处理」→ localStorage 镜像（Settings 没有对应字段，不写 DB）；关键字不持久化。
 */

import { create } from 'zustand';
import { useMemo } from 'react';
import { ipc } from '../ipc/client';
import { AppError, toAppError } from '../ipc/errors';
import { REMOTE_PROJECT_ID_RE, type Project, type SessionSummary } from '../ipc/types';
import {
  PENDING_SESSION_PREFIX,
  buildTree,
  isPendingSessionId,
  normalizeQuery,
  projectKey,
  sessionKey,
  visibleKeys,
  type TreeKey,
} from './sidebarTree';
import { toast } from './toast';
import { SESSION_PARAM, parseSessionParam, readSearchParam, syncSessionParam } from './url';

export type LoadStatus = 'idle' | 'loading' | 'ready' | 'error';

/** 新建会话的默认标题（CP §8.4：首次 run_start 时后端截取 prompt 前 30 字替换）。 */
export const DEFAULT_SESSION_TITLE = '新会话';
/** 项目折叠状态写库的防抖时长（与 settings_update 一致）。 */
export const COLLAPSE_SYNC_DELAY_MS = 400;
/** 筛选面板开合与「仅在跑 / 待处理」的 localStorage 镜像键。 */
export const SIDEBAR_FILTER_STORAGE_KEY = 'arrangement-studio:sidebar-filter';

export interface FocusRequest {
  key: TreeKey;
  nonce: number;
}

export interface WorkspaceSnapshot {
  /** project_list 读取状态。 */
  status: LoadStatus;
  error: AppError | null;
  /** session_list 读取状态（失败时项目分组照常显示，并提示可重试）。 */
  sessionsStatus: LoadStatus;
  sessionsError: AppError | null;
  /** 按 sortOrder 升序。 */
  projects: Project[];
  sessions: SessionSummary[];
  activeSessionId: string | null;
  activeProjectId: string | null;
  /** URL `?session=` 中待恢复的会话（会话列表就绪后消费）。 */
  pendingSessionParam: string | null;
  query: string;
  onlyActive: boolean;
  filterOpen: boolean;
  /** 无筛选时的临时展开覆盖（不写库）。 */
  expandOverrides: Record<string, boolean>;
  /** 筛选期间的折叠 / 展开（不写库；筛选条件变化时清空）。 */
  filterOverrides: Record<string, boolean>;
  /** projectId → 进行中的 session_create 数。 */
  creating: Record<string, number>;
  /** 请求树把焦点移到某个 treeitem（新建会话 / 登记项目后）。 */
  focusRequest: FocusRequest | null;
}

export interface RegisterProjectInput {
  path: string;
  name?: string;
}

export interface WorkspaceActions {
  load(options?: { force?: boolean }): Promise<void>;
  reloadSessions(): Promise<void>;
  applySessionChanged(summary: SessionSummary): void;
  isExpanded(projectId: string): boolean;
  /** 用户显式切换折叠（写库规则见文件头）。 */
  toggleProject(projectId: string): void;
  setProjectExpanded(projectId: string, expanded: boolean): void;
  /** 选中会话（null = 清除选中）；同步 URL `?session=`。 */
  selectSession(sessionId: string | null): void;
  /**
   * FE-04：采用一个「建议的默认会话」（开发态舞台提示 DevUiHints.activeSessionId）。只在既没有选中、也没有
   * URL `?session=` 待恢复时生效；会话列表就绪前记为待恢复，就绪后直接选中（不写 URL）。
   */
  adoptSession(sessionId: string): void;
  createSession(projectId: string): Promise<SessionSummary | null>;
  /** 成功返回新项目；失败以 AppError reject（PROJECT_ALREADY_REGISTERED / PROJECT_PATH_INVALID …）。 */
  registerProject(input: RegisterProjectInput): Promise<Project>;
  /** 软移除（永不触碰磁盘文件）；失败以 AppError reject。 */
  unregisterProject(projectId: string): Promise<void>;
  /**
   * 关联 / 解除远端项目 ID（远端传输侧用于映射本项目的标识；空串与 null 均为解除）；
   * 格式不符以 INVALID_ARGUMENT reject。
   */
  linkRemoteProject(projectId: string, value: string | null): Promise<Project>;
  findProjectByPath(path: string): Project | null;
  setQuery(query: string): void;
  setOnlyActive(onlyActive: boolean): void;
  setFilterOpen(open: boolean): void;
  clearFilters(): void;
  requestFocus(key: TreeKey): void;
  /** 树处理完焦点请求后清除（避免树重新挂载时重复抢焦点）。 */
  consumeFocusRequest(nonce: number): void;
}

export type WorkspaceStore = WorkspaceSnapshot & WorkspaceActions;

/* ───────────────────────── 镜像与初始值 ───────────────────────── */

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function browserStorage(): StorageLike | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export interface StoredFilter {
  open: boolean;
  onlyActive: boolean;
}

export function readStoredFilter(storage: StorageLike | null = browserStorage()): StoredFilter | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SIDEBAR_FILTER_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    return { open: record.open !== false, onlyActive: record.onlyActive === true };
  } catch {
    return null;
  }
}

export function writeStoredFilter(value: StoredFilter, storage: StorageLike | null = browserStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(SIDEBAR_FILTER_STORAGE_KEY, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export interface WorkspaceEnv {
  search?: string;
  storage?: StorageLike | null;
}

export function readInitialWorkspace(env: WorkspaceEnv = {}): WorkspaceSnapshot {
  const search = env.search ?? (typeof window === 'undefined' ? '' : window.location.search);
  const storage = env.storage === undefined ? browserStorage() : env.storage;
  const stored = readStoredFilter(storage);
  return {
    status: 'idle',
    error: null,
    sessionsStatus: 'idle',
    sessionsError: null,
    projects: [],
    sessions: [],
    activeSessionId: null,
    activeProjectId: null,
    pendingSessionParam: parseSessionParam(readSearchParam(SESSION_PARAM, search)),
    query: '',
    // 缺省展开筛选面板（可发现性）；「仅在跑 / 待处理」缺省关闭
    onlyActive: stored ? stored.onlyActive && stored.open : false,
    filterOpen: stored ? stored.open : true,
    expandOverrides: {},
    filterOverrides: {},
    creating: {},
    focusRequest: null,
  };
}

/* ───────────────────────── 工具 ───────────────────────── */

function sortProjects(list: readonly Project[]): Project[] {
  return [...list].sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt);
}

/** 把同步抛错也转成 rejection（mock 缺失命令、测试桩未实现时不会打断 Promise.allSettled）。 */
function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

function isSessionSummary(value: unknown): value is SessionSummary {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && typeof record.projectId === 'string' && typeof record.title === 'string';
}

/** 路径比较键：Windows 大小写不敏感、统一分隔符、去掉末尾分隔符。 */
export function pathKey(path: string): string {
  return path.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function upsertSession(list: readonly SessionSummary[], summary: SessionSummary): SessionSummary[] {
  const index = list.findIndex((s) => s.id === summary.id);
  if (index === -1) return [...list, summary];
  const next = [...list];
  next[index] = summary;
  return next;
}

/**
 * FE-09：session_list 在途期间经 `session:changed` 写入的会话 ID。列表响应可能早于这些事件（查询先于写库执行），
 * 合并时保留事件版本，避免新会话被较早的列表「抹掉」或标题 / 状态回退。
 */
const inflightSessionLists = new Set<Set<string>>();

/**
 * 合并列表响应与本地会话（纯函数）：列表为成员与内容的准绳；只有在途期间被事件更新过的会话，才在事件版本
 * 更新（updatedAt 更大）或列表中缺失时保留本地版本。
 */
export function mergeSessionList(
  fetched: readonly SessionSummary[],
  local: readonly SessionSummary[],
  touched: ReadonlySet<string>,
): SessionSummary[] {
  const localById = new Map(local.map((s) => [s.id, s] as const));
  const out = fetched.map((item) => {
    const mine = localById.get(item.id);
    return mine && touched.has(item.id) && mine.updatedAt > item.updatedAt ? mine : item;
  });
  const ids = new Set(out.map((s) => s.id));
  for (const id of touched) {
    const mine = localById.get(id);
    if (mine && !ids.has(id) && !isPendingSessionId(id)) out.push(mine);
  }
  return out;
}

/** 发起 session_list 并在完成前记录事件写入的会话（见 mergeSessionList）。 */
async function trackedSessionList(): Promise<{ list: SessionSummary[]; touched: Set<string> }> {
  const touched = new Set<string>();
  inflightSessionLists.add(touched);
  try {
    const list = await attempt(() => ipc.sessionList({}));
    return { list: Array.isArray(list) ? list : [], touched };
  } finally {
    inflightSessionLists.delete(touched);
  }
}

function filterActiveOf(state: Pick<WorkspaceSnapshot, 'query' | 'onlyActive'>): boolean {
  return normalizeQuery(state.query) !== '' || state.onlyActive;
}

function expandedOf(state: WorkspaceSnapshot, project: Project): boolean {
  return filterActiveOf(state)
    ? (state.filterOverrides[project.id] ?? true)
    : (state.expandOverrides[project.id] ?? !project.uiCollapsed);
}

function omit<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/** 某个 treeitem 在当前筛选 / 展开状态下是否可见。 */
export function isKeyVisible(state: WorkspaceSnapshot, key: TreeKey): boolean {
  const model = buildTree({
    projects: state.projects,
    sessions: state.sessions,
    query: state.query,
    onlyActive: state.onlyActive,
    expandOverrides: state.expandOverrides,
    filterOverrides: state.filterOverrides,
  });
  return visibleKeys(model).includes(key);
}

/* ───────────────────────── 折叠状态写库（按项目防抖） ───────────────────────── */

const collapseTimers = new Map<string, ReturnType<typeof setTimeout>>();
const collapseIntent = new Map<string, boolean>();

function cancelCollapseSync(projectId?: string): void {
  const ids = projectId === undefined ? [...collapseTimers.keys()] : [projectId];
  for (const id of ids) {
    const timer = collapseTimers.get(id);
    if (timer !== undefined) clearTimeout(timer);
    collapseTimers.delete(id);
    collapseIntent.delete(id);
  }
}

async function flushCollapse(projectId: string): Promise<void> {
  const timer = collapseTimers.get(projectId);
  if (timer !== undefined) clearTimeout(timer);
  collapseTimers.delete(projectId);
  if (!collapseIntent.has(projectId)) return;
  const uiCollapsed = collapseIntent.get(projectId) === true;
  collapseIntent.delete(projectId);
  try {
    const saved = await ipc.projectUpdate({ id: projectId, uiCollapsed });
    // 保存期间用户可能再次切换：界面以本地最新值为准，其余字段取后端返回
    useWorkspaceStore.setState((state) => ({
      projects: state.projects.map((p) => (p.id === projectId ? { ...saved, uiCollapsed: p.uiCollapsed } : p)),
    }));
  } catch (error) {
    const appError = toAppError(error);
    if (appError.is('NOT_IMPLEMENTED')) {
      console.info(`[projects] project_update 尚未实现，展开状态仅保留在本次会话：${appError.message}`);
      return;
    }
    toast.warn('项目展开状态未能保存', { message: appError.message, code: appError.code });
  }
}

function scheduleCollapseSync(projectId: string, uiCollapsed: boolean): void {
  collapseIntent.set(projectId, uiCollapsed);
  const previous = collapseTimers.get(projectId);
  if (previous !== undefined) clearTimeout(previous);
  collapseTimers.set(
    projectId,
    setTimeout(() => {
      void flushCollapse(projectId);
    }, COLLAPSE_SYNC_DELAY_MS),
  );
}

/** 立即发出尚未写库的折叠状态（页面隐藏 / 测试使用）。 */
export function flushCollapseSync(): Promise<void> {
  return Promise.all([...collapseIntent.keys()].map((id) => flushCollapse(id))).then(() => undefined);
}

/** 待写库的折叠状态（测试 / 诊断用）。 */
export function pendingCollapseSync(): Record<string, boolean> {
  return Object.fromEntries(collapseIntent);
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    void flushCollapseSync();
  });
}

/* ───────────────────────── store ───────────────────────── */

let pendingSeq = 0;
let focusNonce = 0;

export const useWorkspaceStore = create<WorkspaceStore>()((set, get) => {
  const persistFilter = (): void => {
    const { filterOpen, onlyActive } = get();
    writeStoredFilter({ open: filterOpen, onlyActive });
  };

  /** 会话列表就绪后恢复 URL 中的选中会话。 */
  const consumePendingSelection = (): void => {
    const state = get();
    const pending = state.pendingSessionParam;
    if (pending === null || state.sessionsStatus !== 'ready') return;
    const found = state.sessions.find((s) => s.id === pending);
    if (!found) {
      set({ pendingSessionParam: null });
      syncSessionParam(null);
      toast.warn('链接中的会话不存在', { message: `?session=${pending} 未找到（可能已归档或所属项目已移除），已清除。` });
      return;
    }
    const project = state.projects.find((p) => p.id === found.projectId);
    const reveal = project !== undefined && !expandedOf(state, project);
    set({
      activeSessionId: found.id,
      activeProjectId: found.projectId,
      pendingSessionParam: null,
      expandOverrides: reveal ? { ...state.expandOverrides, [found.projectId]: true } : state.expandOverrides,
    });
  };

  return {
    ...readInitialWorkspace(),

    load: async ({ force = false } = {}) => {
      const current = get();
      if (!force && (current.status === 'loading' || current.status === 'ready')) return;
      set({ status: 'loading', error: null, sessionsStatus: 'loading', sessionsError: null });
      const [projects, sessions] = await Promise.allSettled([
        attempt(() => ipc.projectList()),
        trackedSessionList(),
      ]);
      const patch: Partial<WorkspaceSnapshot> = {};
      if (projects.status === 'fulfilled') {
        patch.status = 'ready';
        patch.projects = sortProjects(Array.isArray(projects.value) ? projects.value : []);
      } else {
        patch.status = 'error';
        patch.error = toAppError(projects.reason);
      }
      if (sessions.status === 'fulfilled') {
        const current = get().sessions;
        const placeholders = current.filter((s) => isPendingSessionId(s.id));
        patch.sessionsStatus = 'ready';
        patch.sessions = [...mergeSessionList(sessions.value.list, current, sessions.value.touched), ...placeholders];
      } else {
        patch.sessionsStatus = 'error';
        patch.sessionsError = toAppError(sessions.reason);
      }
      set(patch);
      consumePendingSelection();
    },

    reloadSessions: async () => {
      set({ sessionsStatus: 'loading', sessionsError: null });
      try {
        const { list, touched } = await trackedSessionList();
        const current = get().sessions;
        const placeholders = current.filter((s) => isPendingSessionId(s.id));
        set({ sessionsStatus: 'ready', sessions: [...mergeSessionList(list, current, touched), ...placeholders] });
        consumePendingSelection();
      } catch (error) {
        set({ sessionsStatus: 'error', sessionsError: toAppError(error) });
      }
    },

    applySessionChanged: (summary) => {
      if (!isSessionSummary(summary)) return;
      const existing = get().sessions.find((s) => s.id === summary.id);
      // 乱序保护（FE-09）：后端每次写库都会刷新 updated_at，较旧的摘要（迟到的事件 / 过期快照）不覆盖较新的
      if (
        existing !== undefined &&
        typeof existing.updatedAt === 'number' &&
        typeof summary.updatedAt === 'number' &&
        summary.updatedAt < existing.updatedAt
      ) {
        return;
      }
      for (const touched of inflightSessionLists) touched.add(summary.id);
      set((state) => ({ sessions: upsertSession(state.sessions, summary) }));
    },

    isExpanded: (projectId) => {
      const state = get();
      const project = state.projects.find((p) => p.id === projectId);
      return project ? expandedOf(state, project) : false;
    },

    toggleProject: (projectId) => {
      const state = get();
      const project = state.projects.find((p) => p.id === projectId);
      if (!project) return;
      get().setProjectExpanded(projectId, !expandedOf(state, project));
    },

    setProjectExpanded: (projectId, expanded) => {
      const state = get();
      const project = state.projects.find((p) => p.id === projectId);
      if (!project) return;
      if (filterActiveOf(state)) {
        // 筛选期间的折叠只影响当前筛选视图，不写库
        if ((state.filterOverrides[projectId] ?? true) === expanded) return;
        set({ filterOverrides: { ...state.filterOverrides, [projectId]: expanded } });
        return;
      }
      if (expandedOf(state, project) === expanded) return;
      const uiCollapsed = !expanded;
      const expandOverrides = omit(state.expandOverrides, projectId);
      if (project.uiCollapsed === uiCollapsed) {
        // 只是撤销临时展开覆盖（库中已是该值）
        set({ expandOverrides });
        return;
      }
      set({
        expandOverrides,
        projects: state.projects.map((p) => (p.id === projectId ? { ...p, uiCollapsed } : p)),
      });
      scheduleCollapseSync(projectId, uiCollapsed);
    },

    selectSession: (sessionId) => {
      if (sessionId === null) {
        set({ activeSessionId: null, activeProjectId: null, pendingSessionParam: null });
        syncSessionParam(null);
        return;
      }
      if (isPendingSessionId(sessionId)) return;
      const session = get().sessions.find((s) => s.id === sessionId);
      if (!session) return;
      set({ activeSessionId: session.id, activeProjectId: session.projectId, pendingSessionParam: null });
      syncSessionParam(session.id);
    },

    adoptSession: (sessionId) => {
      const state = get();
      if (state.activeSessionId !== null || state.pendingSessionParam !== null) return;
      if (isPendingSessionId(sessionId)) return;
      if (state.sessionsStatus !== 'ready') {
        set({ pendingSessionParam: sessionId });
        return;
      }
      const found = state.sessions.find((s) => s.id === sessionId);
      if (!found) return;
      const project = state.projects.find((p) => p.id === found.projectId);
      const reveal = project !== undefined && !expandedOf(state, project);
      set({
        activeSessionId: found.id,
        activeProjectId: found.projectId,
        expandOverrides: reveal ? { ...state.expandOverrides, [found.projectId]: true } : state.expandOverrides,
      });
    },

    createSession: async (projectId) => {
      const state = get();
      if (!state.projects.some((p) => p.id === projectId)) return null;
      pendingSeq += 1;
      const placeholder: SessionSummary = {
        id: `${PENDING_SESSION_PREFIX}${pendingSeq}`,
        projectId,
        title: DEFAULT_SESSION_TITLE,
        status: 'idle',
        updatedAt: Date.now(),
        lastReplyPreview: null,
        activeSpanCount: 0,
        lastErrorCode: null,
      };
      set((s) => ({
        sessions: [...s.sessions, placeholder],
        creating: { ...s.creating, [projectId]: (s.creating[projectId] ?? 0) + 1 },
      }));
      get().setProjectExpanded(projectId, true);

      const settle = (s: WorkspaceSnapshot): Record<string, number> => {
        const left = (s.creating[projectId] ?? 1) - 1;
        return left > 0 ? { ...s.creating, [projectId]: left } : omit(s.creating, projectId);
      };

      try {
        const created = await ipc.sessionCreate({ projectId, title: DEFAULT_SESSION_TITLE });
        set((s) => ({
          sessions: upsertSession(
            s.sessions.filter((x) => x.id !== placeholder.id),
            created,
          ),
          creating: settle(s),
        }));
        // 新建的空会话会被「仅在跑 / 待处理」或关键字隐藏时清除筛选，保证自动选中后可见
        if (!isKeyVisible(get(), sessionKey(created.id))) {
          get().clearFilters();
          get().setProjectExpanded(projectId, true);
        }
        get().selectSession(created.id);
        get().requestFocus(sessionKey(created.id));
        return created;
      } catch (error) {
        set((s) => ({ sessions: s.sessions.filter((x) => x.id !== placeholder.id), creating: settle(s) }));
        const appError = toAppError(error);
        toast.error('新建会话失败', { message: appError.message, code: appError.code });
        return null;
      }
    },

    registerProject: async ({ path, name }) => {
      const trimmed = path.trim();
      if (trimmed === '') {
        throw new AppError('PROJECT_PATH_INVALID', '请填写项目目录的绝对路径。');
      }
      const label = name?.trim();
      let project: Project;
      try {
        project = await attempt(() => ipc.projectRegister(label ? { path: trimmed, name: label } : { path: trimmed }));
      } catch (error) {
        throw toAppError(error);
      }
      set((s) => ({ projects: sortProjects([...s.projects.filter((p) => p.id !== project.id), project]) }));
      if (!isKeyVisible(get(), projectKey(project.id))) get().clearFilters();
      get().requestFocus(projectKey(project.id));
      return project;
    },

    unregisterProject: async (projectId) => {
      try {
        await attempt(() => ipc.projectUnregister({ id: projectId }));
      } catch (error) {
        throw toAppError(error);
      }
      cancelCollapseSync(projectId);
      const state = get();
      const removedActive = state.activeProjectId === projectId;
      set({
        projects: state.projects.filter((p) => p.id !== projectId),
        sessions: state.sessions.filter((s) => s.projectId !== projectId),
        expandOverrides: omit(state.expandOverrides, projectId),
        filterOverrides: omit(state.filterOverrides, projectId),
        creating: omit(state.creating, projectId),
      });
      if (removedActive) get().selectSession(null);
    },

    linkRemoteProject: async (projectId, value) => {
      const trimmed = value === null ? '' : value.trim();
      const next = trimmed === '' ? null : trimmed;
      if (next !== null && !REMOTE_PROJECT_ID_RE.test(next)) {
        throw new AppError(
          'INVALID_ARGUMENT',
          '远端项目 ID 格式不正确：只允许字母、数字与 . _ : -，长度 1–128。',
          { detail: { remoteProjectId: next } },
        );
      }
      let saved: Project;
      try {
        saved = await attempt(() => ipc.projectUpdate({ id: projectId, remoteProjectId: next }));
      } catch (error) {
        throw toAppError(error);
      }
      set((s) => ({
        projects: s.projects.map((p) => (p.id === projectId ? { ...saved, uiCollapsed: p.uiCollapsed } : p)),
      }));
      return saved;
    },

    findProjectByPath: (path) => {
      const key = pathKey(path);
      if (key === '') return null;
      return get().projects.find((p) => pathKey(p.rootPath) === key) ?? null;
    },

    setQuery: (query) => {
      if (get().query === query) return;
      set({ query, filterOverrides: {} });
    },

    setOnlyActive: (onlyActive) => {
      if (get().onlyActive === onlyActive) return;
      set({ onlyActive, filterOverrides: {} });
      persistFilter();
    },

    setFilterOpen: (open) => {
      if (get().filterOpen === open) return;
      // 收起筛选面板时一并清除筛选条件：避免树被看不见的条件过滤
      set(open ? { filterOpen: true } : { filterOpen: false, query: '', onlyActive: false, filterOverrides: {} });
      persistFilter();
    },

    clearFilters: () => {
      const state = get();
      if (state.query === '' && !state.onlyActive) return;
      set({ query: '', onlyActive: false, filterOverrides: {} });
      persistFilter();
    },

    requestFocus: (key) => {
      focusNonce += 1;
      set({ focusRequest: { key, nonce: focusNonce } });
    },

    consumeFocusRequest: (nonce) => {
      if (get().focusRequest?.nonce === nonce) set({ focusRequest: null });
    },
  };
});

/** 项目与会话都已落定（成功或失败）：截图就绪标记的一部分（boot.ts）。 */
export function isWorkspaceSettled(state: Pick<WorkspaceSnapshot, 'status' | 'sessionsStatus'>): boolean {
  const settled = (s: LoadStatus) => s === 'ready' || s === 'error';
  return settled(state.status) && settled(state.sessionsStatus);
}

/** 当前选中的会话（FE-04 / FE-06 消费）。 */
export function useActiveSession(): SessionSummary | null {
  const id = useWorkspaceStore((state) => state.activeSessionId);
  const sessions = useWorkspaceStore((state) => state.sessions);
  return useMemo(() => (id === null ? null : (sessions.find((s) => s.id === id) ?? null)), [id, sessions]);
}

/** 当前选中会话所属的项目（FE-04 / FE-06 消费）。 */
export function useActiveProject(): Project | null {
  const id = useWorkspaceStore((state) => state.activeProjectId);
  const projects = useWorkspaceStore((state) => state.projects);
  return useMemo(() => (id === null ? null : (projects.find((p) => p.id === id) ?? null)), [id, projects]);
}

/** 测试隔离：清除防抖写库并按给定环境重置全部状态。 */
export function resetWorkspaceStore(env: WorkspaceEnv = {}): void {
  cancelCollapseSync();
  useWorkspaceStore.setState(readInitialWorkspace(env));
}
