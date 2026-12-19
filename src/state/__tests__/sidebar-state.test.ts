/**
 * FE-03 侧栏状态单测：会话树纯函数模型（筛选 / 展开 / 可见键序列 / 状态点 / 相对时间）、CLI 胶囊汇总（本机工具 + 远端算力池）、
 * projects store（加载容错、折叠防抖写库、选中与 URL ?session=、新建会话乐观插入、登记 / 关联 / 软移除）。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（业务代码只经 client.ts 访问后端；测试不直接引用开发态 mock 目录）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '../../ipc/errors';
import type { CliStatus, NodeStatus, Project, SessionSummary } from '../../ipc/types';
import { REMOTE_AUTH_FAILED_DETAIL, configuredRemoteAgents, summarizeCliPills } from '../cliStatus';
import { POLICY_DENIED_REASON } from '../policy';
import {
  COLLAPSE_SYNC_DELAY_MS,
  SIDEBAR_FILTER_STORAGE_KEY,
  flushCollapseSync,
  pendingCollapseSync,
  readStoredFilter,
  resetWorkspaceStore,
  useWorkspaceStore,
} from '../projects';
import {
  buildTree,
  formatRelativeTime,
  isAttentionSession,
  moveKey,
  parentKeyOf,
  projectKey,
  sessionKey,
  sessionStatusMeta,
  visibleKeys,
} from '../sidebarTree';
import { useToastStore } from '../toast';
import { parseSessionParam } from '../url';

const fake = vi.hoisted(() => {
  const state = {
    projects: [] as unknown[],
    sessions: [] as unknown[],
    serial: 0,
  };
  const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const ipc = {
    projectList: vi.fn(async () => clone(state.projects)),
    sessionList: vi.fn(async () => clone(state.sessions)),
    projectUpdate: vi.fn(async (req: Record<string, unknown>) => {
      const project = state.projects.find((p) => (p as { id: string }).id === req.id) as Record<string, unknown>;
      if (!project) throw { code: 'NOT_FOUND', message: `项目不存在：${String(req.id)}`, retryable: false };
      for (const [key, value] of Object.entries(req)) if (key !== 'id' && value !== undefined) project[key] = value;
      return clone(project);
    }),
    sessionCreate: vi.fn(async (req: { projectId: string; title?: string }) => {
      state.serial += 1;
      const summary = {
        id: `s-new-${state.serial}`,
        projectId: req.projectId,
        title: req.title ?? '新会话',
        status: 'idle',
        updatedAt: Date.now(),
        lastReplyPreview: null,
        activeSpanCount: 0,
        lastErrorCode: null,
      };
      state.sessions.push(summary);
      return clone(summary);
    }),
    projectRegister: vi.fn(async (req: { path: string; name?: string }) => {
      state.serial += 1;
      const project = {
        id: `p-new-${state.serial}`,
        name: req.name ?? req.path.split('\\').pop(),
        rootPath: req.path,
        uiCollapsed: false,
        sortOrder: 9,
        createdAt: 0,
        remoteProjectId: null,
      };
      state.projects.push(project);
      return clone(project);
    }),
    projectUnregister: vi.fn(async (req: { id: string }) => {
      state.projects = state.projects.filter((p) => (p as { id: string }).id !== req.id);
    }),
  };
  return { state, ipc };
});

vi.mock('../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

const MIN = 60_000;

function project(id: string, name: string, sortOrder: number, patch: Partial<Project> = {}): Project {
  return {
    id,
    name,
    rootPath: `D:\\work\\${name}`,
    uiCollapsed: false,
    sortOrder,
    createdAt: sortOrder,
    remoteProjectId: null,
    ...patch,
  };
}

function session(
  id: string,
  projectId: string,
  title: string,
  status: SessionSummary['status'],
  updatedAt: number,
  patch: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    projectId,
    title,
    status,
    updatedAt,
    lastReplyPreview: null,
    activeSpanCount: status === 'running' ? 1 : 0,
    lastErrorCode: null,
    ...patch,
  };
}

const NOW = Date.now();
const PROJECTS = [
  project('p1', 'arrangement-studio', 0, { remoteProjectId: 'arr-m1' }),
  project('p2', 'order-service', 1),
  project('p3', 'legacy-tools', 2, { uiCollapsed: true }),
];
const SESSIONS = [
  session('s1', 'p1', '梳理 M1 IPC 契约', 'done', NOW - 40 * MIN),
  session('s2', 'p1', 'Claude 远端综合', 'running', NOW - 3 * MIN),
  session('s3', 'p2', '订单导出接口评估', 'done', NOW - 90 * MIN),
  session('s4', 'p2', 'Gemini 审查草案', 'failed', NOW - 5 * MIN, { lastErrorCode: 'AGY_PROXY_PRECONDITION' }),
  session('s5', 'p3', '旧脚本迁移', 'waiting_user', NOW - 2 * 24 * 60 * MIN),
];

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  fake.state.projects = JSON.parse(JSON.stringify(PROJECTS));
  fake.state.sessions = JSON.parse(JSON.stringify(SESSIONS));
  resetWorkspaceStore();
  useToastStore.getState().clear();
});

afterEach(() => {
  vi.useRealTimers();
  resetWorkspaceStore();
});

/* ───────────────────────── 纯函数模型 ───────────────────────── */

describe('sidebarTree · 分组、筛选与展开', () => {
  it('按项目分组、按更新时间倒序；无筛选时折叠取 uiCollapsed；需要关注的会话计数', () => {
    const model = buildTree({ projects: PROJECTS, sessions: SESSIONS });
    expect(model.filterActive).toBe(false);
    expect(model.groups.map((g) => g.project.id)).toEqual(['p1', 'p2', 'p3']);
    expect(model.groups[0].sessions.map((s) => s.id)).toEqual(['s2', 's1']);
    expect(model.groups.map((g) => g.expanded)).toEqual([true, true, false]);
    expect(model.groups[1].attention).toBe('err');
    expect(model.groups[2].attention).toBe('warn');
    expect(model.groups[0].running).toBe(1);
    expect(model.attentionCount).toBe(3); // s2 在跑、s4 失败、s5 等你回答
    expect(model.totalSessions).toBe(5);
    expect(visibleKeys(model)).toEqual(['p:p1', 's:s2', 's:s1', 'p:p2', 's:s4', 's:s3', 'p:p3']);
  });

  it('关键字：会话标题命中只保留命中行；项目名命中保留整组；都不命中隐藏整组；筛选期间分组全部展开', () => {
    const byTitle = buildTree({ projects: PROJECTS, sessions: SESSIONS, query: ' ipc ' });
    expect(byTitle.filterActive).toBe(true);
    expect(byTitle.groups.map((g) => g.project.id)).toEqual(['p1']);
    expect(byTitle.groups[0].sessions.map((s) => s.id)).toEqual(['s1']);
    expect(byTitle.visibleSessions).toBe(1);

    const byName = buildTree({ projects: PROJECTS, sessions: SESSIONS, query: 'LEGACY' });
    expect(byName.groups.map((g) => g.project.id)).toEqual(['p3']);
    expect(byName.groups[0].nameMatch).toBe(true);
    expect(byName.groups[0].expanded).toBe(true); // uiCollapsed=true，但筛选期间展开
    expect(byName.groups[0].sessions.map((s) => s.id)).toEqual(['s5']);

    expect(buildTree({ projects: PROJECTS, sessions: SESSIONS, query: 'zzz' }).groups).toHaveLength(0);
  });

  it('「仅在跑 / 待处理」：只保留在跑 / 等你回答 / 失败 / 中断；无匹配会话的项目隐藏；可与关键字叠加', () => {
    const active = buildTree({ projects: PROJECTS, sessions: SESSIONS, onlyActive: true });
    expect(visibleKeys(active)).toEqual(['p:p1', 's:s2', 'p:p2', 's:s4', 'p:p3', 's:s5']);
    const both = buildTree({ projects: PROJECTS, sessions: SESSIONS, onlyActive: true, query: 'order' });
    expect(visibleKeys(both)).toEqual(['p:p2', 's:s4']);
    const none = buildTree({
      projects: PROJECTS,
      sessions: SESSIONS.filter((s) => s.status === 'done'),
      onlyActive: true,
    });
    expect(none.groups).toHaveLength(0);
    expect(none.attentionCount).toBe(0);
  });

  it('展开覆盖：无筛选时 expandOverrides 临时展开；筛选期间 filterOverrides 只影响筛选视图', () => {
    expect(buildTree({ projects: PROJECTS, sessions: SESSIONS, expandOverrides: { p3: true } }).groups[2].expanded).toBe(
      true,
    );
    const filtered = buildTree({
      projects: PROJECTS,
      sessions: SESSIONS,
      onlyActive: true,
      filterOverrides: { p1: false },
    });
    expect(filtered.groups[0].expanded).toBe(false);
    expect(visibleKeys(filtered)).toEqual(['p:p1', 'p:p2', 's:s4', 'p:p3', 's:s5']);
  });

  it('可见键移动不循环；会话的父节点', () => {
    const model = buildTree({ projects: PROJECTS, sessions: SESSIONS });
    const keys = visibleKeys(model);
    expect(moveKey(keys, 'p:p1', -1)).toBe('p:p1');
    expect(moveKey(keys, 'p:p1', 1)).toBe('s:s2');
    expect(moveKey(keys, 'p:p3', 1)).toBe('p:p3');
    expect(moveKey(keys, null, 1)).toBe('p:p1');
    expect(moveKey(keys, null, -1)).toBe('p:p3');
    expect(moveKey([], null, 1)).toBeNull();
    expect(parentKeyOf(model, sessionKey('s4'))).toBe(projectKey('p2'));
    expect(parentKeyOf(model, projectKey('p2'))).toBeNull();
  });
});

describe('sidebarTree · 状态点与相对时间', () => {
  it('running → run 脉冲；waiting_user → warn 呼吸；failed → err；interrupted → err 空心环；done → ok；idle → idle', () => {
    const meta = (status: SessionSummary['status'], patch: Partial<SessionSummary> = {}) =>
      sessionStatusMeta(session('x', 'p', 't', status, NOW, patch));
    expect(meta('running')).toMatchObject({ tone: 'run', dotClass: 'run pulse', label: '在跑' });
    expect(meta('waiting_user')).toMatchObject({ tone: 'warn', dotClass: 'warn breathe', label: '等你回答' });
    expect(meta('failed')).toMatchObject({ tone: 'err', dotClass: 'err', label: '失败' });
    expect(meta('interrupted')).toMatchObject({ tone: 'err', dotClass: 'err ring', label: '已中断' });
    expect(meta('done')).toMatchObject({ tone: 'ok', label: '已完成' });
    expect(meta('idle')).toMatchObject({ tone: 'idle', label: '未开始' });
    // 摘要仍是终态但有活跃 span：按「在跑」显示并计入待处理
    expect(meta('done', { activeSpanCount: 2 }).label).toBe('在跑');
    expect(isAttentionSession(session('x', 'p', 't', 'done', NOW, { activeSpanCount: 1 }))).toBe(true);
    expect(sessionStatusMeta(session('pending-session-1', 'p', '新会话', 'idle', NOW)).label).toBe('创建中…');
  });

  it('相对时间：刚刚 / N 分钟前 / N 小时前 / 昨天 / N 天前 / MM-DD / YYYY-MM-DD（本地时区）', () => {
    const now = new Date(2026, 10, 26, 12, 0, 0).getTime();
    expect(formatRelativeTime(now - 20_000, now)).toBe('刚刚');
    expect(formatRelativeTime(now + 5_000, now)).toBe('刚刚');
    expect(formatRelativeTime(now - 5 * MIN, now)).toBe('5 分钟前');
    expect(formatRelativeTime(now - 3 * 60 * MIN, now)).toBe('3 小时前');
    expect(formatRelativeTime(new Date(2026, 10, 25, 20, 0).getTime(), now)).toBe('16 小时前');
    expect(formatRelativeTime(new Date(2026, 10, 25, 9, 0).getTime(), now)).toBe('昨天');
    expect(formatRelativeTime(new Date(2026, 10, 22, 12, 0).getTime(), now)).toBe('4 天前');
    expect(formatRelativeTime(new Date(2026, 10, 10, 12, 0).getTime(), now)).toBe('11-10');
    expect(formatRelativeTime(new Date(2025, 10, 10, 12, 0).getTime(), now)).toBe('2025-11-10');
    expect(formatRelativeTime(Number.NaN, now)).toBe('未记录');
  });

  it('URL ?session= 只接受安全的会话 ID 形态', () => {
    expect(parseSessionParam(' s-mock-1 ')).toBe('s-mock-1');
    expect(parseSessionParam('0193a0b2-7c1d-7e4f-9a00-1234567890ab')).toBe('0193a0b2-7c1d-7e4f-9a00-1234567890ab');
    expect(parseSessionParam('<script>')).toBeNull();
    expect(parseSessionParam('')).toBeNull();
    expect(parseSessionParam(null)).toBeNull();
  });
});

/* ───────────────────────── CLI 胶囊 ───────────────────────── */

function cli(executable: string, patch: Partial<CliStatus> = {}): CliStatus {
  return {
    executable,
    display: executable,
    resolvedPath: `D:\\bin\\${executable}.exe`,
    programKind: 'exe',
    version: '1.0',
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: null,
    detail: null,
    localEnabled: true,
    disabledReason: null,
    ...patch,
  };
}

/** 中立节点样本：local 为本机节点，其余经 ssh 传输接入；只有 remote-mac-a 默认声明可承载 claude。 */
function node(id: string, patch: Partial<NodeStatus> = {}): NodeStatus {
  return {
    id,
    display: id,
    runner: id === 'local' ? 'local' : 'ssh',
    enabled: true,
    online: true,
    agents: id === 'remote-mac-a' ? ['claude'] : [],
    providers: id === 'remote-mac-a' ? ['anthropic'] : [],
    runningSpans: 0,
    lastProbeAt: null,
    detail: null,
    ...patch,
  };
}

describe('CLI 胶囊汇总（本机工具 + 中立远端算力池）', () => {
  it('本机 agy / codex + 远端 Claude 算力池；本机 claude 行（放置规则禁止）永远不成为胶囊', () => {
    const pills = summarizeCliPills(
      [
        cli('agy', { runningSpans: 1 }),
        cli('codex'),
        cli('claude', { localEnabled: false, disabledReason: POLICY_DENIED_REASON, state: 'unknown' }),
      ],
      [node('local'), node('remote-mac-a'), node('remote-mac-b', { enabled: false, online: null })],
    );
    expect(pills.map((p) => p.id)).toEqual(['agy', 'codex', 'claude@remote']);
    expect(pills.map((p) => p.label)).toEqual(['agy', 'codex', 'Claude@remote-mac-a']);
    expect(pills[0]).toMatchObject({ tone: 'run', stateLabel: '运行 1', running: 1 });
    expect(pills[1]).toMatchObject({ tone: 'ok', stateLabel: '就绪' });
    expect(pills[2]).toMatchObject({ tone: 'ok', stateLabel: '在线' });
    expect(pills[2].detail).toContain('remote-mac-a：在线');
    expect(pills[2].detail).not.toContain(POLICY_DENIED_REASON);
  });

  it('远端胶囊按节点上报的工具生成（不绑定传输或节点 ID）；尚无上报时只按配置推导保留胶囊位，不以固定厂商名占位（M0·F07 R1 m3）', () => {
    const multi = summarizeCliPills([], [node('remote-mac-a', { agents: ['claude', 'codex'] })]);
    expect(multi.map((p) => p.id)).toEqual(['agy', 'codex', 'claude@remote', 'codex@remote']);
    // 没有远端上报、也没有可推导的配置：不显示远端胶囊位
    const none = summarizeCliPills([], [node('local')]);
    expect(none.map((p) => p.id)).toEqual(['agy', 'codex']);
    // 配置推导（角色默认设备在远端）：保留该工具的胶囊位，状态如实为「未配置」
    const configured = summarizeCliPills([], [node('local')], {}, ['codex']);
    expect(configured.map((p) => p.id)).toEqual(['agy', 'codex', 'codex@remote']);
    expect(configured[2]).toMatchObject({ tone: 'idle', stateLabel: '未配置' });
    // 节点已上报时以上报为准，配置推导不再追加
    expect(summarizeCliPills([], [node('remote-mac-a')], {}, ['codex']).map((p) => p.id)).toEqual(['agy', 'codex', 'claude@remote']);
  });

  it('configuredRemoteAgents：只取默认设备是非本机传输节点的角色所用工具（按角色顺序去重）；快照缺失时为空', () => {
    const snapshot = {
      roles: [
        { id: 'claude', default: { alias: 'opus', effort: 'high', node: 'remote-mac-a' } },
        { id: 'codex', default: { alias: 'sol', effort: 'high', node: 'local' } },
        { id: 'gemini', default: { alias: 'opus', effort: 'high', node: 'remote-mac-a' } },
        { id: 'r3', default: { alias: 'gone', effort: 'high', node: 'remote-mac-a' } },
      ],
      aliases: [
        { id: 'opus', executable: 'claude' },
        { id: 'sol', executable: 'codex' },
      ],
      nodes: [
        { id: 'local', runner: 'local' },
        { id: 'remote-mac-a', runner: 'ssh' },
      ],
    } as unknown as Parameters<typeof configuredRemoteAgents>[0];
    expect(configuredRemoteAgents(snapshot)).toEqual(['claude']);
    expect(configuredRemoteAgents(null)).toEqual([]);
    expect(configuredRemoteAgents(undefined)).toEqual([]);
  });

  it('缺失 / 异常 / 代理缺失 / 远端离线 / 未启用 / 传输异常 / 鉴权失败 / 读取失败 / 读取中', () => {
    const [agy, codex, claude] = summarizeCliPills(
      [cli('agy', { state: 'error', proxyEnv: 'missing' }), cli('codex', { state: 'missing' })],
      [node('remote-mac-a', { online: false })],
    );
    expect(agy).toMatchObject({ tone: 'err', stateLabel: '缺代理' });
    expect(codex).toMatchObject({ tone: 'err', stateLabel: '未找到' });
    expect(claude).toMatchObject({ tone: 'err', stateLabel: '离线' });

    expect(summarizeCliPills([], [node('remote-mac-a', { enabled: false })])[2]).toMatchObject({ tone: 'idle', stateLabel: '未启用' });
    expect(summarizeCliPills([cli('ssh', { state: 'error' })], [node('remote-mac-a', { runningSpans: 2 })])[2]).toMatchObject({
      tone: 'warn',
      stateLabel: '传输异常',
    });
    expect(summarizeCliPills([], [node('remote-mac-a', { detail: REMOTE_AUTH_FAILED_DETAIL })])[2]).toMatchObject({
      tone: 'warn',
      stateLabel: '鉴权失败',
    });
    expect(summarizeCliPills([], [node('remote-mac-a', { runningSpans: 2 })])[2]).toMatchObject({ tone: 'run', stateLabel: '运行 2' });

    const failed = summarizeCliPills(null, null, {
      cli: new AppError('NOT_IMPLEMENTED', 'stub'),
      nodes: new AppError('DB_ERROR', 'x'),
    });
    // M0·F07 R1 m3：没有节点快照、也没有配置推导时不出现远端胶囊位（不以固定厂商名占位）
    expect(failed.map((p) => p.stateLabel)).toEqual(['状态未知', '状态未知']);
    expect(summarizeCliPills(null, null).map((p) => p.stateLabel)).toEqual(['读取中…', '读取中…']);
    // 有配置推导时远端胶囊位如实呈现读取失败 / 读取中
    const configuredFailed = summarizeCliPills(null, null, { nodes: new AppError('DB_ERROR', 'x') }, ['claude']);
    expect(configuredFailed.map((p) => p.id)).toEqual(['agy', 'codex', 'claude@remote']);
    expect(configuredFailed[2].stateLabel).toBe('状态未知');
    expect(summarizeCliPills(null, null, {}, ['claude'])[2].stateLabel).toBe('读取中…');
  });

  it('remote-mac-a 离线时保留 remote-mac-b 可用状态，并汇总双节点运行数与传输通道状态', () => {
    const secondary = node('remote-mac-b', { agents: ['claude'], providers: ['anthropic'], runningSpans: 2 });
    const pill = summarizeCliPills([cli('ssh')], [node('remote-mac-a', { online: false }), secondary])[2];
    expect(pill).toMatchObject({
      id: 'claude@remote',
      label: 'Claude · 远端',
      tone: 'warn',
      stateLabel: 'remote-mac-b 可用',
      running: 2,
    });
    expect(pill.detail).toContain('remote-mac-a：离线');
    expect(pill.detail).toContain('remote-mac-b：在线');
    expect(pill.detail).toContain('远端传输');
  });
});

/* ───────────────────────── projects store ───────────────────────── */

describe('projects store · 加载与选中', () => {
  it('并行读取 project_list + session_list；会话读取失败不影响项目分组；StrictMode 重复调用只请求一次', async () => {
    fake.ipc.sessionList.mockRejectedValueOnce({ code: 'DB_ERROR', message: 'locked', retryable: true });
    const store = useWorkspaceStore.getState();
    await Promise.all([store.load(), store.load()]);
    expect(fake.ipc.projectList).toHaveBeenCalledTimes(1);
    const state = useWorkspaceStore.getState();
    expect(state.status).toBe('ready');
    expect(state.projects.map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);
    expect(state.sessionsStatus).toBe('error');
    expect(state.sessionsError).toBeInstanceOf(AppError);
    expect(state.sessionsError?.code).toBe('DB_ERROR');

    await useWorkspaceStore.getState().reloadSessions();
    expect(useWorkspaceStore.getState().sessionsStatus).toBe('ready');
    expect(useWorkspaceStore.getState().sessions).toHaveLength(5);
  });

  it('选中会话同步 URL ?session=；URL 中的会话在加载后恢复并临时展开所在项目（不写库）；不存在则清除并提示', async () => {
    await useWorkspaceStore.getState().load();
    useWorkspaceStore.getState().selectSession('s3');
    expect(useWorkspaceStore.getState()).toMatchObject({ activeSessionId: 's3', activeProjectId: 'p2' });
    expect(new URLSearchParams(window.location.search).get('session')).toBe('s3');
    useWorkspaceStore.getState().selectSession(null);
    expect(new URLSearchParams(window.location.search).has('session')).toBe(false);

    window.history.replaceState(null, '', '/?stage=chat&session=s5');
    resetWorkspaceStore();
    await useWorkspaceStore.getState().load();
    const state = useWorkspaceStore.getState();
    expect(state.activeSessionId).toBe('s5');
    expect(state.expandOverrides).toEqual({ p3: true });
    expect(state.isExpanded('p3')).toBe(true);
    expect(pendingCollapseSync()).toEqual({});

    window.history.replaceState(null, '', '/?stage=chat&session=s-gone');
    resetWorkspaceStore();
    await useWorkspaceStore.getState().load();
    expect(useWorkspaceStore.getState().activeSessionId).toBeNull();
    expect(new URLSearchParams(window.location.search).has('session')).toBe(false);
    expect(useToastStore.getState().toasts[0]?.title).toBe('链接中的会话不存在');
  });

  it('session:changed 按 id upsert；形状不符的负载被忽略', async () => {
    await useWorkspaceStore.getState().load();
    const store = useWorkspaceStore.getState();
    store.applySessionChanged({ ...SESSIONS[0], status: 'running', activeSpanCount: 1 });
    store.applySessionChanged(session('s9', 'p2', '事件新增', 'idle', NOW));
    store.applySessionChanged({ nope: true } as unknown as SessionSummary);
    const sessions = useWorkspaceStore.getState().sessions;
    expect(sessions).toHaveLength(6);
    expect(sessions.find((s) => s.id === 's1')?.status).toBe('running');
  });
});

describe('projects store · 折叠写库（仅用户显式操作，按项目防抖）', () => {
  it('连续切换合并为一次 project_update{ uiCollapsed }；界面乐观更新', async () => {
    await useWorkspaceStore.getState().load();
    vi.useFakeTimers();
    const store = useWorkspaceStore.getState();
    store.toggleProject('p1');
    expect(useWorkspaceStore.getState().isExpanded('p1')).toBe(false);
    store.toggleProject('p1');
    store.toggleProject('p1');
    store.toggleProject('p3');
    expect(pendingCollapseSync()).toEqual({ p1: true, p3: false });
    await vi.advanceTimersByTimeAsync(COLLAPSE_SYNC_DELAY_MS - 50);
    expect(fake.ipc.projectUpdate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await flushCollapseSync();
    expect(fake.ipc.projectUpdate).toHaveBeenCalledTimes(2);
    expect(fake.ipc.projectUpdate).toHaveBeenCalledWith({ id: 'p1', uiCollapsed: true });
    expect(fake.ipc.projectUpdate).toHaveBeenCalledWith({ id: 'p3', uiCollapsed: false });
    expect(useWorkspaceStore.getState().projects.find((p) => p.id === 'p1')?.uiCollapsed).toBe(true);
  });

  it('筛选期间的折叠与临时展开覆盖都不写库；写库失败提示一次，NOT_IMPLEMENTED 静默', async () => {
    await useWorkspaceStore.getState().load();
    const store = useWorkspaceStore.getState();
    store.setQuery('order');
    store.toggleProject('p2');
    expect(useWorkspaceStore.getState().filterOverrides).toEqual({ p2: false });
    store.setQuery('');
    expect(useWorkspaceStore.getState().filterOverrides).toEqual({});
    expect(pendingCollapseSync()).toEqual({});

    fake.ipc.projectUpdate.mockRejectedValueOnce({ code: 'NOT_IMPLEMENTED', message: 'stub', retryable: false });
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    store.toggleProject('p2');
    await flushCollapseSync();
    expect(info).toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toHaveLength(0);

    fake.ipc.projectUpdate.mockRejectedValueOnce({ code: 'DB_ERROR', message: 'disk full', retryable: false });
    store.toggleProject('p2');
    await flushCollapseSync();
    expect(useToastStore.getState().toasts[0]).toMatchObject({ title: '项目展开状态未能保存', code: 'DB_ERROR' });
  });
});

describe('projects store · 新建会话 / 登记 / 关联 / 软移除 / 筛选镜像', () => {
  it('新建会话：乐观占位 → session_create{ title: 新会话 } → 选中 + 请求聚焦；被筛选隐藏时清除筛选', async () => {
    await useWorkspaceStore.getState().load();
    useWorkspaceStore.getState().setOnlyActive(true);
    const pending = useWorkspaceStore.getState().createSession('p2');
    const during = useWorkspaceStore.getState();
    expect(during.sessions.some((s) => s.id.startsWith('pending-session-'))).toBe(true);
    expect(during.creating).toEqual({ p2: 1 });
    const created = await pending;
    expect(fake.ipc.sessionCreate).toHaveBeenCalledWith({ projectId: 'p2', title: '新会话' });
    const after = useWorkspaceStore.getState();
    expect(after.sessions.some((s) => s.id.startsWith('pending-session-'))).toBe(false);
    expect(after.activeSessionId).toBe(created?.id);
    expect(after.focusRequest?.key).toBe(`s:${created?.id}`);
    expect(after.onlyActive).toBe(false); // 新建的空会话不属于「在跑 / 待处理」，自动清除筛选
    expect(after.creating).toEqual({});
    expect(new URLSearchParams(window.location.search).get('session')).toBe(created?.id);
  });

  it('新建会话失败：移除占位行并提示', async () => {
    await useWorkspaceStore.getState().load();
    fake.ipc.sessionCreate.mockRejectedValueOnce({ code: 'NOT_FOUND', message: '项目不存在', retryable: false });
    expect(await useWorkspaceStore.getState().createSession('p1')).toBeNull();
    expect(useWorkspaceStore.getState().sessions.some((s) => s.id.startsWith('pending-session-'))).toBe(false);
    expect(useToastStore.getState().toasts[0]).toMatchObject({ title: '新建会话失败', code: 'NOT_FOUND' });
  });

  it('登记项目：错误统一为 AppError；路径比较大小写不敏感；成功后排序插入并请求聚焦', async () => {
    await useWorkspaceStore.getState().load();
    const store = useWorkspaceStore.getState();
    await expect(store.registerProject({ path: '   ' })).rejects.toMatchObject({ code: 'PROJECT_PATH_INVALID' });
    expect(fake.ipc.projectRegister).not.toHaveBeenCalled();

    fake.ipc.projectRegister.mockRejectedValueOnce({ code: 'PROJECT_ALREADY_REGISTERED', message: 'dup', retryable: false });
    const error = await store.registerProject({ path: 'd:/WORK/order-service/' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('PROJECT_ALREADY_REGISTERED');
    expect(store.findProjectByPath('d:/WORK/order-service/')?.id).toBe('p2');

    const created = await store.registerProject({ path: 'D:\\work\\new-repo', name: ' 新仓库 ' });
    expect(fake.ipc.projectRegister).toHaveBeenLastCalledWith({ path: 'D:\\work\\new-repo', name: '新仓库' });
    expect(useWorkspaceStore.getState().projects.map((p) => p.id)).toEqual(['p1', 'p2', 'p3', created.id]);
    expect(useWorkspaceStore.getState().focusRequest?.key).toBe(`p:${created.id}`);
  });

  it('关联远端项目 ID：前端格式校验（不发请求）；空值传 null 解绑', async () => {
    await useWorkspaceStore.getState().load();
    const store = useWorkspaceStore.getState();
    await expect(store.linkRemoteProject('p2', 'bad id!')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(fake.ipc.projectUpdate).not.toHaveBeenCalled();

    await store.linkRemoteProject('p2', ' order-svc ');
    expect(fake.ipc.projectUpdate).toHaveBeenLastCalledWith({ id: 'p2', remoteProjectId: 'order-svc' });
    expect(useWorkspaceStore.getState().projects.find((p) => p.id === 'p2')?.remoteProjectId).toBe('order-svc');

    await store.linkRemoteProject('p1', '');
    expect(fake.ipc.projectUpdate).toHaveBeenLastCalledWith({ id: 'p1', remoteProjectId: null });
    expect(useWorkspaceStore.getState().projects.find((p) => p.id === 'p1')?.remoteProjectId).toBeNull();
  });

  it('软移除：project_unregister 后移除项目及其会话；当前会话属于该项目时清除选中', async () => {
    await useWorkspaceStore.getState().load();
    const store = useWorkspaceStore.getState();
    store.selectSession('s4');
    await store.unregisterProject('p2');
    expect(fake.ipc.projectUnregister).toHaveBeenCalledWith({ id: 'p2' });
    const state = useWorkspaceStore.getState();
    expect(state.projects.map((p) => p.id)).toEqual(['p1', 'p3']);
    expect(state.sessions.some((s) => s.projectId === 'p2')).toBe(false);
    expect(state.activeSessionId).toBeNull();
    expect(new URLSearchParams(window.location.search).has('session')).toBe(false);

    fake.ipc.projectUnregister.mockRejectedValueOnce({ code: 'INVALID_ARGUMENT', message: '仍有运行中的 span', retryable: false });
    await expect(store.unregisterProject('p1')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(useWorkspaceStore.getState().projects.map((p) => p.id)).toEqual(['p1', 'p3']);
  });

  it('筛选镜像：面板开合与「仅在跑 / 待处理」写 localStorage；收起面板同时清除筛选条件；关键字不持久化', () => {
    const store = useWorkspaceStore.getState();
    expect(store.filterOpen).toBe(true);
    store.setOnlyActive(true);
    expect(readStoredFilter()).toEqual({ open: true, onlyActive: true });
    store.setQuery('ipc');
    store.setFilterOpen(false);
    expect(useWorkspaceStore.getState()).toMatchObject({ filterOpen: false, query: '', onlyActive: false });
    expect(JSON.parse(window.localStorage.getItem(SIDEBAR_FILTER_STORAGE_KEY) ?? '{}')).toEqual({
      open: false,
      onlyActive: false,
    });

    window.localStorage.setItem(SIDEBAR_FILTER_STORAGE_KEY, JSON.stringify({ open: true, onlyActive: true }));
    resetWorkspaceStore();
    expect(useWorkspaceStore.getState()).toMatchObject({ filterOpen: true, onlyActive: true, query: '' });
  });
});
