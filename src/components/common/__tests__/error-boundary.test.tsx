/**
 * FE-02 ErrorBoundary 单测：捕获渲染异常 → 可恢复崩溃卡（重试渲染 / 复制错误详情）、resetKeys 自动恢复、
 * 区域隔离（兄弟区域不受影响）、整页兜底保留 #app-root 诊断属性。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ErrorBoundary } from '../ErrorBoundary';

const control = { shouldThrow: true };

function Flaky({ label = '恢复后的内容' }: { label?: string }) {
  if (control.shouldThrow) throw new Error('渲染失败：C:\\Users\\carol\\secret.txt');
  return <p>{label}</p>;
}

let writeText: Mock<(text: string) => Promise<void>>;

beforeEach(() => {
  control.shouldThrow = true;
  vi.spyOn(console, 'error').mockImplementation(() => undefined); // React 会把捕获的异常打到 console.error
  writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
});

afterEach(() => {
  cleanup();
});

describe('ErrorBoundary', () => {
  it('捕获子树渲染异常并渲染崩溃卡；兄弟区域不受影响；「重试渲染」后恢复', () => {
    render(
      <div>
        <ErrorBoundary name="主工作区">
          <Flaky />
        </ErrorBoundary>
        <p>顶栏仍可用</p>
      </div>,
    );
    const card = screen.getByRole('alert', { name: '「主工作区」渲染异常' });
    expect(card.getAttribute('data-crash-region')).toBe('主工作区');
    expect(card.textContent).toContain('渲染失败');
    expect(within(card).getByText('Error')).toBeTruthy();
    expect(screen.getByText('顶栏仍可用')).toBeTruthy();

    control.shouldThrow = false;
    fireEvent.click(within(card).getByRole('button', { name: /重试渲染/ }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('恢复后的内容')).toBeTruthy();
  });

  it('重试时子树以新 key 重新挂载；仍然抛错则继续显示崩溃卡（可多次重试）', () => {
    const onReset = vi.fn();
    render(
      <ErrorBoundary name="抽屉" onReset={onReset}>
        <Flaky />
      </ErrorBoundary>,
    );
    fireEvent.click(screen.getByRole('button', { name: /重试渲染/ }));
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert', { name: '「抽屉」渲染异常' })).toBeTruthy();
    control.shouldThrow = false;
    fireEvent.click(screen.getByRole('button', { name: /重试渲染/ }));
    expect(onReset).toHaveBeenCalledTimes(2);
    expect(screen.getByText('恢复后的内容')).toBeTruthy();
  });

  it('resetKeys 变化时自动恢复（例如切换视图）', () => {
    const { rerender } = render(
      <ErrorBoundary name="主工作区" resetKeys={['chat']}>
        <Flaky label="看板" />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toBeTruthy();
    control.shouldThrow = false;
    rerender(
      <ErrorBoundary name="主工作区" resetKeys={['board']}>
        <Flaky label="看板" />
      </ErrorBoundary>,
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('看板')).toBeTruthy();
  });

  it('复制错误详情：脱敏 JSON，含异常信息与组件栈', async () => {
    render(
      <ErrorBoundary name="侧栏">
        <Flaky />
      </ErrorBoundary>,
    );
    fireEvent.click(screen.getByRole('button', { name: /复制错误详情/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const payload = JSON.parse(String(writeText.mock.calls[0][0])) as Record<string, unknown>;
    expect(payload).toMatchObject({ kind: 'arrangement-studio/render-crash', name: 'Error', where: '侧栏' });
    expect(String(payload.message)).toContain('C:\\Users\\<user>\\secret.txt');
    expect(String(payload.message)).not.toContain('carol');
    expect(String(payload.componentStack)).toContain('Flaky');
    await waitFor(() => expect(screen.getByText('错误详情已复制（已脱敏）')).toBeTruthy());
  });

  it('整页兜底（variant=page）：保留 #app-root，data-app-state="crashed" 且 data-screen-ready="true"', () => {
    const { container } = render(
      <ErrorBoundary name="Arrangement Studio" variant="page">
        <Flaky />
      </ErrorBoundary>,
    );
    const root = container.querySelector('#app-root');
    expect(root).not.toBeNull();
    expect(root?.getAttribute('data-app-state')).toBe('crashed');
    expect(root?.getAttribute('data-screen-ready')).toBe('true');
    expect(screen.getByRole('alert', { name: '「Arrangement Studio」渲染异常' })).toBeTruthy();
  });

  it('自定义 fallback 可拿到错误并调用 reset', () => {
    render(
      <ErrorBoundary
        name="自定义"
        fallback={({ error, reset }) => (
          <button type="button" onClick={reset}>
            自定义兜底：{error.message.slice(0, 4)}
          </button>
        )}
      >
        <Flaky />
      </ErrorBoundary>,
    );
    control.shouldThrow = false;
    fireEvent.click(screen.getByRole('button', { name: /自定义兜底/ }));
    expect(screen.getByText('恢复后的内容')).toBeTruthy();
  });
});
