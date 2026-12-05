/**
 * FE-02 Toast 单测：全局队列（四种语气）、无障碍（常驻 role="status" / aria-live，error 带 role="alert"）、
 * 自动消失、悬停暂停、手动关闭、常驻（durationMs = 0）、去重与条数上限、动作按钮。
 */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOAST_DEFAULT_DURATION, TOAST_MAX, toast, useToastStore } from '../../../state/toast';
import { ToastViewport } from '../Toast';

beforeEach(() => {
  useToastStore.getState().clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useToastStore.getState().clear();
});

function liveRegion(): HTMLElement {
  return within(screen.getByRole('region', { name: '通知' })).getByRole('status');
}

describe('Toast', () => {
  it('常驻 aria-live 区域；四种语气按序展示（最新在前），error 带 role="alert"', () => {
    render(<ToastViewport />);
    const live = liveRegion();
    expect(live.getAttribute('aria-live')).toBe('polite');
    expect(live.children).toHaveLength(0);

    act(() => {
      toast.info('提示一条');
      toast.success('保存成功');
      toast.warn('代理未配置', { code: 'AGY_PROXY_PRECONDITION', message: '请配置 HTTPS_PROXY' });
      toast.error('鉴权失败', { code: 'BRIDGE_AUTH_FAILED' });
    });
    const items = Array.from(live.querySelectorAll<HTMLElement>('.toast'));
    expect(items.map((item) => item.className)).toEqual([
      'toast toast-error',
      'toast toast-warn',
      'toast toast-success',
      'toast toast-info',
    ]);
    const alert = within(live).getByRole('alert');
    expect(alert.textContent).toContain('鉴权失败');
    expect(within(alert).getByText('BRIDGE_AUTH_FAILED').tagName).toBe('CODE');
    expect(within(live).getByText('请配置 HTTPS_PROXY')).toBeTruthy();
  });

  it('按语气的缺省时长自动消失；悬停时暂停、离开后重新计时', () => {
    vi.useFakeTimers();
    render(<ToastViewport />);
    act(() => {
      toast.info('自动消失');
      toast.warn('悬停暂停');
    });
    expect(screen.getByText('自动消失')).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(TOAST_DEFAULT_DURATION.info);
    });
    expect(screen.queryByText('自动消失')).toBeNull();

    const hovered = screen.getByText('悬停暂停').closest('.toast') as HTMLElement;
    fireEvent.mouseEnter(hovered);
    act(() => {
      vi.advanceTimersByTime(TOAST_DEFAULT_DURATION.warn * 2);
    });
    expect(screen.getByText('悬停暂停')).toBeTruthy();
    fireEvent.mouseLeave(hovered);
    act(() => {
      vi.advanceTimersByTime(TOAST_DEFAULT_DURATION.warn);
    });
    expect(screen.queryByText('悬停暂停')).toBeNull();
  });

  it('手动关闭；durationMs = 0 常驻不自动消失', () => {
    vi.useFakeTimers();
    render(<ToastViewport />);
    act(() => {
      toast.error('常驻错误', { durationMs: 0 });
    });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText('常驻错误')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭通知：常驻错误' }));
    expect(screen.queryByText('常驻错误')).toBeNull();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('同语气同内容去重（移到最前并重新计时）；超过上限丢弃最早的一条', () => {
    render(<ToastViewport />);
    act(() => {
      toast.info('重复通知');
      toast.info('另一条');
      toast.info('重复通知');
    });
    const titles = useToastStore.getState().toasts.map((item) => item.title);
    expect(titles).toEqual(['重复通知', '另一条']);
    expect(useToastStore.getState().toasts[0].stamp).toBe(1);

    act(() => {
      for (let i = 0; i < TOAST_MAX + 2; i += 1) toast.success(`第 ${i} 条`);
    });
    expect(useToastStore.getState().toasts).toHaveLength(TOAST_MAX);
    expect(screen.queryByText('重复通知')).toBeNull();
    expect(screen.getByText(`第 ${TOAST_MAX + 1} 条`)).toBeTruthy();
  });

  it('动作按钮：执行回调并关闭', () => {
    const onClick = vi.fn();
    render(<ToastViewport />);
    act(() => {
      toast.warn('设置未保存', { action: { label: '重试', onClick } });
    });
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('设置未保存')).toBeNull();
  });
});
