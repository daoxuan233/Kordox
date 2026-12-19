/**
 * M0-F02 · MAJOR-1：policy_update 的服务端两段确认（ApprovalGuard）。
 * - state：CONFIRMATION_REQUIRED 不算失败 → 挂起到 pendingConfirm；confirmPending 以 `{ ...req, confirm: gate }` 重发；
 *   cancelPending 放弃（Promise 落定为 null、不写 saveError、策略保持原样）；服务端换发新摘要时替换挑战等待重新核对。
 * - reason 白名单（R2 · m1）：只接受 policy_change / consent_change，其余原因的确认挑战按普通失败处理。
 * - PolicyConfirmGate：档位 / 原因 / 摘要 / 变更清单；「确认保存」与「取消」；宿主卸载时放弃挂起的确认；
 *   卸载守卫（R2 · m2）：确认请求在途时卸载，请求落定后若无宿主挂载则自动清理换发的新挑战，后续保存不再静默返回 null。
 * - PolicySettingsTab：等待确认期间其余控件锁定；取消后预设与透传白名单输入恢复原样；确认后以新策略为准。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（不引用开发态 mock 目录，G0）。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AliasSnapshot, PlacementRule, PolicyProfile, PolicyUpdateReq } from '../../../ipc/types';
import { resetAliasesStore, useAliasesStore } from '../../../state/aliases';
import { resetCliStatusStore } from '../../../state/cliStatus';
import { resetCustomDriversStore } from '../../../state/customDrivers';
import { resetPolicyStore, usePolicyStore } from '../../../state/policy';
import { useToastStore } from '../../../state/toast';
import { PolicySettingsTab } from '../../nodes/PolicySettingsTab';
import { T3_ACKNOWLEDGE } from '../ConfirmGate';
import { CONFIRM_REASON_COPY } from '../confirmationCopy';
import { PolicyConfirmGate, describePolicyChange } from '../PolicyConfirmGate';

const ipc = vi.hoisted(() => ({
  policyGet: vi.fn(),
  policyUpdate: vi.fn(),
  aliasesSnapshot: vi.fn(),
  cliStatus: vi.fn(),
  nodeStatus: vi.fn(),
  driverList: vi.fn(),
}));

vi.mock('../../../ipc/client', () => ({ ipc }));

const T = Date.UTC(2026, 11, 7, 3, 0, 0);
const DIGEST = 'a1'.repeat(32);
const DIGEST_2 = 'b2'.repeat(32);
const RULE: PlacementRule = {
  id: 'fixture-local-deny',
  enabled: true,
  selector: { provider: 'anthropic', deviceScope: 'local' },
  effect: 'deny',
  origin: 'user',
};

function profile(id: PolicyProfile['id'], passthroughAllowlist: Record<string, string[]> = {}): PolicyProfile {
  return { id, active: true, rules: { placementRules: [] }, passthroughAllowlist, updatedAt: T };
}

function challenge(digest = DIGEST, tier = 't2', reason = 'policy_change') {
  return {
    code: 'CONFIRMATION_REQUIRED',
    message: 'Policy change requires confirmation',
    retryable: false,
    detail: { confirm: { reason, digest }, tier, summary: '安全策略预设变更' },
  };
}

/** 手动落定的 policy_update（模拟确认请求在途）。 */
function deferred() {
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<never>((_, fail) => {
    reject = fail;
  });
  return { promise, reject: (reason: unknown) => reject(reason) };
}

const echo = (req: PolicyUpdateReq) => Promise.resolve(profile(req.id, req.passthroughAllowlist ?? {}));
const never = () => new Promise<never>(() => undefined);
const store = () => usePolicyStore.getState();

async function untilPending(): Promise<void> {
  await waitFor(() => expect(store().pendingConfirm).not.toBeNull());
}

beforeEach(() => {
  vi.resetAllMocks();
  resetPolicyStore();
  resetAliasesStore();
  resetCliStatusStore();
  resetCustomDriversStore();
  useToastStore.setState({ toasts: [] });
  // 保存成功后的强制重读不在本文件的关注范围：保持挂起，避免覆盖夹具
  ipc.aliasesSnapshot.mockImplementation(never);
  ipc.cliStatus.mockImplementation(never);
  ipc.nodeStatus.mockImplementation(never);
  ipc.policyGet.mockImplementation(never);
  ipc.driverList.mockImplementation(() => Promise.resolve([]));
  usePolicyStore.setState({ status: 'ready', profile: profile('standard', { agy: ['GEMINI_API_KEY'] }) });
});

afterEach(() => {
  cleanup();
  resetPolicyStore();
});

describe('describePolicyChange', () => {
  const current = profile('standard', { agy: ['GEMINI_API_KEY'], codex: ['OPENAI_API_KEY'] });

  it('逐条列出预设、放置规则条数与凭据透传增删（按工具排序）', () => {
    expect(
      describePolicyChange(
        { id: 'strict', rules: { placementRules: [] }, passthroughAllowlist: { agy: ['GEMINI_API_KEY', 'HTTP_TOKEN'] } },
        current,
      ),
    ).toEqual(['预设：标准模式 → 严格隔离', 'agy：新增凭据透传 HTTP_TOKEN', 'codex：移除凭据透传 OPENAI_API_KEY']);
    expect(
      describePolicyChange({ id: 'custom', rules: { placementRules: [RULE] }, passthroughAllowlist: current.passthroughAllowlist }, current),
    ).toEqual(['预设：标准模式 → 自定义规则', '放置规则：0 条 → 1 条']);
  });

  it('尚无策略时从「未设置」开始；没有差异时返回空清单', () => {
    expect(describePolicyChange({ id: 'standard', rules: { placementRules: [] }, passthroughAllowlist: {} }, null)).toEqual([
      '预设：未设置 → 标准模式',
    ]);
    expect(
      describePolicyChange({ id: 'standard', rules: { placementRules: [] }, passthroughAllowlist: current.passthroughAllowlist }, current),
    ).toEqual([]);
  });
});

describe('usePolicyStore · policy_update 两段确认', () => {
  it('CONFIRMATION_REQUIRED 挂起而非失败；确认后带 confirm 重发，发起保存的 Promise 才落定', async () => {
    ipc.policyUpdate.mockRejectedValueOnce(challenge()).mockImplementationOnce(echo);
    let settled: PolicyProfile | null | undefined;
    const saving = store()
      .setPreset('strict')
      .then((value) => {
        settled = value;
        return value;
      });
    await untilPending();
    expect(store()).toMatchObject({ saving: false, saveError: null, profile: { id: 'standard' } });
    expect(store().pendingConfirm?.challenge).toEqual({
      gate: { reason: 'policy_change', digest: DIGEST },
      tier: 't2',
      summary: '安全策略预设变更',
    });
    expect(settled).toBeUndefined();
    // 等待确认期间不接受新的保存
    await expect(store().setPreset('standard')).resolves.toBeNull();
    expect(ipc.policyUpdate).toHaveBeenCalledTimes(1);

    const saved = await store().confirmPending();
    expect(saved?.id).toBe('strict');
    await expect(saving).resolves.toEqual(saved);
    expect(ipc.policyUpdate).toHaveBeenLastCalledWith({
      id: 'strict',
      rules: { placementRules: [] },
      passthroughAllowlist: { agy: ['GEMINI_API_KEY'] },
      confirm: { reason: 'policy_change', digest: DIGEST },
    });
    expect(store()).toMatchObject({ pendingConfirm: null, saving: false, saveError: null, profile: { id: 'strict' } });
  });

  it('取消：Promise 落定为 null，不写 saveError，策略保持原样；之后可以重新保存', async () => {
    ipc.policyUpdate.mockRejectedValueOnce(challenge()).mockImplementationOnce(echo);
    const saving = store().setPreset('strict');
    await untilPending();
    store().cancelPending();
    await expect(saving).resolves.toBeNull();
    expect(store()).toMatchObject({ pendingConfirm: null, saving: false, saveError: null, profile: { id: 'standard' } });
    expect(ipc.policyUpdate).toHaveBeenCalledTimes(1);
    await expect(store().setPreset('strict')).resolves.toMatchObject({ id: 'strict' });
  });

  it('服务端换发新摘要：替换挑战继续等待核对，再次确认时回传新摘要', async () => {
    ipc.policyUpdate
      .mockRejectedValueOnce(challenge())
      .mockRejectedValueOnce(challenge(DIGEST_2, 't3'))
      .mockImplementationOnce(echo);
    const saving = store().setPreset('strict');
    await untilPending();
    await expect(store().confirmPending()).resolves.toBeNull();
    expect(store()).toMatchObject({ saving: false, saveError: null });
    expect(store().pendingConfirm?.challenge).toMatchObject({ gate: { digest: DIGEST_2 }, tier: 't3' });
    await expect(store().confirmPending()).resolves.toMatchObject({ id: 'strict' });
    expect(ipc.policyUpdate.mock.calls[2][0]).toMatchObject({ confirm: { reason: 'policy_change', digest: DIGEST_2 } });
    await expect(saving).resolves.toMatchObject({ id: 'strict' });
  });

  it('确认请求失败：清除挂起并写入 saveError，Promise 落定为 null', async () => {
    ipc.policyUpdate
      .mockRejectedValueOnce(challenge())
      .mockRejectedValueOnce({ code: 'DB_ERROR', message: 'database is locked', retryable: true });
    const saving = store().setPreset('strict');
    await untilPending();
    await expect(store().confirmPending()).resolves.toBeNull();
    await expect(saving).resolves.toBeNull();
    expect(store().pendingConfirm).toBeNull();
    expect(store().saveError?.code).toBe('DB_ERROR');
    expect(store().profile?.id).toBe('standard');
  });

  it('m1 · reason 白名单：consent_change 同样进入两段确认；其余原因的挑战按普通失败处理，绝不回传其摘要', async () => {
    ipc.policyUpdate.mockRejectedValueOnce(challenge(DIGEST, 't2', 'consent_change'));
    const consent = store().setPreset('strict');
    await untilPending();
    expect(store().pendingConfirm?.challenge.gate).toEqual({ reason: 'consent_change', digest: DIGEST });
    store().cancelPending();
    await expect(consent).resolves.toBeNull();

    // 首次保存即收到无关原因（如 discard_worktree）的挑战：不挂起，写入 saveError
    ipc.policyUpdate.mockRejectedValueOnce(challenge(DIGEST, 't2', 'discard_worktree'));
    await expect(store().setPreset('strict')).resolves.toBeNull();
    expect(store().pendingConfirm).toBeNull();
    expect(store().saveError?.code).toBe('CONFIRMATION_REQUIRED');

    // 确认重发时换发了无关原因的挑战：同样按失败处理，清除挂起
    ipc.policyUpdate.mockRejectedValueOnce(challenge()).mockRejectedValueOnce(challenge(DIGEST_2, 't2', 'remote_redispatch'));
    const saving = store().setPreset('strict');
    await untilPending();
    expect(store().saveError).toBeNull();
    await expect(store().confirmPending()).resolves.toBeNull();
    await expect(saving).resolves.toBeNull();
    expect(store().pendingConfirm).toBeNull();
    expect(store().saveError?.code).toBe('CONFIRMATION_REQUIRED');
    expect(ipc.policyUpdate).toHaveBeenCalledTimes(4);
    for (const [req] of ipc.policyUpdate.mock.calls) {
      expect((req as PolicyUpdateReq).confirm?.reason ?? 'policy_change').toBe('policy_change');
    }
    expect(store().profile?.id).toBe('standard');
  });
});

describe('PolicyConfirmGate', () => {
  it('没有挂起的确认时不渲染任何内容', () => {
    const { container } = render(<PolicyConfirmGate />);
    expect(container.innerHTML).toBe('');
  });

  it('展示档位、原因、摘要与变更清单；「确认保存」带回服务端摘要', async () => {
    ipc.policyUpdate.mockRejectedValueOnce(challenge()).mockImplementationOnce(echo);
    render(<PolicyConfirmGate />);
    void store().setPreset('strict');
    const gate = await screen.findByRole('alertdialog', { name: /保存安全策略.*严格隔离/ });
    expect(within(gate).getByTestId('confirm-gate-tier').textContent).toBe('T2');
    expect(within(gate).getByTestId('confirm-gate-facts').textContent).toContain(CONFIRM_REASON_COPY.policy_change.title);
    expect(within(gate).getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST);
    const changes = within(gate).getByRole('list', { name: '本次变更' });
    expect(within(changes).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['预设：标准模式 → 严格隔离']);
    expect(document.activeElement).toBe(within(gate).getByRole('button', { name: '取消' }));

    fireEvent.click(within(gate).getByRole('button', { name: '确认保存' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(ipc.policyUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'strict', confirm: { reason: 'policy_change', digest: DIGEST } }),
    );
    expect(store().profile?.id).toBe('strict');
  });

  it('T3：必须勾选核对项才能确认；「取消」放弃变更', async () => {
    ipc.policyUpdate.mockRejectedValueOnce(challenge(DIGEST, 't3'));
    render(<PolicyConfirmGate />);
    const saving = store().setPreset('strict');
    const gate = await screen.findByRole('alertdialog', { name: /保存安全策略/ });
    const confirm = within(gate).getByRole('button', { name: '确认保存' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(within(gate).getByRole('checkbox', { name: T3_ACKNOWLEDGE }));
    expect(confirm.disabled).toBe(false);
    fireEvent.click(within(gate).getByRole('button', { name: '取消' }));
    await expect(saving).resolves.toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(ipc.policyUpdate).toHaveBeenCalledTimes(1);
    expect(store()).toMatchObject({ pendingConfirm: null, saveError: null, profile: { id: 'standard' } });
  });

  it('宿主卸载时放弃挂起的确认', async () => {
    ipc.policyUpdate.mockRejectedValueOnce(challenge());
    const { unmount } = render(<PolicyConfirmGate />);
    const saving = store().setPreset('strict');
    await screen.findByRole('alertdialog', { name: /保存安全策略/ });
    unmount();
    await expect(saving).resolves.toBeNull();
    expect(store().pendingConfirm).toBeNull();
  });

  it('m2 · 确认请求在途时宿主卸载：请求落定后无宿主则自动清理换发的新挑战，之后的保存不再静默返回 null', async () => {
    const inflight = deferred();
    ipc.policyUpdate
      .mockRejectedValueOnce(challenge())
      .mockImplementationOnce(() => inflight.promise)
      .mockImplementationOnce(echo);
    const { unmount } = render(<PolicyConfirmGate />);
    const saving = store().setPreset('strict');
    const gate = await screen.findByRole('alertdialog', { name: /保存安全策略/ });
    fireEvent.click(within(gate).getByRole('button', { name: '确认保存' }));
    expect(store().saving).toBe(true);
    unmount();
    // 请求仍在途：卸载当下无法取消（cancelPending 在 saving 期间不生效），挂起仍在
    expect(store().pendingConfirm).not.toBeNull();

    // 服务端换发新挑战，而此时已没有任何宿主可以展示它
    inflight.reject(challenge(DIGEST_2, 't3'));
    await expect(saving).resolves.toBeNull();
    expect(store()).toMatchObject({ pendingConfirm: null, saving: false, saveError: null, profile: { id: 'standard' } });

    // 不再残留挂起：下一次保存照常发出并落定
    await expect(store().setPreset('strict')).resolves.toMatchObject({ id: 'strict' });
    expect(ipc.policyUpdate).toHaveBeenCalledTimes(3);
    expect(ipc.policyUpdate.mock.calls[2][0]).not.toHaveProperty('confirm');
  });

  it('m2 · 确认请求在途时宿主卸载、随后有新宿主挂载：保留服务端换发的新挑战等待重新核对', async () => {
    const inflight = deferred();
    ipc.policyUpdate.mockRejectedValueOnce(challenge()).mockImplementationOnce(() => inflight.promise);
    const first = render(<PolicyConfirmGate />);
    void store().setPreset('strict');
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '确认保存' }));
    first.unmount();
    render(<PolicyConfirmGate />);

    inflight.reject(challenge(DIGEST_2, 't3'));
    await waitFor(() => expect(screen.getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST_2));
    expect(store()).toMatchObject({ saving: false, saveError: null });
    expect(store().pendingConfirm?.challenge.gate).toEqual({ reason: 'policy_change', digest: DIGEST_2 });
    expect(screen.getByRole('checkbox', { name: T3_ACKNOWLEDGE })).toBeTruthy();
  });

  it('m2 · 首个保存请求在途时宿主卸载、随后才返回挑战：同样自动放弃，不会卡住之后的保存', async () => {
    const inflight = deferred();
    ipc.policyUpdate.mockImplementationOnce(() => inflight.promise).mockImplementationOnce(echo);
    const { unmount } = render(<PolicyConfirmGate />);
    const saving = store().setPreset('strict');
    expect(store().saving).toBe(true);
    unmount();
    inflight.reject(challenge());
    await expect(saving).resolves.toBeNull();
    expect(store()).toMatchObject({ pendingConfirm: null, saving: false, saveError: null });
    await expect(store().setPreset('strict')).resolves.toMatchObject({ id: 'strict' });
  });
});

describe('PolicySettingsTab · 两段确认', () => {
  const radio = (name: RegExp) => screen.getByRole('radio', { name }) as HTMLButtonElement;

  it('切换预设：等待确认期间控件锁定；取消后恢复原预设且不报错，确认后以新策略为准', async () => {
    ipc.policyUpdate.mockRejectedValueOnce(challenge()).mockRejectedValueOnce(challenge()).mockImplementationOnce(echo);
    const { container } = render(<PolicySettingsTab />);
    const tab = container.querySelector('.pol-tab') as HTMLElement;
    expect(tab.getAttribute('data-policy-preset')).toBe('standard');

    fireEvent.click(radio(/严格隔离/));
    let gate = await screen.findByRole('alertdialog', { name: /保存安全策略.*严格隔离/ });
    expect(gate.className).toContain('pol-confirm');
    expect(screen.getByText('等待确认…')).toBeTruthy();
    expect(radio(/标准模式/).disabled).toBe(true);
    expect(radio(/严格隔离/).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '添加第一条规则' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(within(gate).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(radio(/标准模式/).getAttribute('aria-checked')).toBe('true');
    expect(radio(/严格隔离/).disabled).toBe(false);
    expect(screen.queryByText('等待确认…')).toBeNull();
    expect(container.querySelector('.pol-save-error')).toBeNull();
    expect(JSON.stringify(useToastStore.getState().toasts)).not.toContain('安全策略已更新');

    fireEvent.click(radio(/严格隔离/));
    gate = await screen.findByRole('alertdialog', { name: /保存安全策略/ });
    fireEvent.click(within(gate).getByRole('button', { name: '确认保存' }));
    await waitFor(() => expect(tab.getAttribute('data-policy-preset')).toBe('strict'));
    expect(radio(/严格隔离/).getAttribute('aria-checked')).toBe('true');
    expect(ipc.policyUpdate).toHaveBeenCalledTimes(3);
    expect(ipc.policyUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'strict', confirm: { reason: 'policy_change', digest: DIGEST } }),
    );
    expect(JSON.stringify(useToastStore.getState().toasts)).toContain('安全策略已更新');
  });

  it('透传白名单：变更清单列出新增变量；取消后输入框回到已保存的白名单', async () => {
    useAliasesStore.setState({
      snapshot: { executables: [{ id: 'agy', display: 'Antigravity CLI' }] } as unknown as AliasSnapshot,
    });
    ipc.policyUpdate.mockRejectedValueOnce(challenge());
    const { container } = render(<PolicySettingsTab />);
    const form = container.querySelector('form[data-driver="agy"]') as HTMLFormElement;
    const input = form.querySelector('input') as HTMLInputElement;
    expect(input.value).toBe('GEMINI_API_KEY');
    fireEvent.change(input, { target: { value: 'GEMINI_API_KEY, HTTP_TOKEN' } });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));

    const gate = await screen.findByRole('alertdialog', { name: /保存安全策略.*标准模式/ });
    const changes = within(gate).getByRole('list', { name: '本次变更' });
    expect(changes.textContent).toBe('agy：新增凭据透传 HTTP_TOKEN');
    expect(input.disabled).toBe(true);
    fireEvent.click(within(gate).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(input.value).toBe('GEMINI_API_KEY'));
    expect(input.disabled).toBe(false);
    expect(store().profile?.passthroughAllowlist).toEqual({ agy: ['GEMINI_API_KEY'] });
    expect(ipc.policyUpdate).toHaveBeenCalledExactlyOnceWith({
      id: 'standard',
      rules: { placementRules: [] },
      passthroughAllowlist: { agy: ['GEMINI_API_KEY', 'HTTP_TOKEN'] },
    });
  });
});
