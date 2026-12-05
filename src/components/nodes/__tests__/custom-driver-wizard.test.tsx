/**
 * V1.1 「添加自定义 CLI」3 步向导测试：
 * - 纯函数：参数串拆分 / 拼接（引号）、唯一标识自动生成（避开保留与已占用标识）、草稿 ⇄ DriverSpec 往返、逐步校验；
 * - 组件：第 1 步必填校验（不调用后端）；名称自动生成标识；第 2 步选择提示词传入方式；「保存并体检」调用
 *   driver_upsert（DriverSpec 形状与 bindings 一致）后自动 driver_probe({ live: false })，展示路径 / 版本 / 自报模型；
 *   实测连通必须在确认区再次确认后才调用 driver_probe({ live: true })；Esc 关闭向导。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（组件只经 state 层 → client.ts 访问后端；不引用开发态 mock 目录）。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomDriver, DriverProbeReq, DriverProbeResult, DriverUpsertReq } from '../../../ipc/types';
import {
  draftToSpec,
  emptyDraft,
  joinArgs,
  resetCustomDriversStore,
  slugifyDriverId,
  specToDraft,
  splitArgs,
  validateDraftStep,
} from '../../../state/customDrivers';
import { CustomDriverWizard, describeDriverError } from '../CustomDriverWizard';

const hub = vi.hoisted(() => ({
  ipc: {
    driverUpsert: vi.fn(),
    driverProbe: vi.fn(),
    driverList: vi.fn(),
  },
}));

vi.mock('../../../ipc/client', () => ({ ipc: hub.ipc }));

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

  it('validateDraftStep：必填、保留 / 已占用标识、--version 前缀、强度变量后缀、数值范围', () => {
    const empty = validateDraftStep(emptyDraft(), 1, { taken: [] });
    expect(Object.keys(empty).sort()).toEqual(['command', 'displayName', 'id']);
    const base = { ...emptyDraft(), displayName: 'X', id: 'codex', command: 'x' };
    expect(validateDraftStep(base, 1, { taken: [] }).id).toContain('内置');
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
    for (const code of ['EXECUTABLE_NOT_FOUND', 'LOCAL_ANTHROPIC_FORBIDDEN', 'PROCESS_EXIT_NONZERO', 'INVALID_ARGUMENT', 'X']) {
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
});
