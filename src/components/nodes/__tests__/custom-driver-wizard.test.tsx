/**
 * V1.1 「添加自定义 CLI」3 步向导测试：
 * - 纯函数：参数串拆分 / 拼接（引号）、唯一标识自动生成（避开保留与已占用标识）、草稿 ⇄ DriverSpec 往返、逐步校验；
 * - 组件：第 1 步必填校验（不调用后端）；名称自动生成标识；第 2 步选择提示词传入方式；「保存并体检」调用
 *   driver_upsert（DriverSpec 形状与 bindings 一致）后自动 driver_probe({ live: false })，展示路径 / 版本 / 自报模型；
 *   实测连通必须在确认区再次确认后才调用 driver_probe({ live: true })；Esc 关闭向导。
 * - 放置确认冻结重发（M1-F04-A · placement_confirm，原 CustomDriverWizard.test.tsx 合并至此，消除大小写重名文件）：
 *   「保存并体检」的 driver_probe 以 CONFIRMATION_REQUIRED · placement_confirm 整体拒绝时，不当作「体检请求没有完成」，
 *   不写入 probeErrors 普通错误列表，改由统一确认区（PlacementConfirmPanel · ConfirmGate，React.lazy 按需加载）展示；
 *   确认后只用冻结的体检请求附服务端 confirm 重发（逐字段一致、仅多 confirm），重复点击只发一次。携票重发返回
 *   CONFIRMATION_REQUIRED（新 digest）→ 旧票作废、以新挑战重开；返回 CONFIRM_DIGEST_MISMATCH（detail = null /
 *   placement_confirm · expired）→「确认内容已变化 / 确认已过期」+ 已失效摘要 + 显式「重新提交以获取最新确认」，绝不自动
 *   重发；重新提交后新挑战 / 策略收敛两条分支；放弃后零请求。作用域失效：确认区打开期间该工具被重新保存 → 确认立即失效、
 *   按钮禁用、零请求。错误夹具逐字段取自真实后端形态（CONFIRMATION_REQUIRED.detail = { reason, tier, summary, digest }；
 *   CONFIRM_DIGEST_MISMATCH.detail = null 或 { reason: 'placement_confirm', diagnostic }，均不附新挑战）。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（组件只经 state 层 → client.ts 访问后端；不引用开发态 mock 目录）。
 */

import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfirmGate, CustomDriver, DriverProbeReq, DriverProbeResult, DriverSpec, DriverUpsertReq } from '../../../ipc/types';
import {
  PROMPT_MODES,
  draftToSpec,
  emptyDraft,
  joinArgs,
  resetCustomDriversStore,
  slugifyDriverId,
  specToDraft,
  splitArgs,
  useCustomDriversStore,
  validateDraftStep,
} from '../../../state/customDrivers';
import { resetWorkspaceStore } from '../../../state/projects';
import {
  PLACEMENT_CONVERGED_TEXT,
  PLACEMENT_INVALIDATED_TITLE,
  PLACEMENT_REISSUE_LABEL,
  PLACEMENT_REISSUE_NOTE,
  PLACEMENT_STALE_NOTE,
} from '../../composer/PlacementConfirmPanel';
import { CustomDriverWizard, describeDriverError } from '../CustomDriverWizard';

const hub = vi.hoisted(() => ({
  ipc: {
    driverUpsert: vi.fn(),
    driverProbe: vi.fn(),
    driverList: vi.fn(),
  },
}));

vi.mock('../../../ipc/client', () => ({
  ipc: hub.ipc,
  captureIpcBackendGuard: () => () => true,
}));

vi.setConfig({ testTimeout: 15_000 });

const T = Date.UTC(2026, 11, 2, 3, 0, 0);

function probeResult(req: DriverProbeReq): DriverProbeResult {
  return {
    id: req.id,
    resolvedPath: 'C:\\tools\\aider.exe',
    version: 'aider 0.80.0',
    models: ['aider-pro', 'aider-flash'],
    authenticated: null,
    liveOk: req.live ? true : null,
    error: null,
    probedAt: T,
  };
}

beforeEach(() => {
  resetCustomDriversStore();
  hub.ipc.driverUpsert.mockImplementation((req: DriverUpsertReq) =>
    Promise.resolve({ spec: req.spec, enabled: req.enabled ?? true, createdAt: T, updatedAt: T } satisfies CustomDriver),
  );
  hub.ipc.driverProbe.mockImplementation((req: DriverProbeReq) => Promise.resolve(probeResult(req)));
  hub.ipc.driverList.mockImplementation(() => Promise.resolve([]));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('自定义 CLI · 纯函数', () => {
  it('splitArgs / joinArgs：空白拆分，引号包裹含空格的参数；往返一致', () => {
    expect(splitArgs('  --yes-always   --model {model} ')).toEqual(['--yes-always', '--model', '{model}']);
    expect(splitArgs('--title "hello world" \'a b\' ""')).toEqual(['--title', 'hello world', 'a b', '']);
    expect(splitArgs('')).toEqual([]);
    const args = ['--message', 'two words', '', 'x'];
    expect(splitArgs(joinArgs(args))).toEqual(args);
    expect(joinArgs(null)).toBe('');
  });

  it('slugifyDriverId：小写 ASCII、折叠分隔符、避开保留与已占用标识', () => {
    expect(slugifyDriverId('My Aider CLI')).toBe('my-aider-cli');
    expect(slugifyDriverId('  ---Qwen Code!! ')).toBe('qwen-code');
    expect(slugifyDriverId('通义')).toBe('my-cli');
    expect(slugifyDriverId('Claude')).toBe('claude-custom');
    expect(slugifyDriverId('aider', ['aider', 'aider-2'])).toBe('aider-3');
  });

  it('draftToSpec / specToDraft：字段与 DriverSpec 一致，往返无损', () => {
    const draft = {
      ...emptyDraft(),
      displayName: 'Aider',
      id: 'aider',
      command: 'aider',
      listModelsArgs: '--list-models',
      baseArgs: '--yes-always --model {model}',
      promptMode: 'arg' as const,
      promptFlag: '--message',
      effortMode: 'env' as const,
      effortEnv: 'AIDER_EFFORT',
      outputParser: 'jsonl-text' as const,
      envNames: 'OPENAI_API_KEY, OPENAI_API_KEY',
      readonlyArgs: '--dry-run',
    };
    const spec = draftToSpec(draft);
    expect(spec).toEqual({
      version: 1,
      id: 'aider',
      displayName: 'Aider',
      source: 'user',
      command: 'aider',
      probe: { versionArgs: ['--version'], listModelsArgs: ['--list-models'], authCheckArgs: null },
      invoke: {
        baseArgs: ['--yes-always', '--model', '{model}'],
        promptDelivery: { mode: 'arg', flag: '--message' },
        effortDelivery: { mode: 'env', name: 'AIDER_EFFORT' },
        outputParser: 'jsonl-text',
        capabilities: [],
      },
      profiles: { readonly: { extraArgs: ['--dry-run'] }, workspace_write: null },
      defaultModel: null,
      credentialPassthrough: { allowEnvNames: ['OPENAI_API_KEY'] },
      timeoutSec: 1800,
      maxConcurrent: 2,
    });
    expect(draftToSpec(specToDraft(spec))).toEqual(spec);
  });

  it('M11：既有 mcpInjection 与 pointer 提示词方式往返无损；新建草稿不附 mcpInjection；PROMPT_MODES 覆盖绑定全部取值', () => {
    expect(PROMPT_MODES).toEqual(['stdin', 'arg', 'file-ref', 'pointer']);
    const base = draftToSpec({ ...emptyDraft(), displayName: 'Qwen Code', id: 'qwen-code', command: 'qwen' });
    expect(base).not.toHaveProperty('mcpInjection');
    const spec: DriverSpec = {
      ...base,
      mcpInjection: { configFlag: '--mcp-config', serverName: 'kordox-ctx' },
      invoke: { ...base.invoke, promptDelivery: { mode: 'pointer', flag: null } },
    };
    const draft = specToDraft(spec);
    expect(draft.mcpInjection).toEqual({ configFlag: '--mcp-config', serverName: 'kordox-ctx' });
    expect(draft.promptMode).toBe('pointer');
    expect(draftToSpec(draft)).toEqual(spec);
    // 只改显示名称：MCP 注入模板逐字段保留
    expect(draftToSpec({ ...draft, displayName: 'Qwen Code 2' })).toEqual({ ...spec, displayName: 'Qwen Code 2' });
  });

  it('validateDraftStep：必填、保留 / 已占用标识、--version 前缀、强度变量后缀、数值范围', () => {
    const empty = validateDraftStep(emptyDraft(), 1, { taken: [] });
    expect(Object.keys(empty).sort()).toEqual(['command', 'displayName', 'id']);
    const base = { ...emptyDraft(), displayName: 'X', id: 'codex', command: 'x' };
    expect(validateDraftStep(base, 1, { taken: [] }).id).toContain('内置');
    // 保留传输 ID（M0·F07 R1 m10）：ssh / lan 同样识别为保留标识并提示占用
    for (const id of ['ssh', 'lan']) expect(validateDraftStep({ ...base, id }, 1, { taken: [] }).id).toContain('占用');
    expect(validateDraftStep({ ...base, id: 'mine' }, 1, { taken: ['mine'] }).id).toContain('同名');
    expect(validateDraftStep({ ...base, id: 'mine' }, 1, { taken: ['mine'], editingId: 'mine' }).id).toBeUndefined();
    expect(validateDraftStep({ ...base, id: 'Bad ID' }, 1, { taken: [] }).id).toBeTruthy();
    expect(validateDraftStep({ ...base, id: 'ok', versionArgs: '-v' }, 1, { taken: [] }).versionArgs).toContain('--version');
    expect(validateDraftStep({ ...base, id: 'ok', command: 'aider && rm' }, 1, { taken: [] }).command).toBeTruthy();
    expect(validateDraftStep({ ...base, id: 'ok' }, 1, { taken: [] })).toEqual({});

    const two = { ...base, id: 'ok' };
    expect(validateDraftStep(two, 2, { taken: [] })).toEqual({});
    expect(validateDraftStep({ ...two, effortMode: 'env', effortEnv: 'LEVEL' }, 2, { taken: [] }).effortEnv).toContain('_EFFORT');
    expect(validateDraftStep({ ...two, promptFlag: 'message' }, 2, { taken: [] }).promptFlag).toBeTruthy();
    expect(validateDraftStep({ ...two, envNames: 'OK_NAME, 9BAD' }, 2, { taken: [] }).envNames).toContain('9BAD');
    expect(validateDraftStep({ ...two, timeoutSec: '0' }, 2, { taken: [] }).timeoutSec).toBeTruthy();
    expect(validateDraftStep({ ...two, maxConcurrent: '9' }, 2, { taken: [] }).maxConcurrent).toBeTruthy();
  });

  it('describeDriverError：自然中文，不含错误码', () => {
    for (const code of ['EXECUTABLE_NOT_FOUND', 'PLACEMENT_RULE_DENIED', 'PROCESS_EXIT_NONZERO', 'INVALID_ARGUMENT', 'X']) {
      const text = describeDriverError({ code, message: 'Driver ID conflicts with an existing executable or alias' }) ?? '';
      expect(text).not.toBe('');
      expect(text).not.toMatch(/[A-Z]{2,}_[A-Z]/);
    }
    expect(describeDriverError(null)).toBeNull();
  });
});

describe('自定义 CLI · 3 步向导', () => {
  function renderWizard(onClose = vi.fn()) {
    render(<CustomDriverWizard takenIds={['agy', 'codex', 'claude', 'hydrogen']} onClose={onClose} />);
    return { dialog: screen.getByRole('dialog', { name: /添加自定义 CLI/ }), onClose };
  }

  function fill(label: string | RegExp, value: string): void {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }

  it('第 1 步：必填校验不调用后端；名称自动生成唯一标识', () => {
    const { dialog } = renderWizard();
    expect(dialog.getAttribute('data-step')).toBe('1');
    expect(within(dialog).getByRole('list', { name: '向导步骤' }).textContent).toContain('工具与命令');

    fireEvent.click(within(dialog).getByRole('button', { name: /下一步/ }));
    expect(dialog.getAttribute('data-step')).toBe('1');
    expect(within(dialog).getAllByRole('alert').length).toBeGreaterThanOrEqual(3);
    expect(hub.ipc.driverUpsert).not.toHaveBeenCalled();

    fill(/^显示名称/, 'My Aider');
    expect((screen.getByLabelText(/^唯一标识/) as HTMLInputElement).value).toBe('my-aider');
    expect((screen.getByLabelText(/^版本检测参数/) as HTMLInputElement).value).toBe('--version');
  });

  it('完整流程：保存并零消耗体检 → 展示结果；实测连通需二次确认', async () => {
    const { dialog } = renderWizard();
    fill(/^显示名称/, 'My Aider');
    fill(/^可执行命令/, 'aider');
    fill(/^模型列表参数/, '--list-models');
    fireEvent.click(within(dialog).getByRole('button', { name: /下一步/ }));
    expect(dialog.getAttribute('data-step')).toBe('2');

    fireEvent.click(within(dialog).getByRole('radio', { name: '命令行参数' }));
    fill(/^提示词参数名/, '--message');
    fill(/^需透传的凭据变量名/, 'OPENAI_API_KEY');
    fireEvent.click(within(dialog).getByRole('button', { name: /保存并体检/ }));

    await waitFor(() => expect(hub.ipc.driverUpsert).toHaveBeenCalledTimes(1));
    const req = hub.ipc.driverUpsert.mock.calls[0][0] as DriverUpsertReq;
    expect(req.enabled).toBe(true);
    expect(req.spec).toMatchObject({
      version: 1,
      id: 'my-aider',
      displayName: 'My Aider',
      source: 'user',
      command: 'aider',
      probe: { versionArgs: ['--version'], listModelsArgs: ['--list-models'], authCheckArgs: null },
      invoke: { promptDelivery: { mode: 'arg', flag: '--message' }, effortDelivery: { mode: 'none' }, outputParser: 'plain-text' },
      credentialPassthrough: { allowEnvNames: ['OPENAI_API_KEY'] },
    });

    await waitFor(() => expect(hub.ipc.driverProbe).toHaveBeenCalledWith({ id: 'my-aider', live: false }));
    expect(dialog.getAttribute('data-step')).toBe('3');
    await within(dialog).findByText('aider 0.80.0');
    expect(within(dialog).getByText('C:\\tools\\aider.exe')).toBeTruthy();
    const models = within(dialog).getByRole('list', { name: '自报模型' });
    expect(within(models).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['aider-pro', 'aider-flash']);
    expect(within(dialog).getByText('体检通过，可以在编排中使用')).toBeTruthy();

    // 实测连通：先展开确认区，不调用 live
    fireEvent.click(within(dialog).getByRole('button', { name: /实测连通（消耗少量额度）/ }));
    const confirm = within(dialog).getByRole('alertdialog', { name: '确认实测连通' });
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(1);
    fireEvent.click(within(confirm).getByRole('button', { name: '确认实测连通' }));
    await waitFor(() =>
      expect(hub.ipc.driverProbe).toHaveBeenLastCalledWith({ id: 'my-aider', live: true, model: 'aider-pro' }),
    );
    await within(dialog).findByText('成功：模型已正常回复');
  });

  it('保存失败：显示自然中文原因，可返回修改；Esc 关闭向导', async () => {
    hub.ipc.driverUpsert.mockImplementationOnce(() =>
      Promise.reject({ code: 'INVALID_ARGUMENT', message: 'Driver ID conflicts with an existing executable or alias', retryable: false }),
    );
    const { dialog, onClose } = renderWizard();
    fill(/^显示名称/, 'Aider');
    fill(/^可执行命令/, 'aider');
    fireEvent.click(within(dialog).getByRole('button', { name: /下一步/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: /保存并体检/ }));
    const error = await within(dialog).findByTestId('driver-save-error');
    expect(error.textContent).toContain('重名');
    expect(error.textContent).not.toContain('INVALID_ARGUMENT');
    expect(hub.ipc.driverProbe).not.toHaveBeenCalled();

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('M11：编辑含 mcpInjection 的既有工具，只改显示名称并保存 → driver_upsert 逐字段回传 mcpInjection 与 pointer 方式', async () => {
    const original: DriverSpec = {
      ...draftToSpec({ ...emptyDraft(), displayName: 'Qwen Code', id: 'qwen-code', command: 'qwen', baseArgs: '--yolo' }),
      mcpInjection: { configFlag: '--mcp-config', serverName: 'kordox-ctx' },
    };
    original.invoke = { ...original.invoke, promptDelivery: { mode: 'pointer', flag: null } };
    const driver: CustomDriver = { spec: original, enabled: false, createdAt: T, updatedAt: T };
    render(<CustomDriverWizard driver={driver} takenIds={['agy', 'codex', 'claude', 'qwen-code']} onClose={vi.fn()} />);
    const dialog = screen.getByRole('dialog');

    fireEvent.change(screen.getByLabelText(/^显示名称/), { target: { value: 'Qwen Code（工作机）' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /下一步/ }));
    expect(dialog.getAttribute('data-step')).toBe('2');
    // 第 2 步回显既有的「文件指引」方式（pointer 已列入可选项）
    expect(within(dialog).getByRole('radio', { name: '文件指引' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(dialog).getByRole('button', { name: /保存并体检/ }));

    await waitFor(() => expect(hub.ipc.driverUpsert).toHaveBeenCalledTimes(1));
    const req = hub.ipc.driverUpsert.mock.calls[0][0] as DriverUpsertReq;
    expect(req.enabled).toBe(false);
    expect(req.spec).toEqual({ ...original, displayName: 'Qwen Code（工作机）' });
    expect(req.spec.mcpInjection).toEqual({ configFlag: '--mcp-config', serverName: 'kordox-ctx' });
    expect(req.spec.invoke.promptDelivery).toEqual({ mode: 'pointer', flag: null });
  });
});

describe('自定义 CLI 向导 · 放置确认冻结重发', () => {
  const DRIVER_ID = 'my-aider';
  const DIGEST_A = 'a'.repeat(64);
  const DIGEST_B = 'b'.repeat(64);
  const DIGEST_C = 'c'.repeat(64);
  const PROBE_GATE = /体检.*My Aider/;
  const PROBE_OK = '体检通过，可以在编排中使用';

  /** 未附票 → CONFIRMATION_REQUIRED，detail 携服务端签发的新挑战（扁平形状）。 */
  function challenge(digest: string) {
    return {
      code: 'CONFIRMATION_REQUIRED',
      message: 'Confirmation required',
      retryable: false,
      detail: { reason: 'placement_confirm', tier: 't2', summary: 'Placement rule requires confirmation', digest },
    };
  }

  /** 附票但摘要不符（confirm::require 形态）：detail = null，不附新挑战。 */
  const MISMATCH_PLAIN = {
    code: 'CONFIRM_DIGEST_MISMATCH',
    message: 'Confirmation digest mismatch',
    retryable: false,
    detail: null,
  };

  /** placement::verify 形态：detail = { reason: 'placement_confirm', diagnostic }，同样不附新挑战。 */
  function placementMismatch(diagnostic: 'expired' | 'scope_or_targets_changed') {
    return {
      code: 'CONFIRM_DIGEST_MISMATCH',
      message: diagnostic === 'expired' ? 'Placement confirmation expired' : 'Placement scope or targets changed',
      retryable: false,
      detail: { reason: 'placement_confirm', diagnostic },
    };
  }

  function ticket(digest: string): ConfirmGate {
    return { reason: 'placement_confirm', digest };
  }

  const succeed = (req: DriverProbeReq): Promise<DriverProbeResult> => Promise.resolve(probeResult(req));

  function withoutConfirm(body: object): Record<string, unknown> {
    const rest: Record<string, unknown> = { ...body };
    delete rest.confirm;
    return rest;
  }

  function hasConfirm(body: object): boolean {
    return Object.prototype.hasOwnProperty.call(body, 'confirm');
  }

  function probeBodies(): DriverProbeReq[] {
    return hub.ipc.driverProbe.mock.calls.map((call) => call[0] as DriverProbeReq);
  }

  /** 给异步链留出时间：用来证明「没有自动发出的请求」。 */
  const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 30));

  function fillField(label: string | RegExp, value: string): void {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }

  /** 填写第 1 步 → 第 2 步「保存并体检」，等体检收到放置挑战后的确认区出现（确认面板按需加载）。 */
  async function saveAndOpenGate(): Promise<{ dialog: HTMLElement; gate: HTMLElement }> {
    render(<CustomDriverWizard takenIds={['agy', 'codex', 'claude', 'hydrogen']} onClose={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: /添加自定义 CLI/ });
    fillField(/^显示名称/, 'My Aider');
    fillField(/^可执行命令/, 'aider');
    fireEvent.click(within(dialog).getByRole('button', { name: /下一步/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: /保存并体检/ }));
    await waitFor(() => expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(1));
    const gate = await within(dialog).findByRole('alertdialog', { name: PROBE_GATE });
    return { dialog, gate };
  }

  function gateIn(dialog: HTMLElement): HTMLElement {
    return within(dialog).getByRole('alertdialog', { name: PROBE_GATE });
  }

  function reprobeButton(dialog: HTMLElement): HTMLButtonElement {
    return within(dialog).getByRole('button', { name: /重新体检/ }) as HTMLButtonElement;
  }

  beforeEach(() => {
    // 每条用例自行编排 driver_probe 的响应序列（与原 CustomDriverWizard.test.tsx 的 resetAllMocks 语义一致）
    hub.ipc.driverProbe.mockReset();
    resetWorkspaceStore();
  });

  afterEach(() => {
    cleanup();
    resetCustomDriversStore();
  });

  it('体检收到放置挑战：不进入 probeErrors、不显示「体检请求没有完成」，由统一确认区展示；确认后冻结请求 + confirm 重发，重复点击只发一次', async () => {
    hub.ipc.driverProbe.mockRejectedValueOnce(challenge(DIGEST_A)).mockImplementationOnce(succeed);
    const { dialog, gate } = await saveAndOpenGate();

    expect(dialog.getAttribute('data-step')).toBe('3');
    expect(within(dialog).getByText('需要你确认后才能继续')).toBeTruthy();
    expect(within(dialog).queryByText('体检请求没有完成')).toBeNull();
    expect(useCustomDriversStore.getState().probeErrors).toEqual({});
    expect(useCustomDriversStore.getState().placements[DRIVER_ID]?.phase.kind).toBe('challenge');
    expect(gate.getAttribute('data-reason')).toBe('placement_confirm');
    expect(within(gate).getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST_A);
    expect(gate.textContent).not.toMatch(/CONFIRMATION_REQUIRED|placement_confirm/);
    // 确认区打开期间不能另起体检
    expect(reprobeButton(dialog).disabled).toBe(true);

    const confirm = within(gate).getByRole('button', { name: '确认并继续' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await within(dialog).findByText(PROBE_OK);
    await settle();
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(2);

    const [first, resend] = probeBodies();
    expect(first).toEqual({ id: DRIVER_ID, live: false });
    expect(hasConfirm(first)).toBe(false);
    expect(withoutConfirm(resend)).toEqual(first);
    expect(resend.confirm).toEqual(ticket(DIGEST_A));
    expect(useCustomDriversStore.getState().probeErrors).toEqual({});
    expect(useCustomDriversStore.getState().placements).toEqual({});
    expect(within(dialog).queryByRole('alertdialog', { name: PROBE_GATE })).toBeNull();
  });

  it('携票重发返回 CONFIRMATION_REQUIRED（新 digest）：旧票作废、以新挑战重开确认区（不自动重发）；再次确认后以同一冻结请求 + 新票据重发', async () => {
    hub.ipc.driverProbe
      .mockRejectedValueOnce(challenge(DIGEST_A))
      .mockRejectedValueOnce(challenge(DIGEST_B))
      .mockImplementationOnce(succeed);
    const { dialog, gate } = await saveAndOpenGate();
    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));

    await waitFor(() => expect(within(dialog).getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST_B));
    expect(gateIn(dialog).getAttribute('data-invalidated')).toBeNull();
    await settle();
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(2);
    expect(useCustomDriversStore.getState().probeErrors).toEqual({});

    fireEvent.click(within(gateIn(dialog)).getByRole('button', { name: '确认并继续' }));
    await within(dialog).findByText(PROBE_OK);
    const bodies = probeBodies();
    expect(bodies).toHaveLength(3);
    expect(bodies.map((body) => body.confirm)).toEqual([undefined, ticket(DIGEST_A), ticket(DIGEST_B)]);
    for (const body of bodies) expect(withoutConfirm(body)).toEqual(bodies[0]);
  });

  it('携票重发返回 CONFIRM_DIGEST_MISMATCH（detail = null）：不自动重发，确认区显示「确认内容已变化」与已失效摘要；点击重新提交 → 无票发送一次 → 新挑战 → 再确认成功', async () => {
    hub.ipc.driverProbe
      .mockRejectedValueOnce(challenge(DIGEST_A))
      .mockRejectedValueOnce(MISMATCH_PLAIN)
      .mockRejectedValueOnce(challenge(DIGEST_C))
      .mockImplementationOnce(succeed);
    const { dialog, gate } = await saveAndOpenGate();
    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));

    await waitFor(() => expect(within(dialog).getByTestId('confirm-gate-invalidated')).toBeTruthy());
    const invalid = gateIn(dialog);
    expect(within(dialog).getByText('之前的确认已失效，是否重新提交由你决定')).toBeTruthy();
    expect(within(invalid).getByTestId('confirm-gate-invalidated').textContent).toContain(PLACEMENT_INVALIDATED_TITLE.changed);
    expect(within(invalid).getByTestId('confirm-gate-void').textContent).toContain('已失效');
    expect(within(invalid).getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST_A);
    expect(within(invalid).getByTestId('placement-reissue-note').textContent).toBe(PLACEMENT_REISSUE_NOTE);
    expect(invalid.textContent).not.toMatch(/CONFIRM_DIGEST_MISMATCH|diagnostic/);
    // 确认类错误不进入普通错误列表，也不出现「体检请求没有完成」
    expect(useCustomDriversStore.getState().probeErrors).toEqual({});
    expect(within(dialog).queryByText('体检请求没有完成')).toBeNull();
    // 绝不自动发送无票请求
    await settle();
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(2);

    fireEvent.click(within(invalid).getByRole('button', { name: PLACEMENT_REISSUE_LABEL }));
    await waitFor(() => expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(3));
    expect(probeBodies()[2]).toEqual({ id: DRIVER_ID, live: false });
    expect(hasConfirm(probeBodies()[2])).toBe(false);

    await waitFor(() => expect(within(dialog).getByTestId('confirm-gate-digest').getAttribute('title')).toBe(DIGEST_C));
    const fresh = gateIn(dialog);
    expect(fresh.getAttribute('data-invalidated')).toBeNull();
    await settle();
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(3);

    fireEvent.click(within(fresh).getByRole('button', { name: '确认并继续' }));
    await within(dialog).findByText(PROBE_OK);
    const bodies = probeBodies();
    expect(bodies).toHaveLength(4);
    expect(withoutConfirm(bodies[3])).toEqual(bodies[0]);
    expect(bodies[3].confirm).toEqual(ticket(DIGEST_C));
    expect(bodies.slice(2).some((body) => body.confirm?.digest === DIGEST_A)).toBe(false);
    expect(useCustomDriversStore.getState().probeErrors).toEqual({});
  });

  it('CONFIRM_DIGEST_MISMATCH（placement_confirm · expired）：显示「确认已过期」；重新提交后策略已收敛直接成功 → 明示「当前策略已无需确认，已按最新策略执行」', async () => {
    hub.ipc.driverProbe
      .mockRejectedValueOnce(challenge(DIGEST_A))
      .mockRejectedValueOnce(placementMismatch('expired'))
      .mockImplementationOnce(succeed);
    const { dialog, gate } = await saveAndOpenGate();
    fireEvent.click(within(gate).getByRole('button', { name: '确认并继续' }));

    await waitFor(() =>
      expect(within(dialog).getByTestId('confirm-gate-invalidated').textContent).toContain(PLACEMENT_INVALIDATED_TITLE.expired),
    );
    expect(gateIn(dialog).textContent).not.toMatch(/CONFIRM_DIGEST_MISMATCH|diagnostic|expired/);
    await settle();
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(2);

    fireEvent.click(within(gateIn(dialog)).getByRole('button', { name: PLACEMENT_REISSUE_LABEL }));
    const done = await within(dialog).findByTestId('placement-converged');
    expect(done.textContent).toContain(PLACEMENT_CONVERGED_TEXT);
    await within(dialog).findByText(PROBE_OK);
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(3);
    expect(probeBodies()[2]).toEqual({ id: DRIVER_ID, live: false });
    expect(hasConfirm(probeBodies()[2])).toBe(false);
    expect(useCustomDriversStore.getState().probeErrors).toEqual({});
  });

  it('用户放弃确认：零请求，确认区收起、恢复「等待体检」，可重新体检', async () => {
    hub.ipc.driverProbe.mockRejectedValueOnce(challenge(DIGEST_A));
    const { dialog, gate } = await saveAndOpenGate();
    fireEvent.click(within(gate).getByRole('button', { name: '放弃' }));

    await waitFor(() => expect(within(dialog).queryByRole('alertdialog', { name: PROBE_GATE })).toBeNull());
    await settle();
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByText('等待体检')).toBeTruthy();
    expect(useCustomDriversStore.getState().probeErrors).toEqual({});
    expect(useCustomDriversStore.getState().placements).toEqual({});
    expect(reprobeButton(dialog).disabled).toBe(false);
  });

  it('确认区打开期间该工具被重新保存（配置修订）：确认立即失效、按钮禁用并说明原因，零请求', async () => {
    hub.ipc.driverProbe.mockRejectedValueOnce(challenge(DIGEST_A));
    const { dialog } = await saveAndOpenGate();

    await act(async () => {
      await useCustomDriversStore
        .getState()
        .upsert(draftToSpec({ ...emptyDraft(), displayName: 'My Aider', id: DRIVER_ID, command: 'aider' }), true);
    });
    await waitFor(() => expect(within(dialog).getByTestId('placement-stale').textContent).toBe(PLACEMENT_STALE_NOTE));
    const confirm = within(gateIn(dialog)).getByRole('button', { name: '确认并继续' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    await act(async () => {
      await useCustomDriversStore.getState().placements[DRIVER_ID]?.confirm();
    });
    await settle();
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(1);
    expect(useCustomDriversStore.getState().probeErrors).toEqual({});
    // 失效后可以重新体检
    expect(reprobeButton(dialog).disabled).toBe(false);
  });
});

/* ───────────────────────── R2 · M03：向导关闭 / 卸载即撤销体检的放置确认槽位 ───────────────────────── */

describe('自定义 CLI 向导 · 关闭 / 卸载撤销体检槽位（M03 · revokeProbePlacement）', () => {
  const DRIVER_ID = 'my-aider';
  const DIGEST_A = 'a'.repeat(64);
  const PROBE_GATE = /体检.*My Aider/;

  function challenge(digest: string) {
    return {
      code: 'CONFIRMATION_REQUIRED',
      message: 'Confirmation required',
      retryable: false,
      detail: { reason: 'placement_confirm', tier: 't2', summary: 'Placement rule requires confirmation', digest },
    };
  }

  function heldReply<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 30));

  /** 填写并「保存并体检」，体检首发挂起（由用例决定何时返回）；返回卸载函数。 */
  async function saveWithHeldProbe(held: Promise<DriverProbeResult>): Promise<{ dialog: HTMLElement; unmount: () => void }> {
    hub.ipc.driverProbe.mockImplementationOnce(() => held);
    const view = render(<CustomDriverWizard takenIds={['agy', 'codex', 'claude', 'hydrogen']} onClose={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: /添加自定义 CLI/ });
    fireEvent.change(screen.getByLabelText(/^显示名称/), { target: { value: 'My Aider' } });
    fireEvent.change(screen.getByLabelText(/^可执行命令/), { target: { value: 'aider' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /下一步/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: /保存并体检/ }));
    await waitFor(() => expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(1));
    expect(useCustomDriversStore.getState().probing[DRIVER_ID]).toBe('passive');
    return { dialog, unmount: view.unmount };
  }

  beforeEach(async () => {
    hub.ipc.driverProbe.mockReset();
    resetWorkspaceStore();
    // 预热放置确认状态机（懒加载模块）：迟到挑战的处理不受模块加载时序影响
    await import('../../../state/placementConfirmFlow');
  });

  afterEach(() => {
    cleanup();
    resetCustomDriversStore();
  });

  it('体检在途时关闭向导（卸载），迟到的放置挑战：不发布确认、不写错误，在途标记已清除', async () => {
    const held = heldReply<DriverProbeResult>();
    const { unmount } = await saveWithHeldProbe(held.promise);

    unmount();
    expect(useCustomDriversStore.getState().probing).toEqual({});
    held.reject(challenge(DIGEST_A));
    await settle();

    const state = useCustomDriversStore.getState();
    expect(state.placements[DRIVER_ID]).toBeUndefined();
    expect(state.probes[DRIVER_ID]).toBeUndefined();
    expect(state.probeErrors).toEqual({});
    expect(state.probing).toEqual({});
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(1);
  });

  it('体检在途时关闭向导（卸载），迟到的成功结果：不写入体检结果，在途标记保持清除', async () => {
    const held = heldReply<DriverProbeResult>();
    const { unmount } = await saveWithHeldProbe(held.promise);

    unmount();
    held.resolve(probeResult({ id: DRIVER_ID, live: false }));
    await settle();

    const state = useCustomDriversStore.getState();
    expect(state.probes[DRIVER_ID]).toBeUndefined();
    expect(state.placements[DRIVER_ID]).toBeUndefined();
    expect(state.probing).toEqual({});
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(1);
  });

  it('确认区已打开时关闭向导（卸载）：挂起的确认被放弃并清空，旧句柄确认零请求', async () => {
    const held = heldReply<DriverProbeResult>();
    const { dialog, unmount } = await saveWithHeldProbe(held.promise);
    held.reject(challenge(DIGEST_A));
    await within(dialog).findByRole('alertdialog', { name: PROBE_GATE });
    const pending = useCustomDriversStore.getState().placements[DRIVER_ID];
    expect(pending?.phase.kind).toBe('challenge');

    unmount();
    expect(useCustomDriversStore.getState().placements[DRIVER_ID]).toBeUndefined();
    await act(async () => {
      await pending?.confirm();
    });
    await settle();
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(1);
    expect(useCustomDriversStore.getState().placements[DRIVER_ID]).toBeUndefined();
    expect(useCustomDriversStore.getState().probing).toEqual({});
  });

  it('R3 · 新建工具「保存并体检」的保存返回前点击关闭（向导卸载）→ 迟到的保存结果：零体检请求、不占用体检槽位、不写任何结果', async () => {
    const held = heldReply<CustomDriver>();
    hub.ipc.driverUpsert.mockImplementationOnce(() => held.promise);
    /** 宿主：关闭即卸载向导（与「设备与模型」/ 初始化向导的用法一致）。 */
    function Host() {
      const [open, setOpen] = useState(true);
      return open ? <CustomDriverWizard takenIds={['agy', 'codex', 'claude', 'hydrogen']} onClose={() => setOpen(false)} /> : null;
    }
    render(<Host />);
    const dialog = screen.getByRole('dialog', { name: /添加自定义 CLI/ });
    fireEvent.change(screen.getByLabelText(/^显示名称/), { target: { value: 'My Aider' } });
    fireEvent.change(screen.getByLabelText(/^可执行命令/), { target: { value: 'aider' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /下一步/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: /保存并体检/ }));
    await waitFor(() => expect(hub.ipc.driverUpsert).toHaveBeenCalledTimes(1));
    expect(dialog.getAttribute('data-step')).toBe('3');

    // 保存在途（savedId 仍为 null）：点击关闭 → 向导卸载
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭自定义 CLI 向导（Esc）' }));
    expect(screen.queryByRole('dialog', { name: /添加自定义 CLI/ })).toBeNull();

    const req = hub.ipc.driverUpsert.mock.calls[0][0] as DriverUpsertReq;
    await act(async () => {
      held.resolve({ spec: req.spec, enabled: true, createdAt: T, updatedAt: T });
      await settle();
    });

    const state = useCustomDriversStore.getState();
    expect(hub.ipc.driverProbe).not.toHaveBeenCalled();
    expect(state.placements[DRIVER_ID]).toBeUndefined();
    expect(state.probing).toEqual({});
    expect(state.probes[DRIVER_ID]).toBeUndefined();
    expect(state.probeErrors).toEqual({});
    // 保存本身已由后端完成：工具出现在列表中，之后仍可正常体检（槽位未被占用）
    expect(state.drivers.map((item) => item.spec.id)).toEqual([DRIVER_ID]);
    hub.ipc.driverProbe.mockImplementationOnce((probeReq: DriverProbeReq) => Promise.resolve(probeResult(probeReq)));
    await act(async () => {
      await useCustomDriversStore.getState().probe(DRIVER_ID, { live: false });
    });
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(1);
    expect(useCustomDriversStore.getState().probes[DRIVER_ID]?.version).toBe('aider 0.80.0');
  });

  it('R4 · M03：编辑已有工具「保存并体检」保存挂起 → 关闭向导 A → B 对同一 ID 发起体检 → A 的保存迟到返回：不撤销 B 的槽位，B 的在途标记保持、结果正常发布', async () => {
    const DEMO = 'demo';
    const driver: CustomDriver = {
      spec: draftToSpec({ ...emptyDraft(), displayName: 'Demo', id: DEMO, command: 'demo' }),
      enabled: true,
      createdAt: T,
      updatedAt: T,
    };
    const heldSave = heldReply<CustomDriver>();
    hub.ipc.driverUpsert.mockImplementationOnce(() => heldSave.promise);
    /** 宿主：关闭即卸载向导。 */
    function Host() {
      const [open, setOpen] = useState(true);
      return open ? (
        <CustomDriverWizard driver={driver} takenIds={['agy', 'codex', 'claude', DEMO]} onClose={() => setOpen(false)} />
      ) : null;
    }
    render(<Host />);
    const dialog = screen.getByRole('dialog', { name: /编辑自定义 CLI/ });
    fireEvent.click(within(dialog).getByRole('button', { name: /下一步/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: /保存并体检/ }));
    await waitFor(() => expect(hub.ipc.driverUpsert).toHaveBeenCalledTimes(1));
    expect(dialog.getAttribute('data-step')).toBe('3');

    // 保存在途：关闭向导 A（卸载）
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭自定义 CLI 向导（Esc）' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    // 列表面板 B 对同一 ID 发起体检（首发挂起）
    const heldProbe = heldReply<DriverProbeResult>();
    hub.ipc.driverProbe.mockImplementationOnce(() => heldProbe.promise);
    let probeB: Promise<DriverProbeResult | null> = Promise.resolve(null);
    act(() => {
      probeB = useCustomDriversStore.getState().probe(DEMO, { live: false });
    });
    expect(useCustomDriversStore.getState().probing[DEMO]).toBe('passive');

    // A 的保存迟到返回：本次流程从未发起体检，不得撤销 B 的槽位 / 在途标记，也不发起体检
    await act(async () => {
      heldSave.resolve(driver);
      await settle();
    });
    expect(useCustomDriversStore.getState().probing[DEMO]).toBe('passive');
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(1);

    // B 的结果正常发布
    await act(async () => {
      heldProbe.resolve(probeResult({ id: DEMO, live: false }));
      await probeB;
    });
    expect((await probeB)?.id).toBe(DEMO);
    const state = useCustomDriversStore.getState();
    expect(state.probes[DEMO]?.version).toBe('aider 0.80.0');
    expect(state.probing).toEqual({});
    expect(state.placements).toEqual({});
    expect(state.probeErrors).toEqual({});
  });

  it('R4 · M03：向导 A 离开第 3 步（撤销并交还本向导的体检所有权）→ B 对同一 ID 发起新体检 → 卸载 A：不跨代撤销 B，B 的在途标记保持、结果正常发布', async () => {
    hub.ipc.driverProbe.mockImplementationOnce((req: DriverProbeReq) => Promise.resolve(probeResult(req)));
    const view = render(<CustomDriverWizard takenIds={['agy', 'codex', 'claude', 'hydrogen']} onClose={vi.fn()} />);
    const dialog = screen.getByRole('dialog', { name: /添加自定义 CLI/ });
    fireEvent.change(screen.getByLabelText(/^显示名称/), { target: { value: 'My Aider' } });
    fireEvent.change(screen.getByLabelText(/^可执行命令/), { target: { value: 'aider' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /下一步/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: /保存并体检/ }));
    await within(dialog).findByText('aider 0.80.0');
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(1);

    // 离开第 3 步：本向导的体检槽位随之撤销
    fireEvent.click(within(dialog).getByRole('button', { name: /上一步/ }));
    expect(dialog.getAttribute('data-step')).toBe('2');

    // B 对同一 ID 发起新体检（实测连通，首发挂起）
    const heldProbe = heldReply<DriverProbeResult>();
    hub.ipc.driverProbe.mockImplementationOnce(() => heldProbe.promise);
    let probeB: Promise<DriverProbeResult | null> = Promise.resolve(null);
    act(() => {
      probeB = useCustomDriversStore.getState().probe(DRIVER_ID, { live: true, model: 'aider-pro' });
    });
    expect(useCustomDriversStore.getState().probing[DRIVER_ID]).toBe('live');

    // 卸载 A：已撤销过的体检不再按 ID 撤销（B 的新槽位不受影响）
    view.unmount();
    expect(useCustomDriversStore.getState().probing[DRIVER_ID]).toBe('live');

    await act(async () => {
      heldProbe.resolve(probeResult({ id: DRIVER_ID, live: true, model: 'aider-pro' }));
      await probeB;
    });
    expect((await probeB)?.liveOk).toBe(true);
    const state = useCustomDriversStore.getState();
    expect(state.probes[DRIVER_ID]?.liveOk).toBe(true);
    expect(state.probing).toEqual({});
    expect(hub.ipc.driverProbe).toHaveBeenCalledTimes(2);
    expect(hub.ipc.driverProbe).toHaveBeenLastCalledWith({ id: DRIVER_ID, live: true, model: 'aider-pro' });
  });
});
