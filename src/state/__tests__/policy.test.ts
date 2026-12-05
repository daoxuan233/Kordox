/**
 * V1.1 安全策略 state 层单测：
 * - effectiveAllowLocalAnthropic：policy_get 优先，未就绪时回落别名快照，都没有 → null（按不允许处理）；
 * - 透传白名单工具函数（normalizeEnvNames / withPassthrough）；
 * - usePolicyStore：load / setPreset / setAllowLocalAnthropic / setPassthrough 的请求形状、失败写入 saveError、
 *   成功后强制重读别名快照与 CLI 状态；
 * - 策略驱动的本机锁定（isLocallyLocked / buildExecutorRows / sanitizeProbeExecutables）：不再前端写死禁止本机 Claude；
 * - Composer 目标：策略允许时追加「Claude（本机）」，run_start 显式提交本机节点；不允许时置灰并说明。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（state 层只经 client.ts 访问后端；不引用开发态 mock 目录）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AliasSnapshot, CliStatus, PolicyProfile } from '../../ipc/types';
import { resetAliasesStore } from '../aliases';
import { resetCliStatusStore } from '../cliStatus';
import {
  DIRECT_TARGETS,
  LOCAL_CLAUDE_TARGET_ID,
  directTargets,
  evaluateTarget,
  localNodeFromSnapshot,
  runTargetFor,
} from '../composer';
import { buildExecutorRows, isLocallyLocked, lockedExecutables, sanitizeProbeExecutables } from '../nodes';
import {
  PRESET_RULES,
  effectiveAllowLocalAnthropic,
  isPolicyProfile,
  normalizeEnvNames,
  resetPolicyStore,
  usePolicyStore,
  withPassthrough,
} from '../policy';

const ipcMock = vi.hoisted(() => ({
  policyGet: vi.fn(),
  policyUpdate: vi.fn(),
  aliasesSnapshot: vi.fn(),
  cliStatus: vi.fn(),
  nodeStatus: vi.fn(),
}));

vi.mock('../../ipc/client', () => ({ ipc: ipcMock }));

const T = Date.UTC(2026, 11, 2, 3, 0, 0);

function profile(id: PolicyProfile['id'], allow: boolean, passthroughAllowlist: Record<string, string[]> = {}): PolicyProfile {
  return { id, active: true, rules: { allowLocalAnthropic: allow }, passthroughAllowlist, updatedAt: T };
}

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

/** 后端尚未推送刷新时的旧行：claude 仅因策略被锁定（原因为内部代号）。 */
const STALE_CLAUDE = cli('claude', { localEnabled: false, disabledReason: 'U-01', state: 'unknown' });

beforeEach(() => {
  resetPolicyStore();
  resetAliasesStore();
  resetCliStatusStore();
  ipcMock.policyGet.mockImplementation(() => Promise.resolve(profile('standard', true)));
  ipcMock.policyUpdate.mockImplementation((req: { id: PolicyProfile['id']; rules?: { allowLocalAnthropic: boolean } | null; passthroughAllowlist?: Record<string, string[]> | null }) =>
    Promise.resolve(profile(req.id, req.rules?.allowLocalAnthropic ?? false, req.passthroughAllowlist ?? {})),
  );
  ipcMock.aliasesSnapshot.mockImplementation(() => Promise.reject({ code: 'NOT_IMPLEMENTED', message: 'n/a', retryable: false }));
  ipcMock.cliStatus.mockImplementation(() => Promise.resolve([]));
  ipcMock.nodeStatus.mockImplementation(() => Promise.resolve([]));
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('有效判定 effectiveAllowLocalAnthropic', () => {
  it('policy_get 优先；未就绪时回落到别名快照；都没有 → null', () => {
    const snapshotAllow = { policies: { allowLocalAnthropic: true, envStripPatterns: [], envStripNames: [] } } as Pick<AliasSnapshot, 'policies'>;
    const snapshotDeny = { policies: { allowLocalAnthropic: false, envStripPatterns: [], envStripNames: [] } } as Pick<AliasSnapshot, 'policies'>;
    expect(effectiveAllowLocalAnthropic(profile('strict', false), snapshotAllow)).toBe(false);
    expect(effectiveAllowLocalAnthropic(profile('standard', true), snapshotDeny)).toBe(true);
    expect(effectiveAllowLocalAnthropic(null, snapshotAllow)).toBe(true);
    expect(effectiveAllowLocalAnthropic(null, snapshotDeny)).toBe(false);
    expect(effectiveAllowLocalAnthropic(null, null)).toBeNull();
    expect(effectiveAllowLocalAnthropic(undefined, { policies: {} } as Pick<AliasSnapshot, 'policies'>)).toBeNull();
  });

  it('预设规则与形状校验', () => {
    expect(PRESET_RULES).toEqual({ strict: { allowLocalAnthropic: false }, standard: { allowLocalAnthropic: true } });
    expect(isPolicyProfile(profile('custom', true))).toBe(true);
    expect(isPolicyProfile({ id: 'nope', rules: { allowLocalAnthropic: true }, passthroughAllowlist: {} })).toBe(false);
    expect(isPolicyProfile({ id: 'strict', rules: {}, passthroughAllowlist: {} })).toBe(false);
  });
});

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

describe('usePolicyStore', () => {
  it('load：读取一次并缓存；force 重新读取', async () => {
    await usePolicyStore.getState().load();
    expect(usePolicyStore.getState()).toMatchObject({ status: 'ready', profile: { id: 'standard' } });
    await usePolicyStore.getState().load();
    expect(ipcMock.policyGet).toHaveBeenCalledTimes(1);
    ipcMock.policyGet.mockImplementationOnce(() => Promise.resolve(profile('strict', false)));
    await usePolicyStore.getState().load({ force: true });
    expect(ipcMock.policyGet).toHaveBeenCalledTimes(2);
    expect(usePolicyStore.getState().profile?.id).toBe('strict');
  });

  it('load 失败：status = error，profile 保持 null（界面按不允许处理）', async () => {
    ipcMock.policyGet.mockImplementationOnce(() => Promise.reject({ code: 'DB_ERROR', message: 'locked', retryable: true }));
    await usePolicyStore.getState().load();
    expect(usePolicyStore.getState()).toMatchObject({ status: 'error', profile: null });
    expect(usePolicyStore.getState().error?.code).toBe('DB_ERROR');
  });

  it('setPreset / setAllowLocalAnthropic / setPassthrough：请求形状与白名单保留；成功后重读快照与 CLI 状态', async () => {
    ipcMock.policyGet.mockImplementationOnce(() => Promise.resolve(profile('strict', false, { codex: ['OPENAI_API_KEY'] })));
    await usePolicyStore.getState().load();

    await usePolicyStore.getState().setPreset('standard');
    expect(ipcMock.policyUpdate).toHaveBeenLastCalledWith({
      id: 'standard',
      rules: { allowLocalAnthropic: true },
      passthroughAllowlist: { codex: ['OPENAI_API_KEY'] },
    });
    expect(usePolicyStore.getState().profile).toMatchObject({ id: 'standard', rules: { allowLocalAnthropic: true } });
    await vi.waitFor(() => expect(ipcMock.aliasesSnapshot).toHaveBeenCalled());
    expect(ipcMock.cliStatus).toHaveBeenCalled();

    await usePolicyStore.getState().setAllowLocalAnthropic(false);
    expect(ipcMock.policyUpdate).toHaveBeenLastCalledWith({
      id: 'custom',
      rules: { allowLocalAnthropic: false },
      passthroughAllowlist: { codex: ['OPENAI_API_KEY'] },
    });

    await usePolicyStore.getState().setPassthrough('my-aider', ['OPENAI_API_KEY']);
    expect(ipcMock.policyUpdate).toHaveBeenLastCalledWith({
      id: 'custom',
      rules: { allowLocalAnthropic: false },
      passthroughAllowlist: { codex: ['OPENAI_API_KEY'], 'my-aider': ['OPENAI_API_KEY'] },
    });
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
});

describe('策略驱动的本机锁定（不再写死禁止本机 Claude）', () => {
  it('缺省（策略未就绪 / 不允许）：claude 仍锁定，live 清单剔除 claude', () => {
    expect(isLocallyLocked('claude', cli('claude'), null)).toBe(true);
    expect(isLocallyLocked('claude', cli('claude'), null, null)).toBe(true);
    expect(isLocallyLocked('claude', cli('claude'), null, false)).toBe(true);
    expect(sanitizeProbeExecutables(['agy', 'claude'], [cli('agy'), cli('claude')], null)).toEqual(['agy']);
  });

  it('策略允许：claude 解锁；仅因策略锁定的旧记录视为已解除；其他原因的禁用仍然生效', () => {
    expect(isLocallyLocked('claude', cli('claude'), null, true)).toBe(false);
    expect(isLocallyLocked('claude', STALE_CLAUDE, null, true)).toBe(false);
    expect(isLocallyLocked('claude', cli('claude', { localEnabled: false, disabledReason: 'Disabled' }), null, true)).toBe(true);
    expect(isLocallyLocked('agy', cli('agy', { localEnabled: false, disabledReason: null }), null, true)).toBe(true);

    const rows = buildExecutorRows([cli('agy'), cli('claude')], null, true);
    expect(rows.find((row) => row.id === 'claude')).toMatchObject({ locked: false, tone: 'ok', stateLabel: '就绪' });
    expect(lockedExecutables([cli('agy'), cli('claude')], null, true)).toEqual([]);
    expect(sanitizeProbeExecutables(['agy', 'claude'], [cli('agy'), cli('claude')], null, true)).toEqual(['agy', 'claude']);
  });
});

describe('Composer 目标：本机 Claude 由策略开放', () => {
  const ctx = {
    cli: [cli('agy'), cli('codex'), cli('claude')],
    nodes: [],
    project: null,
    localNode: 'local-win',
  };

  it('策略不允许 / 未就绪：选项仍为固定 4 个；本机 Claude 置灰并说明原因', () => {
    expect(directTargets(false)).toBe(DIRECT_TARGETS);
    expect(directTargets(null).map((item) => item.id)).toEqual(['controller', 'gemini', 'codex', 'claude@mac-1']);
    const status = evaluateTarget(LOCAL_CLAUDE_TARGET_ID, { ...ctx, allowLocalAnthropic: false });
    expect(status).toMatchObject({ disabled: true, stateLabel: '未开放' });
    expect(status.reason).toContain('安全策略');
  });

  it('策略允许：追加「Claude（本机）」，就绪状态取自 cli_status；run_start 显式提交本机节点', () => {
    expect(directTargets(true).map((item) => item.id)).toEqual(['controller', 'gemini', 'codex', 'claude@mac-1', 'claude@local']);
    expect(evaluateTarget(LOCAL_CLAUDE_TARGET_ID, { ...ctx, allowLocalAnthropic: true })).toMatchObject({
      disabled: false,
      tone: 'ok',
      stateLabel: '就绪',
      displayNode: 'local-win',
    });
    expect(
      evaluateTarget(LOCAL_CLAUDE_TARGET_ID, { ...ctx, cli: [cli('claude', { state: 'missing' })], allowLocalAnthropic: true }),
    ).toMatchObject({ disabled: true, stateLabel: '未找到' });
    expect(runTargetFor(LOCAL_CLAUDE_TARGET_ID, null, 'local-win')).toEqual({ role: 'claude', node: 'local-win' });
    expect(runTargetFor(LOCAL_CLAUDE_TARGET_ID)).toEqual({ role: 'claude', node: 'local-win' });
    expect(runTargetFor('codex')).toEqual({ role: 'codex' });
  });

  it('localNodeFromSnapshot：取第一个启用的本机节点，缺失时回落 local-win', () => {
    expect(localNodeFromSnapshot(null)).toBe('local-win');
    const snapshot = {
      nodes: [
        { id: 'mac-1', display: 'mac-1', runner: 'mac-bridge', enabled: true, providers: [], agents: [], bridgeNode: 'mac-1' },
        { id: 'local-a', display: 'A', runner: 'local', enabled: false, providers: [], agents: [], bridgeNode: null },
        { id: 'local-b', display: 'B', runner: 'local', enabled: true, providers: [], agents: [], bridgeNode: null },
      ],
    } as unknown as AliasSnapshot;
    expect(localNodeFromSnapshot(snapshot)).toBe('local-b');
  });
});
