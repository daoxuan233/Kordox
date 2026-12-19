/**
 * FE-05 composer store 单测：
 * - IME 安全的按键判定（isComposing / keyCode 229 一律忽略；Enter 发送、Shift+Enter 换行）；
 * - UTF-8 字节估算（§6.7：[本轮请求] + [引用文件]）与阈值等级（128 KiB 拦截 / 90% 预警 / agy 24 KiB 温和提示）；
 * - `@` 词元识别、插入与移除，引用路径规范化（拒绝绝对路径 / `..` / URL）；
 * - D-07 / 放置规则：调试直连的基础选项固定 4 个（远端 Claude 不绑定节点），本机 Claude 只在放置规则明确允许时列出；
 *   开关关闭时一律回到中控；远端 Claude 的节点选择、同厂商回落与置灰规则；
 * - send / cancel：空内容与超限不调用 run_start；在途防连击；成功清空草稿并记下乐观的运行中 span；
 *   run_cancel 防连击、RUN_NOT_ACTIVE 视为已结束。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（测试不直接引用开发态 mock 目录，G0）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AliasSnapshot, CliStatus, NodeStatus, Project, SpanView, TurnView } from '../../ipc/types';
import { LIMITS } from '../../ipc/types';
import {
  ARG_PROMPT_MAX_BYTES,
  DEFAULT_TARGET,
  DIRECT_TARGETS,
  FALLBACK_LOCAL_NODE,
  FALLBACK_PROFILES,
  LOCAL_CLAUDE_TARGET_ID,
  MAX_REFS,
  REFS_ONLY_PROMPT,
  REMOTE_CLAUDE_TARGET_ID,
  classifyComposerKey,
  collectSessionSpans,
  composePromptBytes,
  directTargets,
  draftPromptBytes,
  effectiveTargetId,
  evaluateTarget,
  findActiveSpan,
  findAtToken,
  formatPromptBytes,
  insertAtTrigger,
  localNodeFromSnapshot,
  maxPromptFromSnapshot,
  normalizeRefPath,
  profilesFromSnapshot,
  promptLimitLevel,
  removeAtToken,
  resetComposerStore,
  resolveOutgoingPrompt,
  runTargetFor,
  useComposerStore,
} from '../composer';
import { resetChatStore } from '../chat';
import { useToastStore } from '../toast';

const fake = vi.hoisted(() => ({
  ipc: {
    runStart: vi.fn(),
    runCancel: vi.fn(),
    sessionDetail: vi.fn(),
    aliasesSnapshot: vi.fn(),
  },
}));

vi.mock('../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

const KEY = { shiftKey: false, altKey: false, ctrlKey: false, metaKey: false };

const PROJECT: Project = {
  id: 'p-1',
  name: 'arrangement-studio',
  rootPath: 'D:\\work\\arrangement-studio',
  uiCollapsed: false,
  sortOrder: 0,
  createdAt: 0,
  remoteProjectId: 'arr-m1',
};

function node(overrides: Partial<NodeStatus> = {}): NodeStatus {
  return {
    id: 'remote-mac-a',
    display: 'remote-mac-a',
    runner: 'ssh',
    enabled: true,
    online: true,
    agents: ['claude'],
    providers: ['anthropic'],
    runningSpans: 0,
    lastProbeAt: null,
    detail: null,
    ...overrides,
  };
}

function cliEntry(executable: string, overrides: Partial<CliStatus> = {}): CliStatus {
  return {
    executable,
    display: executable,
    resolvedPath: null,
    programKind: 'exe',
    version: null,
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: null,
    detail: null,
    localEnabled: true,
    disabledReason: null,
    ...overrides,
  };
}

/** 远端通道行的 executable = 远端节点的 runner（传输 ID）。 */
const CLI: CliStatus[] = [cliEntry('agy'), cliEntry('codex'), cliEntry('ssh')];

function span(overrides: Partial<SpanView> = {}): SpanView {
  return {
    id: 'sp-1',
    sessionId: 's-1',
    turnId: 't-1',
    parentSpanId: null,
    role: 'controller',
    provider: 'google',
    executable: 'agy',
    modelAlias: 'hydrogen',
    cliModel: 'gemini-4-hydrogen-low',
    effort: 'low',
    execNode: 'local',
    runner: 'local',
    state: 'done',
    queuedAt: 1000,
    startedAt: 1200,
    endedAt: 2000,
    exitCode: 0,
    errorCode: null,
    errorMessage: null,
    finalText: 'ok',
    transcriptLines: 2,
    transcriptSha256: null,
    parserCaps: { file: false, mcp: false, skill: false, usage: false, duration: false },
    remoteJobId: null,
    remoteState: null,
    rev: 1,
    ...overrides,
  };
}

function turnOf(spans: SpanView[]): TurnView {
  return { id: 't-1', seq: 1, userPrompt: 'hi', refs: [], createdAt: 1000, replyText: null, spans };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetComposerStore();
  resetChatStore();
  useToastStore.getState().clear();
  fake.ipc.runStart.mockImplementation(async () => ({ turnId: 't-new', spanId: 'sp-new' }));
  fake.ipc.runCancel.mockImplementation(async () => undefined);
  fake.ipc.sessionDetail.mockImplementation(async () => ({ session: { id: 's-1' }, turns: [] }));
  fake.ipc.aliasesSnapshot.mockImplementation(async () => {
    throw { code: 'NOT_IMPLEMENTED', message: 'aliases_snapshot 尚未实现', retryable: false };
  });
});

afterEach(() => {
  resetComposerStore();
  resetChatStore();
});

describe('键盘判定（FA-07 / FA-08）', () => {
  it('输入法组字（isComposing / keyCode 229）时 Enter 一律忽略', () => {
    expect(classifyComposerKey({ ...KEY, key: 'Enter', isComposing: true })).toBe('ignore');
    expect(classifyComposerKey({ ...KEY, key: 'Enter', keyCode: 229 })).toBe('ignore');
    expect(classifyComposerKey({ ...KEY, key: 'Process', keyCode: 229 })).toBe('ignore');
  });

  it('Enter / Ctrl+Enter 发送，Shift+Enter 换行，Alt+Enter 与其他按键忽略', () => {
    expect(classifyComposerKey({ ...KEY, key: 'Enter', keyCode: 13 })).toBe('send');
    expect(classifyComposerKey({ ...KEY, key: 'Enter', ctrlKey: true })).toBe('send');
    expect(classifyComposerKey({ ...KEY, key: 'Enter', metaKey: true })).toBe('send');
    expect(classifyComposerKey({ ...KEY, key: 'Enter', shiftKey: true })).toBe('newline');
    expect(classifyComposerKey({ ...KEY, key: 'Enter', altKey: true })).toBe('ignore');
    expect(classifyComposerKey({ ...KEY, key: 'b', ctrlKey: true })).toBe('ignore'); // Ctrl+B 交给全局快捷键
  });
});

describe('prompt 字节与阈值（V-13）', () => {
  it('按 UTF-8 计数：[本轮请求] + 正文 + [引用文件] 清单；空草稿为 0', () => {
    const header = new TextEncoder().encode('[本轮请求]\n').length;
    expect(composePromptBytes('abc', [])).toBe(header + 3);
    expect(composePromptBytes('汉', [])).toBe(header + 3); // 中文 3 字节
    const refsPart = new TextEncoder().encode('\n\n[引用文件]\n- a.md\n- b/c.md').length;
    expect(composePromptBytes('abc', ['a.md', 'b/c.md'])).toBe(header + 3 + refsPart);
    expect(draftPromptBytes('   \n  ', [])).toBe(0);
    expect(draftPromptBytes('', ['a.md'])).toBe(composePromptBytes(REFS_ONLY_PROMPT, ['a.md']));
  });

  it('实际发送的 prompt：去掉开头空行与末尾空白；只有 @引用 时用默认说明；都没有返回 null', () => {
    expect(resolveOutgoingPrompt('\n\n  缩进保留\n\n', [])).toBe('  缩进保留');
    expect(resolveOutgoingPrompt('', ['a.md'])).toBe(REFS_ONLY_PROMPT);
    expect(resolveOutgoingPrompt(' \n ', [])).toBeNull();
  });

  it('阈值等级：> max 拦截；≥ 90% 预警；agy 目标超过 / 接近 24 KiB 温和提示', () => {
    const max = LIMITS.maxPromptBytes;
    expect(promptLimitLevel(max + 1, max, false)).toBe('over');
    expect(promptLimitLevel(max, max, false)).toBe('near');
    expect(promptLimitLevel(Math.floor(max * 0.9), max, true)).toBe('near');
    expect(promptLimitLevel(ARG_PROMPT_MAX_BYTES + 1, max, true)).toBe('arg-over');
    expect(promptLimitLevel(ARG_PROMPT_MAX_BYTES + 1, max, false)).toBe('ok');
    expect(promptLimitLevel(Math.floor(ARG_PROMPT_MAX_BYTES * 0.9), max, true)).toBe('arg-near');
    expect(promptLimitLevel(100, max, true)).toBe('ok');
    expect(formatPromptBytes(512)).toBe('512 B');
    expect(formatPromptBytes(25 * 1024)).toBe('25.0 KiB');
  });

  it('maxPromptBytes 取自别名快照，但不得超过 131072；缺失时回落 LIMITS', () => {
    expect(maxPromptFromSnapshot(null)).toBe(LIMITS.maxPromptBytes);
    expect(maxPromptFromSnapshot({ limits: { maxPromptBytes: 65536 } } as AliasSnapshot)).toBe(65536);
    expect(maxPromptFromSnapshot({ limits: { maxPromptBytes: 999999 } } as AliasSnapshot)).toBe(LIMITS.maxPromptBytes);
  });
});

describe('`@文件` 词元与引用路径', () => {
  it('光标前的 @关键字；邮箱等标识符后的 @ 不触发；中文后可直接触发；含空白即结束', () => {
    expect(findAtToken('@', 1)).toEqual({ start: 0, query: '' });
    expect(findAtToken('请看 @docs/arch', 13)).toEqual({ start: 3, query: 'docs/arch' });
    expect(findAtToken('请看@README', 9)).toEqual({ start: 2, query: 'README' });
    expect(findAtToken('mail a@b.com', 12)).toBeNull();
    expect(findAtToken('@docs 后面', 8)).toBeNull();
    expect(findAtToken('无引用', 3)).toBeNull();
  });

  it('选中后移除词元；「文件」按钮在标识符后补空格再插入 @', () => {
    expect(removeAtToken('请看 @do 吧', { start: 3, query: 'do' })).toEqual({ text: '请看  吧', caret: 3 });
    expect(insertAtTrigger('', 0)).toEqual({ text: '@', caret: 1 });
    expect(insertAtTrigger('see', 3)).toEqual({ text: 'see @', caret: 5 });
    expect(insertAtTrigger('看看', 2)).toEqual({ text: '看看@', caret: 3 });
  });

  it('引用路径规范化：统一分隔符；拒绝绝对路径 / 盘符 / UNC / `..` / URL', () => {
    expect(normalizeRefPath('@docs\\a.md')).toBe('docs/a.md');
    expect(normalizeRefPath('./My Docs/a.md')).toBe('My Docs/a.md');
    for (const bad of ['C:\\x', '/etc/passwd', '\\\\srv\\share', '../x', 'a/../../b', 'https://x.dev/a', '']) {
      expect(normalizeRefPath(bad)).toBeNull();
    }
  });
});

describe('目标（D-07 / 放置规则）', () => {
  it('调试直连基础选项固定 4 个：controller / gemini / codex / 远端 claude（不绑定节点）；策略未就绪或禁止时没有本机 claude', () => {
    expect(REMOTE_CLAUDE_TARGET_ID).toBe('claude@remote');
    expect(DIRECT_TARGETS.map((t) => t.id)).toEqual(['controller', 'gemini', 'codex', REMOTE_CLAUDE_TARGET_ID]);
    const claudeTargets = DIRECT_TARGETS.filter((t) => t.role === 'claude');
    expect(claudeTargets).toHaveLength(1);
    expect(claudeTargets[0]).toMatchObject({ executable: 'claude', pill: 'claude@remote', listing: 'always', remote: true });
    expect(claudeTargets[0]).not.toHaveProperty('node');
    expect(claudeTargets[0].scope).toBe('远端设备 · 按可用性选择节点 · 首包较慢');

    // 逐工具放置判定：策略未就绪 / 禁止本机 claude → 不列出本机 Claude；明确允许才追加；禁止 codex → 不列出 Codex
    const base = ['controller', 'gemini', 'codex', REMOTE_CLAUDE_TARGET_ID];
    expect(directTargets(null).map((t) => t.id)).toEqual(base);
    expect(directTargets((executable) => executable !== 'claude').map((t) => t.id)).toEqual(base);
    expect(directTargets(() => true).map((t) => t.id)).toEqual([...base, LOCAL_CLAUDE_TARGET_ID]);
    expect(directTargets((executable) => executable !== 'codex').map((t) => t.id)).toEqual([
      'controller',
      'gemini',
      REMOTE_CLAUDE_TARGET_ID,
      LOCAL_CLAUDE_TARGET_ID,
    ]);

    // 远端目标提交 evaluateTarget 选出的节点（未选出时只带角色）；本机 Claude 显式提交本机节点
    expect(runTargetFor(REMOTE_CLAUDE_TARGET_ID)).toEqual({ role: 'claude' });
    expect(runTargetFor(REMOTE_CLAUDE_TARGET_ID, 'remote-mac-a')).toEqual({ role: 'claude', node: 'remote-mac-a' });
    expect(runTargetFor(LOCAL_CLAUDE_TARGET_ID)).toEqual({ role: 'claude', node: FALLBACK_LOCAL_NODE });
    expect(runTargetFor(LOCAL_CLAUDE_TARGET_ID, null, 'workstation')).toEqual({ role: 'claude', node: 'workstation' });
    expect(runTargetFor('controller', 'remote-mac-a')).toEqual({ role: 'controller' });
    expect(runTargetFor('gemini')).toEqual({ role: 'gemini' });
    expect(runTargetFor('codex')).toEqual({ role: 'codex' });
  });

  it('默认目标为中控；debugDirectTarget = false 时残留的直连选择不生效', () => {
    expect(DEFAULT_TARGET).toBe('controller');
    expect(effectiveTargetId('codex', false)).toBe('controller');
    expect(effectiveTargetId(REMOTE_CLAUDE_TARGET_ID, false)).toBe('controller');
    expect(effectiveTargetId(LOCAL_CLAUDE_TARGET_ID, false)).toBe('controller');
    expect(effectiveTargetId('codex', true)).toBe('codex');
    expect(FALLBACK_LOCAL_NODE).toBe('local');
    expect(FALLBACK_PROFILES.controller).toEqual({ alias: 'hydrogen', effort: 'low', node: 'local', executable: 'agy' });
  });

  it('别名快照覆盖各角色默认值（节点取快照，不做写死改派）；本机节点取快照中第一个启用的本机节点', () => {
    const snapshot = {
      roles: [
        { id: 'controller', default: { alias: 'flash', effort: 'medium', node: 'local' } },
        { id: 'claude', default: { alias: 'opus', effort: 'high', node: 'remote-mac-b' } },
      ],
      aliases: [
        { id: 'flash', executable: 'agy' },
        { id: 'opus', executable: 'claude' },
      ],
    } as unknown as AliasSnapshot;
    const profiles = profilesFromSnapshot(snapshot);
    expect(profiles.controller).toEqual({ alias: 'flash', effort: 'medium', node: 'local', executable: 'agy' });
    expect(profiles.claude).toEqual({ alias: 'opus', effort: 'high', node: 'remote-mac-b', executable: 'claude' });
    expect(profiles.codex).toEqual(FALLBACK_PROFILES.codex);

    expect(localNodeFromSnapshot(null)).toBe(FALLBACK_LOCAL_NODE);
    const withNodes = {
      nodes: [
        { id: 'remote-mac-a', runner: 'ssh', enabled: true },
        { id: 'workstation-off', runner: 'local', enabled: false },
        { id: 'workstation', runner: 'local', enabled: true },
      ],
    } as unknown as AliasSnapshot;
    expect(localNodeFromSnapshot(withNodes)).toBe('workstation');
  });

  it('远端 Claude 置灰规则：节点读取中 / 离线 / 传输异常 / 项目未关联（可就地关联）；在线且已关联时选用首选节点', () => {
    const base = { cli: CLI, nodes: [node()], project: PROJECT };
    expect(evaluateTarget(REMOTE_CLAUDE_TARGET_ID, base)).toMatchObject({
      disabled: false,
      reason: null,
      tone: 'ok',
      remoteNode: 'remote-mac-a',
      note: null,
    });

    expect(evaluateTarget(REMOTE_CLAUDE_TARGET_ID, { ...base, nodes: null })).toMatchObject({ disabled: true });
    const offline = evaluateTarget(REMOTE_CLAUDE_TARGET_ID, { ...base, nodes: [node({ online: false })] });
    expect(offline.disabled).toBe(true);
    expect(offline.reason).toContain('离线');
    expect(offline.remoteNode).toBeUndefined();
    const transportDown = evaluateTarget(REMOTE_CLAUDE_TARGET_ID, {
      ...base,
      cli: [cliEntry('agy'), cliEntry('codex'), cliEntry('ssh', { state: 'missing' })],
    });
    expect(transportDown).toMatchObject({ disabled: true, tone: 'warn', stateLabel: '传输异常' });
    expect(transportDown.reason).toContain('远端传输异常');
    const unmapped = evaluateTarget(REMOTE_CLAUDE_TARGET_ID, { ...base, project: { ...PROJECT, remoteProjectId: null } });
    expect(unmapped).toMatchObject({ disabled: true, needsLink: true });
    expect(unmapped.reason).toContain('未关联远端项目 ID');
    const unprobed = evaluateTarget(REMOTE_CLAUDE_TARGET_ID, { ...base, nodes: [node({ online: null })] });
    expect(unprobed).toMatchObject({ disabled: false, remoteNode: 'remote-mac-a' });
    expect(unprobed.note).toContain('尚未探活');

    // 本机目标从不因就绪状态置灰（由后端报告具体错误码）；放置规则禁止该工具时置灰为「未开放」
    expect(evaluateTarget('codex', { ...base, cli: [cliEntry('codex', { state: 'missing' })] })).toMatchObject({
      disabled: false,
      tone: 'err',
    });
    expect(evaluateTarget('codex', { ...base, localAccess: (executable) => executable !== 'codex' })).toMatchObject({
      disabled: true,
      stateLabel: '未开放',
    });
  });

  it('远端 Claude 同厂商回落：首选节点不可用时，自动回落开启则改用其他在线节点，关闭则置灰', () => {
    const nodes = [node({ online: false }), node({ id: 'remote-mac-b', display: 'remote-mac-b' })];
    const ctx = { cli: CLI, nodes, project: PROJECT, preferredRemoteNode: 'remote-mac-a' };
    const fallback = evaluateTarget(REMOTE_CLAUDE_TARGET_ID, { ...ctx, remoteFallbackAuto: true });
    expect(fallback).toMatchObject({ disabled: false, remoteNode: 'remote-mac-b' });
    expect(fallback.note).toBe('remote-mac-a 不可用，使用同厂商 remote-mac-b');
    const manual = evaluateTarget(REMOTE_CLAUDE_TARGET_ID, { ...ctx, remoteFallbackAuto: false });
    expect(manual.disabled).toBe(true);
    expect(manual.reason).toBe('remote-mac-a 离线或未启用，且配置已关闭自动回落');
  });

  it('本机 Claude：只在放置规则明确允许时可选，胶囊展示本机节点', () => {
    const base = { cli: [...CLI, cliEntry('claude')], nodes: [node()], project: PROJECT };
    expect(evaluateTarget(LOCAL_CLAUDE_TARGET_ID, base)).toMatchObject({ disabled: true, stateLabel: '未开放' });
    expect(evaluateTarget(LOCAL_CLAUDE_TARGET_ID, { ...base, localAccess: () => true })).toMatchObject({
      disabled: false,
      tone: 'ok',
      stateLabel: '就绪',
      displayNode: FALLBACK_LOCAL_NODE,
    });
  });
});

describe('运行中 span', () => {
  it('合并快照与 rev 缓存（取较新版本），返回最近一个运行中的 span', () => {
    const done = span({ id: 'sp-a', state: 'done', queuedAt: 1000 });
    const runningOld = span({ id: 'sp-b', state: 'running', queuedAt: 2000, rev: 1 });
    const spans = collectSessionSpans([turnOf([done, runningOld])], { 'sp-b': { ...runningOld, state: 'interrupted', rev: 2 } }, 's-1');
    expect(findActiveSpan(spans)).toBeNull();

    const queued = span({ id: 'sp-c', state: 'queued', queuedAt: 3000, turnId: 't-2' });
    const withQueued = collectSessionSpans([turnOf([done, runningOld])], { 'sp-c': queued }, 's-1');
    expect(findActiveSpan(withQueued)?.id).toBe('sp-c');
    // 其他会话的 rev 缓存不计入
    expect(collectSessionSpans([], { 'sp-x': span({ id: 'sp-x', sessionId: 's-2' }) }, 's-1')).toEqual([]);
  });
});

describe('composer store · 草稿与 @引用', () => {
  it('addRef 规范化并去重，超过上限拒绝；removeRef / 清空正文后草稿被回收', () => {
    const store = useComposerStore.getState();
    expect(store.addRef('s-1', 'docs\\a.md')).toBe(true);
    expect(useComposerStore.getState().addRef('s-1', '@docs/a.md')).toBe(false);
    expect(useComposerStore.getState().addRef('s-1', '../etc')).toBe(false);
    expect(useComposerStore.getState().drafts['s-1'].refs).toEqual(['docs/a.md']);

    for (let i = 0; i < MAX_REFS + 3; i += 1) useComposerStore.getState().addRef('s-1', `f${i}.md`);
    expect(useComposerStore.getState().drafts['s-1'].refs).toHaveLength(MAX_REFS);

    useComposerStore.getState().setText('s-2', '草稿');
    useComposerStore.getState().setText('s-2', '');
    expect(useComposerStore.getState().drafts['s-2']).toBeUndefined();
  });
});

describe('composer store · send', () => {
  it('空内容：跳过且不调用 run_start', async () => {
    const outcome = await useComposerStore.getState().send({ sessionId: 's-1', target: 'controller' });
    expect(outcome).toEqual({ status: 'skipped', reason: 'empty' });
    expect(fake.ipc.runStart).not.toHaveBeenCalled();
  });

  it('超过 maxPromptBytes：前端拦截，不调用 run_start，草稿保留', async () => {
    const text = '汉'.repeat(Math.ceil(LIMITS.maxPromptBytes / 3)); // 字符数 < 上限，但 UTF-8 字节 > 上限
    useComposerStore.getState().setText('s-1', text);
    const outcome = await useComposerStore.getState().send({ sessionId: 's-1', target: 'controller' });
    expect(outcome).toMatchObject({ status: 'blocked', reason: 'too-large', maxBytes: LIMITS.maxPromptBytes });
    expect(fake.ipc.runStart).not.toHaveBeenCalled();
    expect(useComposerStore.getState().drafts['s-1'].text).toBe(text);
  });

  it('目标不可用：拦截并返回原因，不调用 run_start', async () => {
    useComposerStore.getState().setText('s-1', 'hi');
    const outcome = await useComposerStore
      .getState()
      .send({ sessionId: 's-1', target: REMOTE_CLAUDE_TARGET_ID, blockedReason: 'remote-mac-a 离线' });
    expect(outcome).toEqual({ status: 'blocked', reason: 'target-unavailable', message: 'remote-mac-a 离线' });
    expect(fake.ipc.runStart).not.toHaveBeenCalled();
  });

  it('成功：run_start 带 refs 与 target（远端目标带选出的节点）；清空草稿并记下乐观的运行中 span；在途重复发送被跳过', async () => {
    let resolve: (value: { turnId: string; spanId: string }) => void = () => undefined;
    fake.ipc.runStart.mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    useComposerStore.getState().setText('s-1', '  梳理 IPC  \n');
    useComposerStore.getState().addRef('s-1', 'docs/a.md');
    const input = { sessionId: 's-1', target: REMOTE_CLAUDE_TARGET_ID, remoteNode: 'remote-mac-a' };
    const first = useComposerStore.getState().send(input);
    const second = await useComposerStore.getState().send(input);
    expect(second).toEqual({ status: 'skipped', reason: 'busy' });
    expect(fake.ipc.runStart).toHaveBeenCalledTimes(1);
    expect(fake.ipc.runStart).toHaveBeenCalledWith({
      sessionId: 's-1',
      prompt: '  梳理 IPC',
      refs: ['docs/a.md'],
      target: { role: 'claude', node: 'remote-mac-a' },
    });
    resolve({ turnId: 't-9', spanId: 'sp-9' });
    expect(await first).toEqual({ status: 'sent', spanId: 'sp-9', turnId: 't-9' });
    const state = useComposerStore.getState();
    expect(state.drafts['s-1']).toBeUndefined();
    expect(state.sending).toEqual({});
    expect(state.pending['s-1']).toMatchObject({ spanId: 'sp-9', turnId: 't-9' });
  });

  it('失败：记录 AppError（供提示行显示），草稿保留', async () => {
    fake.ipc.runStart.mockImplementation(async () => {
      throw { code: 'AGY_PROXY_PRECONDITION', message: 'agy 缺少代理', retryable: false };
    });
    useComposerStore.getState().setText('s-1', 'hi');
    const outcome = await useComposerStore.getState().send({ sessionId: 's-1', target: 'controller' });
    expect(outcome.status).toBe('failed');
    expect(useComposerStore.getState().errors['s-1']?.code).toBe('AGY_PROXY_PRECONDITION');
    expect(useComposerStore.getState().drafts['s-1'].text).toBe('hi');
    useComposerStore.getState().dismissError('s-1');
    expect(useComposerStore.getState().errors['s-1']).toBeUndefined();
  });
});

describe('composer store · cancel', () => {
  it('run_cancel 防连击：在途期间重复点击只发一次；终态后 settleCancel 解除', async () => {
    const first = useComposerStore.getState().cancel('sp-1');
    const second = await useComposerStore.getState().cancel('sp-1');
    expect(second).toBe('skipped');
    expect(await first).toBe('requested');
    expect(fake.ipc.runCancel).toHaveBeenCalledTimes(1);
    expect(fake.ipc.runCancel).toHaveBeenCalledWith({ spanId: 'sp-1', reason: 'user' });
    expect(useComposerStore.getState().cancelling['sp-1']).toBe(true);
    useComposerStore.getState().settleCancel('sp-1');
    expect(useComposerStore.getState().cancelling).toEqual({});
  });

  it('RUN_NOT_ACTIVE：视为已结束，清除指向该 span 的乐观运行中标记；其他错误提示 Toast', async () => {
    useComposerStore.setState({ pending: { 's-1': { spanId: 'sp-1', turnId: 't-1', at: 0 } } });
    fake.ipc.runCancel.mockImplementationOnce(async () => {
      throw { code: 'RUN_NOT_ACTIVE', message: '已结束', retryable: false };
    });
    expect(await useComposerStore.getState().cancel('sp-1')).toBe('not-active');
    expect(useComposerStore.getState().pending).toEqual({});
    expect(useComposerStore.getState().cancelling).toEqual({});

    fake.ipc.runCancel.mockImplementationOnce(async () => {
      throw { code: 'DB_ERROR', message: '写库失败', retryable: true };
    });
    expect(await useComposerStore.getState().cancel('sp-2')).toBe('failed');
    expect(useToastStore.getState().toasts[0]).toMatchObject({ tone: 'error', title: '停止运行失败', code: 'DB_ERROR' });
  });
});

describe('composer store · 别名默认值', () => {
  it('aliases_snapshot 失败时静默保留回落值；只读取一次（force 重新读取）', async () => {
    await useComposerStore.getState().loadAliasDefaults();
    await useComposerStore.getState().loadAliasDefaults();
    expect(fake.ipc.aliasesSnapshot).toHaveBeenCalledTimes(1);
    expect(useComposerStore.getState()).toMatchObject({ aliasesStatus: 'error', maxPromptBytes: LIMITS.maxPromptBytes });
    expect(useComposerStore.getState().profiles.controller).toEqual(FALLBACK_PROFILES.controller);

    fake.ipc.aliasesSnapshot.mockImplementation(async () => ({
      roles: [{ id: 'controller', default: { alias: 'flash', effort: 'medium', node: 'local' } }],
      aliases: [{ id: 'flash', executable: 'agy' }],
      limits: { maxPromptBytes: 65536 },
    }));
    await useComposerStore.getState().loadAliasDefaults({ force: true });
    expect(useComposerStore.getState()).toMatchObject({ aliasesStatus: 'ready', maxPromptBytes: 65536 });
    expect(useComposerStore.getState().profiles.controller.alias).toBe('flash');
  });
});
