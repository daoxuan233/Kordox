/**
 * V1.2 M0-F04 安全策略 state 层单测（通用放置规则，与后端 PolicyEngine::check_placement 同语义）：
 * - 匹配：modelGlobMatches（区分大小写的 `*` / `?` 通配）、placementRuleMatches（provider 不区分大小写、设备范围）、
 *   matchPlacementRule（自上而下首条已启用且命中的规则生效，无命中 = 放行）；
 * - 本机判定：evaluateLocalPlacement / isLocalExecutableAllowed / localPlacementResolver（策略优先、快照回落、未就绪 null）；
 * - 规则编辑辅助：新增 / 编辑 / 删除 / 上移下移 / 规范化 / 校验 / 摘要 / 无条件规则 / 迁移规则识别；
 * - 透传白名单工具函数（normalizeEnvNames / withPassthrough）；
 * - usePolicyStore：load（迁移提示只出现一次）/ setPreset / saveRules / resolveMigratedRules / setPassthrough 的请求形状、
 *   失败写入 saveError、成功后强制重读别名快照与 CLI 状态；
 * - 策略驱动的本机锁定（nodes.ts）：放置规则禁止 → 锁定并以「安全策略」呈现；锁定的工具不进入 live 探针清单。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（state 层只经 client.ts 访问后端；不引用开发态 mock 目录）。
 * 夹具一律使用中立的设备 / 通道 ID（box-1 / ssh），不出现内部代号。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AliasSnapshot, CliStatus, ExecutableView, PlacementRule, PolicyProfile, PolicyUpdateReq, RunnerView } from '../../ipc/types';
import { resetAliasesStore, useAliasesStore } from '../aliases';
import { resetCliStatusStore } from '../cliStatus';
import {
  buildLocalExecutorRows,
  isLocallyLocked,
  liveProbeTargets,
  lockedExecutables,
  sanitizeProbeExecutables,
} from '../nodes';
import {
  DEVICE_SCOPE_KINDS,
  PLACEMENT_EFFECTS,
  PLACEMENT_LOCAL_DEVICE,
  POLICY_DENIED_REASON,
  PRESET_RULES,
  addPlacementRule,
  createPlacementRule,
  describePlacementRule,
  deviceScopeKind,
  enabledMigratedRules,
  evaluateLocalPlacement,
  isBlanketDenyRule,
  isLocalExecutableAllowed,
  isMigratedRule,
  isPolicyLockReason,
  isPolicyProfile,
  isUnconditionalRule,
  localPlacementResolver,
  matchPlacementRule,
  modelGlobMatches,
  movePlacementRule,
  newPlacementRuleId,
  normalizeEnvNames,
  normalizePlacementRule,
  placementRuleFieldErrors,
  placementRuleMatches,
  placementRulesEqual,
  readLocalExecutableAllowed,
  removePlacementRule,
  resetPolicyStore,
  updatePlacementRule,
  usePolicyStore,
  validatePlacementRule,
  withPassthrough,
  type PlacementTarget,
} from '../policy';
import { toast } from '../toast';

const ipcMock = vi.hoisted(() => ({
  policyGet: vi.fn(),
  policyUpdate: vi.fn(),
  aliasesSnapshot: vi.fn(),
  cliStatus: vi.fn(),
  nodeStatus: vi.fn(),
}));

vi.mock('../../ipc/client', () => ({ ipc: ipcMock }));

const T = Date.UTC(2026, 11, 2, 3, 0, 0);

/* ───────────────────────── fixtures ───────────────────────── */

function rule(id: string, patch: Partial<PlacementRule> = {}, selector: Partial<PlacementRule['selector']> = {}): PlacementRule {
  return {
    id,
    enabled: true,
    selector: { deviceScope: 'local', ...selector },
    effect: 'deny',
    origin: 'user',
    ...patch,
  };
}

/** 禁止在本机运行 anthropic 厂商的工具（典型的设备限制）。 */
const DENY_ANTHROPIC_LOCAL = rule('deny-anthropic-local', {}, { provider: 'anthropic' });
/** 由旧版设置迁移而来的同类限制（origin = migrated）。 */
const MIGRATED = rule('migrated-local', { origin: 'migrated', reason: 'Preserved the previous local execution restriction' }, { provider: 'anthropic' });

function profile(id: PolicyProfile['id'], placementRules: PlacementRule[] = [], passthroughAllowlist: Record<string, string[]> = {}): PolicyProfile {
  return { id, active: true, rules: { placementRules }, passthroughAllowlist, updatedAt: T };
}

function exe(id: string, supportsProviders: string[], patch: Partial<ExecutableView> = {}): ExecutableView {
  return { id, display: id, enabled: true, localEnabled: true, localDisabledReason: null, supportsProviders, ...patch };
}

const EXECUTABLES: ExecutableView[] = [
  exe('agy', ['google', 'anthropic']),
  exe('codex', ['openai']),
  exe('claude', ['anthropic']),
];

const SNAPSHOT: Pick<AliasSnapshot, 'executables' | 'policies'> = {
  executables: EXECUTABLES,
  policies: { envStripPatterns: [], envStripNames: [], placementRules: [DENY_ANTHROPIC_LOCAL] },
};

function cli(executable: string, patch: Partial<CliStatus> = {}): CliStatus {
  return {
    executable,
    display: executable,
    resolvedPath: `C:\\tools\\${executable}.exe`,
    programKind: 'exe',
    version: `${executable} 1.0`,
    state: 'ready',
    proxyEnv: 'n/a',
    apiKeyEnvMasked: [],
    runningSpans: 0,
    lastProbeAt: T,
    detail: null,
    localEnabled: true,
    disabledReason: null,
    ...patch,
  };
}

function target(patch: Partial<PlacementTarget> = {}): PlacementTarget {
  return { provider: 'anthropic', executable: 'claude', model: null, deviceId: PLACEMENT_LOCAL_DEVICE, local: true, ...patch };
}

beforeEach(() => {
  resetPolicyStore();
  resetAliasesStore();
  resetCliStatusStore();
  ipcMock.policyGet.mockImplementation(() => Promise.resolve(profile('standard')));
  ipcMock.policyUpdate.mockImplementation((req: PolicyUpdateReq) =>
    Promise.resolve({ ...profile(req.id, req.rules?.placementRules ?? [], req.passthroughAllowlist ?? {}) }),
  );
  ipcMock.aliasesSnapshot.mockImplementation(() => Promise.reject({ code: 'NOT_IMPLEMENTED', message: 'n/a', retryable: false }));
  ipcMock.cliStatus.mockImplementation(() => Promise.resolve([]));
  ipcMock.nodeStatus.mockImplementation(() => Promise.resolve([]));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

/* ───────────────────────── 匹配 ───────────────────────── */

describe('放置规则匹配（与后端 check_placement 同语义）', () => {
  it('modelGlobMatches：区分大小写，`*` 匹配任意串（含空串），`?` 匹配单个字符', () => {
    expect(modelGlobMatches('claude-*', 'claude-opus-5-5')).toBe(true);
    expect(modelGlobMatches('claude-*', 'Claude-opus-5-5')).toBe(false);
    expect(modelGlobMatches('gpt-?', 'gpt-5')).toBe(true);
    expect(modelGlobMatches('gpt-?', 'gpt-55')).toBe(false);
    expect(modelGlobMatches('*-mini', 'o4-mini')).toBe(true);
    expect(modelGlobMatches('a*b*c', 'axxbyyc')).toBe(true);
    expect(modelGlobMatches('a*b*c', 'axxbyy')).toBe(false);
    expect(modelGlobMatches('*', '')).toBe(true);
    expect(modelGlobMatches('', '')).toBe(true);
    expect(modelGlobMatches('', 'x')).toBe(false);
    expect(modelGlobMatches('exact', 'exact')).toBe(true);
  });

  it('placementRuleMatches：provider 不区分大小写；executable 精确匹配；带 model 条件时目标必须带模型；未启用永不命中', () => {
    const anthropic = rule('r', {}, { provider: 'Anthropic' });
    expect(placementRuleMatches(anthropic, target())).toBe(true);
    expect(placementRuleMatches(anthropic, target({ provider: null }))).toBe(false);
    expect(placementRuleMatches({ ...anthropic, enabled: false }, target())).toBe(false);

    const codex = rule('c', {}, { executable: 'codex' });
    expect(placementRuleMatches(codex, target({ executable: 'codex', provider: 'openai' }))).toBe(true);
    expect(placementRuleMatches(codex, target({ executable: 'Codex', provider: 'openai' }))).toBe(false);

    const model = rule('m', {}, { model: 'gpt-*', deviceScope: 'any' });
    expect(placementRuleMatches(model, target({ model: 'gpt-5' }))).toBe(true);
    expect(placementRuleMatches(model, target({ model: null }))).toBe(false);
  });

  it('设备范围：any / local / remote / 指定设备', () => {
    const remoteTarget = target({ deviceId: 'box-1', local: false });
    expect(placementRuleMatches(rule('a', {}, { deviceScope: 'any' }), remoteTarget)).toBe(true);
    expect(placementRuleMatches(rule('l', {}, { deviceScope: 'local' }), remoteTarget)).toBe(false);
    expect(placementRuleMatches(rule('r', {}, { deviceScope: 'remote' }), remoteTarget)).toBe(true);
    expect(placementRuleMatches(rule('r', {}, { deviceScope: 'remote' }), target())).toBe(false);
    expect(placementRuleMatches(rule('d', {}, { deviceScope: { device: 'box-1' } }), remoteTarget)).toBe(true);
    expect(placementRuleMatches(rule('d', {}, { deviceScope: { device: 'box-2' } }), remoteTarget)).toBe(false);
  });

  it('matchPlacementRule：自上而下首条已启用且命中的规则生效；无命中 → null（默认放行）', () => {
    const disabled = rule('off', { enabled: false, effect: 'allow' }, { provider: 'anthropic' });
    const allow = rule('allow-first', { effect: 'allow' }, { provider: 'anthropic' });
    expect(matchPlacementRule([disabled, allow, DENY_ANTHROPIC_LOCAL], target())?.id).toBe('allow-first');
    expect(matchPlacementRule([disabled, DENY_ANTHROPIC_LOCAL, allow], target())?.id).toBe('deny-anthropic-local');
    expect(matchPlacementRule([DENY_ANTHROPIC_LOCAL], target({ provider: 'openai', executable: 'codex' }))).toBeNull();
    expect(matchPlacementRule([], target())).toBeNull();
  });
});

/* ───────────────────────── 本机判定 ───────────────────────── */

describe('本机放置判定（evaluateLocalPlacement / resolver）', () => {
  it('策略未就绪且快照也没有规则 → null；没有规则 → 允许（全部开放）', () => {
    expect(evaluateLocalPlacement(null, null, 'claude')).toBeNull();
    expect(evaluateLocalPlacement(undefined, { executables: EXECUTABLES }, 'claude')).toBeNull();
    expect(evaluateLocalPlacement(profile('standard'), SNAPSHOT, 'claude')).toEqual({ rule: null, effect: 'allow', allowed: true });
  });

  it('厂商取工具唯一声明的厂商：单一 anthropic 的工具被禁止，多厂商工具不参与厂商条件', () => {
    const deny = profile('custom', [DENY_ANTHROPIC_LOCAL]);
    expect(evaluateLocalPlacement(deny, SNAPSHOT, 'claude')).toEqual({ rule: DENY_ANTHROPIC_LOCAL, effect: 'deny', allowed: false });
    expect(evaluateLocalPlacement(deny, SNAPSHOT, 'agy')).toEqual({ rule: null, effect: 'allow', allowed: true });
    expect(isLocalExecutableAllowed(deny, SNAPSHOT, 'codex')).toBe(true);
  });

  it('policy_get 优先；未就绪时回落到别名快照中投影的规则', () => {
    expect(isLocalExecutableAllowed(profile('standard'), SNAPSHOT, 'claude')).toBe(true);
    expect(isLocalExecutableAllowed(null, SNAPSHOT, 'claude')).toBe(false);
  });

  it('需确认（confirm）视为允许，并带回命中的规则', () => {
    const confirm = rule('confirm-codex', { effect: 'confirm' }, { executable: 'codex' });
    expect(evaluateLocalPlacement(profile('custom', [confirm]), SNAPSHOT, 'codex')).toEqual({
      rule: confirm,
      effect: 'confirm',
      allowed: true,
    });
  });

  it('快照未就绪：带厂商条件且其余条件命中的规则无法判定 → null；不依赖厂商的规则照常判定', () => {
    expect(isLocalExecutableAllowed(profile('custom', [DENY_ANTHROPIC_LOCAL]), null, 'claude')).toBeNull();
    const remoteOnly = rule('remote-anthropic', {}, { provider: 'anthropic', deviceScope: 'remote' });
    expect(isLocalExecutableAllowed(profile('custom', [remoteOnly]), null, 'claude')).toBe(true);
    const codex = rule('deny-codex', {}, { executable: 'codex' });
    expect(isLocalExecutableAllowed(profile('custom', [codex]), null, 'codex')).toBe(false);
  });

  it('localPlacementResolver：逐个工具判定；readLocalExecutableAllowed 读取当前 store', () => {
    const resolve = localPlacementResolver(profile('custom', [DENY_ANTHROPIC_LOCAL]), SNAPSHOT);
    expect(['agy', 'codex', 'claude', 'claude'].map(resolve)).toEqual([true, true, false, false]);
    expect(localPlacementResolver(null, null)('claude')).toBeNull();

    expect(readLocalExecutableAllowed('claude')).toBeNull();
    usePolicyStore.getState().applyProfile(profile('custom', [DENY_ANTHROPIC_LOCAL]));
    useAliasesStore.setState({ snapshot: { ...SNAPSHOT } as unknown as AliasSnapshot, status: 'ready' });
    expect(readLocalExecutableAllowed('claude')).toBe(false);
    expect(readLocalExecutableAllowed('codex')).toBe(true);
  });

  it('策略锁定原因：只有后端的策略原文被识别为「安全策略」', () => {
    expect(isPolicyLockReason(POLICY_DENIED_REASON)).toBe(true);
    expect(isPolicyLockReason('Disabled')).toBe(false);
    expect(isPolicyLockReason(null)).toBe(false);
  });
});

/* ───────────────────────── 编辑辅助 ───────────────────────── */

describe('放置规则编辑辅助（纯函数）', () => {
  it('新规则：ID 为 rule-<n>（跳过已占用编号）；缺省本机 · 允许 · 已启用 · 用户规则（不会误锁全部本机工具）', () => {
    expect(newPlacementRuleId([])).toBe('rule-1');
    expect(newPlacementRuleId([{ id: 'rule-2' }])).toBe('rule-3');
    expect(createPlacementRule([], { executable: 'codex' })).toEqual({
      id: 'rule-1',
      enabled: true,
      selector: { deviceScope: 'local', executable: 'codex' },
      effect: 'allow',
      origin: 'user',
    });
    expect(createPlacementRule([], { effect: 'deny' }).effect).toBe('deny');
    const before = [DENY_ANTHROPIC_LOCAL];
    const added = addPlacementRule(before);
    expect(added.map((item) => item.id)).toEqual(['deny-anthropic-local', 'rule-2']);
    expect(added[1]).toMatchObject({ effect: 'allow', enabled: true, selector: { deviceScope: 'local' } });
    expect(isBlanketDenyRule(added[1])).toBe(false);
    expect(before).toHaveLength(1);
  });

  it('高风险规则：已启用、「禁止」且没有任何条件时为 isBlanketDenyRule；补充条件 / 停用 / 改为允许后不再是', () => {
    const blanket = rule('b', {}, { executable: ' ', provider: '', model: null });
    expect(isBlanketDenyRule(blanket)).toBe(true);
    expect(isBlanketDenyRule(rule('b', {}, { deviceScope: 'any' }))).toBe(true);
    expect(isBlanketDenyRule(rule('b', {}, { executable: 'codex' }))).toBe(false);
    expect(isBlanketDenyRule(rule('b', { enabled: false }))).toBe(false);
    expect(isBlanketDenyRule(rule('b', { effect: 'confirm' }))).toBe(false);
    expect(isBlanketDenyRule(rule('b', { effect: 'allow' }))).toBe(false);
    expect(isBlanketDenyRule(DENY_ANTHROPIC_LOCAL)).toBe(false);
  });

  it('编辑：只改补丁中的字段；null / 空串表示「不限」；不修改原数组', () => {
    const rules = [DENY_ANTHROPIC_LOCAL, rule('deny-codex', {}, { executable: 'codex' })];
    const next = updatePlacementRule(rules, 'deny-codex', {
      effect: 'confirm',
      deviceScope: { device: 'box-1' },
      model: 'gpt-*',
      executable: null,
      reason: '远端设备需确认',
    });
    expect(next[0]).toBe(rules[0]);
    expect(next[1]).toEqual({
      id: 'deny-codex',
      enabled: true,
      selector: { deviceScope: { device: 'box-1' }, executable: null, model: 'gpt-*' },
      effect: 'confirm',
      origin: 'user',
      reason: '远端设备需确认',
    });
    expect(rules[1].effect).toBe('deny');
    expect(updatePlacementRule(rules, 'deny-codex', { enabled: false })[1].enabled).toBe(false);
  });

  it('删除与上移 / 下移（越界原样返回副本）', () => {
    const rules = [rule('a'), rule('b'), rule('c')];
    expect(removePlacementRule(rules, 'b').map((item) => item.id)).toEqual(['a', 'c']);
    expect(movePlacementRule(rules, 'c', -1).map((item) => item.id)).toEqual(['a', 'c', 'b']);
    expect(movePlacementRule(rules, 'a', 1).map((item) => item.id)).toEqual(['b', 'a', 'c']);
    const top = movePlacementRule(rules, 'a', -1);
    expect(top.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(top).not.toBe(rules);
    expect(movePlacementRule(rules, 'c', 1).map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(movePlacementRule(rules, 'missing', 1).map((item) => item.id)).toEqual(['a', 'b', 'c']);
  });

  it('规范化：去空白、空条件与空说明省略、设备 ID 去空白；比较时忽略这些差异', () => {
    const messy = rule('x', { reason: '  ' }, { provider: ' openai ', executable: '', model: null, deviceScope: { device: ' box-1 ' } });
    expect(normalizePlacementRule(messy)).toEqual({
      id: 'x',
      enabled: true,
      selector: { deviceScope: { device: 'box-1' }, provider: 'openai' },
      effect: 'deny',
      origin: 'user',
    });
    expect(placementRulesEqual([messy], [rule('x', {}, { provider: 'openai', deviceScope: { device: 'box-1' } })])).toBe(true);
    expect(placementRulesEqual([messy], [rule('x', { effect: 'allow' }, { provider: 'openai', deviceScope: { device: 'box-1' } })])).toBe(false);
  });

  it('校验：指定设备必须填写设备 ID；条件中不能含空白', () => {
    expect(validatePlacementRule(DENY_ANTHROPIC_LOCAL)).toEqual([]);
    expect(validatePlacementRule(rule('d', {}, { deviceScope: { device: '  ' } }))).toEqual(['请填写设备 ID']);
    expect(validatePlacementRule(rule('w', {}, { executable: 'my tool', provider: 'open ai', model: 'gpt 5' }))).toEqual([
      '可执行文件名不能包含空白',
      '厂商标识不能包含空白',
      '模型名不能包含空白',
    ]);
    // 逐字段：界面据此只给出错的输入框标 aria-invalid
    expect(placementRuleFieldErrors(DENY_ANTHROPIC_LOCAL)).toEqual({});
    expect(placementRuleFieldErrors(rule('w', {}, { executable: 'my tool', deviceScope: { device: '' } }))).toEqual({
      device: '请填写设备 ID',
      executable: '可执行文件名不能包含空白',
    });
    expect(placementRuleFieldErrors(rule('p', {}, { provider: 'open ai', model: 'gpt-5' }))).toEqual({ provider: '厂商标识不能包含空白' });
  });

  it('摘要与无条件规则提醒', () => {
    expect(describePlacementRule(rule('c', {}, { executable: 'codex' }))).toBe('本机 · 可执行文件 codex → 禁止');
    expect(describePlacementRule(rule('a', { effect: 'confirm' }, { deviceScope: 'any' }))).toBe('任意设备 · 全部工具 → 需确认');
    expect(
      describePlacementRule(rule('m', { effect: 'allow' }, { deviceScope: { device: 'box-1' }, model: 'gpt-*', provider: 'openai' })),
    ).toBe('设备 box-1 · 模型 gpt-* · 厂商 openai → 允许');
    expect(describePlacementRule(rule('e', {}, { deviceScope: { device: '' } }))).toBe('设备 （未填写） · 全部工具 → 禁止');
    expect(isUnconditionalRule(rule('u', {}, { provider: ' ', executable: '' }))).toBe(true);
    expect(isUnconditionalRule(DENY_ANTHROPIC_LOCAL)).toBe(false);
  });

  it('设备范围类别、效果枚举与迁移规则识别', () => {
    expect(DEVICE_SCOPE_KINDS).toEqual(['local', 'remote', 'any', 'device']);
    expect(PLACEMENT_EFFECTS).toEqual(['allow', 'confirm', 'deny']);
    expect(deviceScopeKind('remote')).toBe('remote');
    expect(deviceScopeKind({ device: 'box-1' })).toBe('device');
    expect(isMigratedRule(MIGRATED)).toBe(true);
    expect(isMigratedRule(DENY_ANTHROPIC_LOCAL)).toBe(false);
    expect(enabledMigratedRules([MIGRATED, { ...MIGRATED, id: 'off', enabled: false }, DENY_ANTHROPIC_LOCAL])).toEqual([MIGRATED]);
  });

  it('预设规则与形状校验', () => {
    expect(PRESET_RULES).toEqual({ strict: { placementRules: [] }, standard: { placementRules: [] } });
    expect(isPolicyProfile(profile('custom', [DENY_ANTHROPIC_LOCAL, rule('d', {}, { deviceScope: { device: 'box-1' } })]))).toBe(true);
    expect(isPolicyProfile({ id: 'nope', rules: { placementRules: [] }, passthroughAllowlist: {} })).toBe(false);
    expect(isPolicyProfile({ id: 'strict', rules: {}, passthroughAllowlist: {} })).toBe(false);
    expect(isPolicyProfile({ id: 'strict', rules: { placementRules: [null] }, passthroughAllowlist: {} })).toBe(false);
    expect(isPolicyProfile(profile('custom', [{ ...DENY_ANTHROPIC_LOCAL, effect: 'block' as unknown as PlacementRule['effect'] }]))).toBe(false);
    expect(isPolicyProfile(profile('custom', [{ ...DENY_ANTHROPIC_LOCAL, origin: 'system' as unknown as PlacementRule['origin'] }]))).toBe(false);
  });
});

/* ───────────────────────── 透传白名单 ───────────────────────── */

describe('透传白名单工具函数', () => {
  it('normalizeEnvNames：按逗号 / 空白拆分、去重、保留顺序，非法名称单列', () => {
    expect(normalizeEnvNames(' OPENAI_API_KEY, ANTHROPIC_API_KEY；OPENAI_API_KEY  1BAD bad-name _OK ')).toEqual({
      names: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', '_OK'],
      invalid: ['1BAD', 'bad-name'],
    });
    expect(normalizeEnvNames(['A', '', 'A', 'B'])).toEqual({ names: ['A', 'B'], invalid: [] });
  });

  it('withPassthrough：设置 / 替换某个驱动的条目，空列表删除条目，不修改原对象', () => {
    const before = { agy: ['GEMINI_API_KEY'], codex: ['OPENAI_API_KEY'] };
    const next = withPassthrough(before, 'codex', ['OPENAI_API_KEY', 'OPENAI_BASE_URL']);
    expect(next).toEqual({ agy: ['GEMINI_API_KEY'], codex: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'] });
    expect(withPassthrough(next, 'agy', [])).toEqual({ codex: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'] });
    expect(before).toEqual({ agy: ['GEMINI_API_KEY'], codex: ['OPENAI_API_KEY'] });
  });
});

/* ───────────────────────── store ───────────────────────── */

describe('usePolicyStore', () => {
  it('load：读取一次并缓存；force 重新读取', async () => {
    await usePolicyStore.getState().load();
    expect(usePolicyStore.getState()).toMatchObject({ status: 'ready', profile: { id: 'standard' } });
    await usePolicyStore.getState().load();
    expect(ipcMock.policyGet).toHaveBeenCalledTimes(1);
    ipcMock.policyGet.mockImplementationOnce(() => Promise.resolve(profile('strict')));
    await usePolicyStore.getState().load({ force: true });
    expect(ipcMock.policyGet).toHaveBeenCalledTimes(2);
    expect(usePolicyStore.getState().profile?.id).toBe('strict');
  });

  it('load：存在已启用的迁移规则时提示一次（重复读取不再提示）；形状不符视为错误', async () => {
    const warn = vi.spyOn(toast, 'warn');
    ipcMock.policyGet.mockImplementation(() => Promise.resolve(profile('custom', [MIGRATED])));
    await usePolicyStore.getState().load();
    await usePolicyStore.getState().load({ force: true });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe('已保留旧版的设备限制');

    ipcMock.policyGet.mockImplementationOnce(() => Promise.resolve({ id: 'custom', rules: {} }));
    await usePolicyStore.getState().load({ force: true });
    expect(usePolicyStore.getState().status).toBe('error');
    expect(usePolicyStore.getState().profile?.id).toBe('custom');
  });

  it('load 失败：status = error，profile 保持 null（界面按「未知」处理）', async () => {
    ipcMock.policyGet.mockImplementationOnce(() => Promise.reject({ code: 'DB_ERROR', message: 'locked', retryable: true }));
    await usePolicyStore.getState().load();
    expect(usePolicyStore.getState()).toMatchObject({ status: 'error', profile: null });
    expect(usePolicyStore.getState().error?.code).toBe('DB_ERROR');
  });

  it('setPreset：固定预设不带规则、保留透传白名单；成功后重读快照与 CLI 状态', async () => {
    ipcMock.policyGet.mockImplementationOnce(() => Promise.resolve(profile('custom', [DENY_ANTHROPIC_LOCAL], { codex: ['OPENAI_API_KEY'] })));
    await usePolicyStore.getState().load();

    await usePolicyStore.getState().setPreset('standard');
    expect(ipcMock.policyUpdate).toHaveBeenLastCalledWith({
      id: 'standard',
      rules: { placementRules: [] },
      passthroughAllowlist: { codex: ['OPENAI_API_KEY'] },
    });
    expect(usePolicyStore.getState().profile).toMatchObject({ id: 'standard', rules: { placementRules: [] } });
    await vi.waitFor(() => expect(ipcMock.aliasesSnapshot).toHaveBeenCalled());
    expect(ipcMock.cliStatus).toHaveBeenCalled();
  });

  it('saveRules：规范化后提交并切换为自定义规则（保留透传白名单与规则顺序）', async () => {
    usePolicyStore.getState().applyProfile(profile('standard', [], { agy: ['GEMINI_API_KEY'] }));
    const draft = [
      rule('rule-1', { reason: ' ' }, { executable: ' codex ', provider: '' }),
      rule('rule-2', { effect: 'confirm' }, { deviceScope: { device: ' box-1 ' } }),
    ];
    const saved = await usePolicyStore.getState().saveRules(draft);
    expect(ipcMock.policyUpdate).toHaveBeenLastCalledWith({
      id: 'custom',
      rules: {
        placementRules: [
          { id: 'rule-1', enabled: true, selector: { deviceScope: 'local', executable: 'codex' }, effect: 'deny', origin: 'user' },
          { id: 'rule-2', enabled: true, selector: { deviceScope: { device: 'box-1' } }, effect: 'confirm', origin: 'user' },
        ],
      },
      passthroughAllowlist: { agy: ['GEMINI_API_KEY'] },
    });
    expect(saved?.id).toBe('custom');
    expect(saved?.rules.placementRules.map((item) => item.id)).toEqual(['rule-1', 'rule-2']);
  });

  it('resolveMigratedRules：全部停用 / 全部删除只作用于已启用的迁移规则，其余规则原样保留', async () => {
    const offMigrated = { ...MIGRATED, id: 'migrated-off', enabled: false };
    const user = rule('deny-codex', {}, { executable: 'codex' });
    usePolicyStore.getState().applyProfile(profile('custom', [MIGRATED, user, offMigrated]));

    await usePolicyStore.getState().resolveMigratedRules('disable');
    expect(ipcMock.policyUpdate).toHaveBeenLastCalledWith({
      id: 'custom',
      rules: { placementRules: [normalizePlacementRule({ ...MIGRATED, enabled: false }), user, offMigrated].map(normalizePlacementRule) },
      passthroughAllowlist: {},
    });

    usePolicyStore.getState().applyProfile(profile('custom', [MIGRATED, user, offMigrated]));
    await usePolicyStore.getState().resolveMigratedRules('remove');
    expect(ipcMock.policyUpdate).toHaveBeenLastCalledWith({
      id: 'custom',
      rules: { placementRules: [user, offMigrated].map(normalizePlacementRule) },
      passthroughAllowlist: {},
    });
  });

  it('setPassthrough：自定义规则保留规则；固定预设沿用预设规则', async () => {
    usePolicyStore.getState().applyProfile(profile('custom', [DENY_ANTHROPIC_LOCAL], { codex: ['OPENAI_API_KEY'] }));
    await usePolicyStore.getState().setPassthrough('my-aider', ['OPENAI_API_KEY']);
    expect(ipcMock.policyUpdate).toHaveBeenLastCalledWith({
      id: 'custom',
      rules: { placementRules: [DENY_ANTHROPIC_LOCAL] },
      passthroughAllowlist: { codex: ['OPENAI_API_KEY'], 'my-aider': ['OPENAI_API_KEY'] },
    });

    usePolicyStore.getState().applyProfile(profile('strict', [], { codex: ['OPENAI_API_KEY'] }));
    await usePolicyStore.getState().setPassthrough('codex', []);
    expect(ipcMock.policyUpdate).toHaveBeenLastCalledWith({ id: 'strict', rules: { placementRules: [] }, passthroughAllowlist: {} });
  });

  it('保存失败：返回 null，写入 saveError；clearSaveError 清除', async () => {
    ipcMock.policyUpdate.mockImplementationOnce(() =>
      Promise.reject({ code: 'INVALID_ARGUMENT', message: 'Invalid driver or environment variable name in policy allowlist', retryable: false }),
    );
    await expect(usePolicyStore.getState().setPreset('strict')).resolves.toBeNull();
    expect(usePolicyStore.getState().saveError?.code).toBe('INVALID_ARGUMENT');
    expect(usePolicyStore.getState().saving).toBe(false);
    usePolicyStore.getState().clearSaveError();
    expect(usePolicyStore.getState().saveError).toBeNull();
  });

  it('返回形状不符：视为失败，不覆盖已有策略', async () => {
    usePolicyStore.getState().applyProfile(profile('standard'));
    ipcMock.policyUpdate.mockImplementationOnce(() => Promise.resolve({ id: 'custom' }));
    await expect(usePolicyStore.getState().saveRules([DENY_ANTHROPIC_LOCAL])).resolves.toBeNull();
    expect(usePolicyStore.getState().profile?.id).toBe('standard');
    expect(usePolicyStore.getState().saveError).not.toBeNull();
  });
});

/* ───────────────────────── 策略驱动的本机锁定 ───────────────────────── */

describe('策略驱动的本机锁定（nodes.ts · 不再写死任何工具）', () => {
  const RUNNERS: RunnerView[] = [
    { id: 'local', display: 'Local runner', enabled: true },
    { id: 'ssh', display: 'SSH runner', enabled: true },
  ];
  const CLI = [cli('agy'), cli('codex'), cli('claude'), cli('ssh', { version: 'ssh 9.6' })];
  const denyAnthropic = localPlacementResolver(profile('custom', [DENY_ANTHROPIC_LOCAL]), SNAPSHOT);
  const denyCodex = localPlacementResolver(profile('custom', [rule('deny-codex', {}, { executable: 'codex' })]), SNAPSHOT);

  it('isLocallyLocked：规则禁止 → 锁定；策略未就绪只看后端；策略已允许时忽略旧的策略锁定原因，其他原因照常生效', () => {
    expect(isLocallyLocked(cli('claude'), null, false)).toBe(true);
    expect(isLocallyLocked(cli('claude'), null, null)).toBe(false);
    expect(isLocallyLocked(cli('claude'), null)).toBe(false);
    const stale = cli('claude', { localEnabled: false, disabledReason: POLICY_DENIED_REASON, state: 'unknown' });
    expect(isLocallyLocked(stale, null, null)).toBe(true);
    expect(isLocallyLocked(stale, null, true)).toBe(false);
    expect(isLocallyLocked(cli('claude', { localEnabled: false, disabledReason: 'Disabled' }), null, true)).toBe(true);
    expect(isLocallyLocked(null, exe('agy', ['google'], { localEnabled: false }), true)).toBe(true);
  });

  it('执行器行：规则禁止的工具锁定并标「已禁用 · 安全策略」；远端通道不进入本机表', () => {
    const rows = buildLocalExecutorRows(CLI, EXECUTABLES, denyAnthropic, RUNNERS);
    expect(rows.map((row) => row.id)).toEqual(['agy', 'codex', 'claude']);
    expect(rows[2]).toMatchObject({
      locked: true,
      policyLocked: true,
      lockReason: POLICY_DENIED_REASON,
      tone: 'lock',
      stateLabel: '已禁用 · 安全策略',
    });
    expect(rows[0]).toMatchObject({ locked: false, tone: 'ok', stateLabel: '就绪' });

    // 同一套机制适用于任意工具：规则只禁止 codex 时 claude 不再锁定
    const codexRows = buildLocalExecutorRows(CLI, EXECUTABLES, denyCodex, RUNNERS);
    expect(codexRows.filter((row) => row.locked).map((row) => row.id)).toEqual(['codex']);
    expect(lockedExecutables(CLI, EXECUTABLES, denyCodex, RUNNERS)).toEqual(['codex']);
  });

  it('live 清单：锁定的工具永不进入；local 不含远端通道，remote 追加已启用的通道', () => {
    expect(liveProbeTargets('local', CLI, EXECUTABLES, RUNNERS, denyAnthropic)).toEqual(['agy', 'codex']);
    expect(liveProbeTargets('remote', CLI, EXECUTABLES, RUNNERS, denyAnthropic)).toEqual(['agy', 'codex', 'ssh']);
    expect(liveProbeTargets('remote', CLI, EXECUTABLES, [RUNNERS[0], { ...RUNNERS[1], enabled: false }], denyAnthropic)).toEqual([
      'agy',
      'codex',
    ]);
    expect(sanitizeProbeExecutables(['claude', 'agy', 'agy', 'codex', ''], CLI, EXECUTABLES, denyAnthropic, RUNNERS)).toEqual([
      'agy',
      'codex',
    ]);
    expect(sanitizeProbeExecutables(['claude', 'codex'], CLI, EXECUTABLES, denyCodex, RUNNERS)).toEqual(['claude']);
  });
});
