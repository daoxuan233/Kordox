/**
 * FE-02 ErrorCard 单测：统一消费 AppError（实例 / 后端负载 / 任意异常）、错误码徽章与友好文案、
 * LOCAL_ANTHROPIC_FORBIDDEN / BRIDGE_* / FAILED_PRECONDITION 指引、重试门控（C-14）、脱敏诊断复制。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { AppError } from '../../../ipc/errors';
import type { AppErrorPayload } from '../../../ipc/types';
import { REDACTED, buildErrorDiagnostics, sanitizeString, sanitizeValue } from '../diagnostics';
import { describeError } from '../errorCatalog';
import { ErrorCard } from '../ErrorCard';

let writeText: Mock<(text: string) => Promise<void>>;

beforeEach(() => {
  writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
});

afterEach(() => {
  cleanup();
});

describe('ErrorCard · 文案与徽章', () => {
  it('LOCAL_ANTHROPIC_FORBIDDEN：U-01 锁语气、错误码徽章、mac-1 指引，且永不提供重试', () => {
    const onRetry = vi.fn();
    const error = new AppError('LOCAL_ANTHROPIC_FORBIDDEN', 'U-01：Claude（anthropic）模型禁止在本机运行', {
      detail: { alias: 'opus', node: 'local-win', lock: 'L5' },
    });
    render(<ErrorCard error={error} onRetry={onRetry} />);
    const card = screen.getByRole('alert', { name: '本机已禁止运行 Claude' });
    expect(card.className).toContain('tone-lock');
    expect(card.getAttribute('data-error-code')).toBe('LOCAL_ANTHROPIC_FORBIDDEN');
    expect(within(card).getByText('LOCAL_ANTHROPIC_FORBIDDEN').tagName).toBe('CODE');
    expect(within(card).getByText('后端')).toBeTruthy();
    expect(card.textContent).toContain('远端 Claude 节点');
    expect(card.textContent).toContain('U-01：Claude（anthropic）模型禁止在本机运行');
    expect(within(card).queryByRole('button', { name: /重试/ })).toBeNull();
  });

  it('接受后端序列化负载（AppErrorPayload）；retryable 时提供重试与「打开算力池」', () => {
    const onRetry = vi.fn();
    const onOpenNodes = vi.fn();
    const payload: AppErrorPayload = {
      code: 'BRIDGE_UNAVAILABLE',
      message: 'mac-bridge 传输未启用',
      retryable: true,
    };
    render(<ErrorCard error={payload} onRetry={onRetry} onOpenNodes={onOpenNodes} />);
    const card = screen.getByRole('alert', { name: 'mac-bridge 传输不可用' });
    expect(card.className).toContain('tone-warn');
    fireEvent.click(within(card).getByRole('button', { name: /重试/ }));
    fireEvent.click(within(card).getByRole('button', { name: /打开算力池/ }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onOpenNodes).toHaveBeenCalledTimes(1);
  });

  it('BRIDGE_RESULT_UNKNOWN / BRIDGE_CONFIRM_REQUIRED：即使 retryable 且 retryMode=always 也不提供重试（C-14）', () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <ErrorCard
        error={new AppError('BRIDGE_RESULT_UNKNOWN', '写请求超时', { retryable: true })}
        onRetry={onRetry}
        retryMode="always"
      />,
    );
    let card = screen.getByRole('alert');
    expect(within(card).queryByRole('button', { name: /重试/ })).toBeNull();
    expect(card.textContent).toContain('禁止自动重放');

    rerender(
      <ErrorCard
        error={new AppError('BRIDGE_CONFIRM_REQUIRED', '退出码 3', { retryable: true })}
        onRetry={onRetry}
        retryMode="always"
      />,
    );
    card = screen.getByRole('alert');
    expect(within(card).queryByRole('button', { name: /重试/ })).toBeNull();
    expect(card.textContent).toContain('不会代替你确认');
    expect(card.textContent).not.toContain('--confirm');
  });

  it('不可重试的错误：缺省不显示重试；retryMode=always（只读操作）时显示', () => {
    const error = new AppError('CLIENT_IPC_UNAVAILABLE', '未检测到 Tauri 运行时');
    const { rerender } = render(<ErrorCard error={error} onRetry={() => undefined} />);
    expect(screen.queryByRole('button', { name: /重试/ })).toBeNull();
    rerender(<ErrorCard error={error} onRetry={() => undefined} retryMode="always" retryLabel="重新连接" />);
    expect(screen.getByRole('button', { name: /重新连接/ })).toBeTruthy();
    expect(screen.getByText('前端')).toBeTruthy();
  });

  it('FAILED_PRECONDITION：AGY_PROXY_PRECONDITION 与原文带该特征的其他错误码都给出代理变量指引', () => {
    const agy = describeError(new AppError('AGY_PROXY_PRECONDITION', 'agy 返回 FAILED_PRECONDITION (400)'));
    expect(agy.title).toContain('FAILED_PRECONDITION');
    expect(agy.hint).toContain('HTTPS_PROXY');
    expect(agy.action).toBe('openNodes');

    const generic = describeError(
      new AppError('PROCESS_EXIT_NONZERO', 'Error: FAILED_PRECONDITION (400): network request failed'),
    );
    expect(generic.title).toBe('CLI 非零退出');
    expect(generic.hint).toContain('HTTPS_PROXY');
    expect(generic.tone).toBe('warn');

    render(<ErrorCard error={new AppError('AGY_PROXY_PRECONDITION', 'agy FAILED_PRECONDITION')} />);
    expect(screen.getByRole('alert').textContent).toContain('HTTPS_PROXY');
  });

  it('全部 BRIDGE_* 都有专门文案；未知异常归一化为 CLIENT_UNKNOWN', () => {
    for (const code of [
      'BRIDGE_UNAVAILABLE',
      'BRIDGE_AUTH_FAILED',
      'BRIDGE_PROJECT_UNMAPPED',
      'BRIDGE_CONFIRM_REQUIRED',
      'BRIDGE_RESULT_UNKNOWN',
      'BRIDGE_TASK_FAILED',
      'REMOTE_NODE_OFFLINE',
    ] as const) {
      const copy = describeError(new AppError(code, code));
      expect(copy.title).not.toBe('远端链路错误');
      expect(copy.hint).toBeTruthy();
    }
    render(<ErrorCard error={new TypeError('boom')} live={false} />);
    const card = screen.getByRole('group');
    expect(card.getAttribute('data-error-code')).toBe('CLIENT_UNKNOWN');
    expect(card.textContent).toContain('boom');
  });
});

describe('ErrorCard · 脱敏诊断复制', () => {
  it('复制脱敏 JSON：凭据键、Bearer / sk- 形态、用户目录全部掩码，并播报结果', async () => {
    const error = new AppError('BRIDGE_AUTH_FAILED', '鉴权失败：Authorization: Bearer abcdefghijklmnop', {
      detail: {
        apiKey: 'sk-1234567890abcdefgh',
        nested: { password: 'p@ss', path: 'C:\\Users\\alice\\proj\\bridge.mjs' },
        env: 'OPENAI_API_KEY=sk-zzzzzzzzzzzzzzzzzzzz',
        home: '/Users/bob/sync-console',
      },
    });
    render(<ErrorCard error={error} where="测试 · 复制诊断" />);
    fireEvent.click(screen.getByRole('button', { name: /复制诊断/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const text = String(writeText.mock.calls[0][0]);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      kind: 'arrangement-studio/app-error',
      code: 'BRIDGE_AUTH_FAILED',
      origin: 'backend',
      retryable: false,
      where: '测试 · 复制诊断',
    });
    expect(text).not.toContain('abcdefghijklmnop');
    expect(text).not.toContain('sk-1234567890');
    expect(text).not.toContain('p@ss');
    expect(text).not.toContain('alice');
    expect(text).not.toContain('bob');
    expect(text).not.toContain('sk-zzzz');
    expect(text).toContain(REDACTED);
    expect(text).toContain('C:\\\\Users\\\\<user>');
    await waitFor(() => expect(screen.getByText('诊断已复制（已脱敏）')).toBeTruthy());
    expect(screen.getByRole('button', { name: /已复制/ })).toBeTruthy();
  });

  it('剪贴板不可用时如实提示失败', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error('denied')) },
    });
    const exec = vi.fn(() => false);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: exec });
    render(<ErrorCard error={new AppError('DB_ERROR', 'disk full')} />);
    fireEvent.click(screen.getByRole('button', { name: /复制诊断/ }));
    await waitFor(() => expect(screen.getByText('复制失败：剪贴板不可用')).toBeTruthy());
    expect(exec).toHaveBeenCalledWith('copy');
  });

  it('sanitizeValue：循环引用、深度上限、超长字符串截断', () => {
    const loop: Record<string, unknown> = { name: 'loop' };
    loop.self = loop;
    expect(sanitizeValue(loop)).toEqual({ name: 'loop', self: '[Circular]' });
    expect(sanitizeString('x'.repeat(2100))).toContain('已截断');
    const deep = { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } };
    expect(JSON.stringify(sanitizeValue(deep))).toContain('[…]');
    const diag = JSON.parse(buildErrorDiagnostics({ code: 'NOT_FOUND', message: 'x', retryable: false }));
    expect(diag.code).toBe('NOT_FOUND');
    expect(typeof diag.env.at).toBe('string');
  });
});
