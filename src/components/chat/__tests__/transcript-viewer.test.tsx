/**
 * FE-04 TranscriptViewer 单测（FA-09）：
 * - transcript_page 分页每次都显式传 limit（1..=2000），下一页 afterSeq = 已加载的最大 seq；
 * - 定高窗口渲染：5,000 行时 DOM 行节点远小于 200，滚动后窗口跟随；
 * - stdout / stderr 标签与筛选、总行数、流末端 SHA-256 显示与复制。
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIMITS, type SpanView, type TranscriptPageReq } from '../../../ipc/types';
import { TRANSCRIPT_PAGE_LIMIT, resetChatStore } from '../../../state/chat';
import {
  TRANSCRIPT_OVERSCAN,
  TRANSCRIPT_ROW_HEIGHT,
  TRANSCRIPT_VIEWPORT_HEIGHT,
  TranscriptViewer,
  visibleWindow,
} from '../TranscriptViewer';

const fake = vi.hoisted(() => ({
  ipc: { transcriptPage: vi.fn() },
  writeText: vi.fn(),
}));

vi.mock('../../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

const TOTAL = 5000;
const SHA = '0123456789abcdef'.repeat(4);

function span(overrides: Partial<SpanView> = {}): SpanView {
  return {
    id: 'sp-long',
    sessionId: 's-1',
    turnId: 't-1',
    parentSpanId: null,
    role: 'codex',
    provider: 'openai',
    executable: 'codex',
    modelAlias: 'sol',
    cliModel: 'gpt-6.2-sol',
    effort: 'high',
    execNode: 'local-win',
    runner: 'local',
    state: 'done',
    queuedAt: 0,
    startedAt: 400,
    endedAt: 18_500,
    exitCode: 0,
    errorCode: null,
    errorMessage: null,
    finalText: 'ok',
    transcriptLines: TOTAL,
    transcriptSha256: SHA,
    parserCaps: { file: true, mcp: true, skill: false, usage: true, duration: false },
    remoteTaskId: null,
    remoteState: null,
    rev: 3,
    ...overrides,
  };
}

function streamOf(seq: number): 'meta' | 'stdout' | 'stderr' {
  if (seq === 0) return 'meta';
  return seq % 400 === 0 ? 'stderr' : 'stdout';
}

beforeEach(() => {
  vi.clearAllMocks(); // 调用计数逐测试隔离（toHaveBeenCalledTimes / mock.calls[n] 断言依赖）
  resetChatStore();
  fake.writeText.mockImplementation(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: fake.writeText }, configurable: true });
  fake.ipc.transcriptPage.mockImplementation(async (req: TranscriptPageReq) => {
    const from = req.afterSeq === undefined ? 0 : req.afterSeq + 1;
    const count = Math.max(0, Math.min(req.limit, TOTAL - from));
    const lines = Array.from({ length: count }, (_, i) => ({
      seq: from + i,
      stream: streamOf(from + i),
      text: `{"type":"item.updated","n":${from + i}}`,
      lossy: false,
      receivedAt: 0,
    }));
    return { lines, lastSeq: count ? from + count - 1 : (req.afterSeq ?? -1), eof: from + count >= TOTAL };
  });
});

afterEach(() => {
  cleanup();
  resetChatStore();
});

describe('visibleWindow', () => {
  it('窗口 = 视口行数 + 上下各 OVERSCAN 行，越界时夹紧', () => {
    const rowsInView = Math.ceil(TRANSCRIPT_VIEWPORT_HEIGHT / TRANSCRIPT_ROW_HEIGHT);
    expect(visibleWindow(0, 10_000)).toEqual({ start: 0, end: rowsInView + TRANSCRIPT_OVERSCAN });
    const mid = visibleWindow(4000, 10_000);
    expect(mid.start).toBe(4000 / TRANSCRIPT_ROW_HEIGHT - TRANSCRIPT_OVERSCAN);
    expect(mid.end - mid.start).toBe(rowsInView + 2 * TRANSCRIPT_OVERSCAN);
    expect(visibleWindow(1e9, 50)).toEqual({ start: 50 - 1 - TRANSCRIPT_OVERSCAN, end: 50 });
    expect(visibleWindow(0, 0)).toEqual({ start: 0, end: 0 });
  });
});

describe('TranscriptViewer', () => {
  it('首屏读取第一页：limit 必传且不带 afterSeq；「加载更多」以 afterSeq 续读', async () => {
    render(<TranscriptViewer span={span()} />);
    await waitFor(() => expect(fake.ipc.transcriptPage).toHaveBeenCalledTimes(1));
    expect(fake.ipc.transcriptPage.mock.calls[0][0]).toEqual({ spanId: 'sp-long', limit: TRANSCRIPT_PAGE_LIMIT });
    await waitFor(() => expect(screen.getByText(`已加载 500 / 5,000 行 · 每页 ${TRANSCRIPT_PAGE_LIMIT} 行`)).toBeTruthy());
    expect(screen.getByTestId('transcript-total').textContent).toBe('总行数 5,000');

    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(fake.ipc.transcriptPage).toHaveBeenCalledTimes(2));
    expect(fake.ipc.transcriptPage.mock.calls[1][0]).toEqual({
      spanId: 'sp-long',
      afterSeq: TRANSCRIPT_PAGE_LIMIT - 1,
      limit: TRANSCRIPT_PAGE_LIMIT,
    });
    for (const [req] of fake.ipc.transcriptPage.mock.calls as [TranscriptPageReq][]) {
      expect(req.limit).toBeGreaterThanOrEqual(1);
      expect(req.limit).toBeLessThanOrEqual(LIMITS.transcriptPageMax);
    }
  });

  it('虚拟列表：已加载 5,000 行时 DOM 行节点 < 200；滚动后窗口跟随', async () => {
    render(<TranscriptViewer span={span()} />);
    for (let page = 1; page < TOTAL / TRANSCRIPT_PAGE_LIMIT; page += 1) {
      await waitFor(() => expect(screen.getByRole('button', { name: '加载更多' })).toHaveProperty('disabled', false));
      fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    }
    await waitFor(() => expect(screen.getByText(`已加载 5,000 / 5,000 行 · 每页 ${TRANSCRIPT_PAGE_LIMIT} 行`)).toBeTruthy());
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();

    const viewport = screen.getByTestId('transcript-viewport');
    const rows = () => viewport.querySelectorAll('.tv-row');
    expect(rows().length).toBeLessThan(200);
    expect(rows().length).toBeLessThanOrEqual(Math.ceil(TRANSCRIPT_VIEWPORT_HEIGHT / TRANSCRIPT_ROW_HEIGHT) + 2 * TRANSCRIPT_OVERSCAN);
    expect((viewport.firstElementChild as HTMLElement).style.height).toBe(`${TOTAL * TRANSCRIPT_ROW_HEIGHT}px`);

    fireEvent.scroll(viewport, { target: { scrollTop: 3000 * TRANSCRIPT_ROW_HEIGHT } });
    const first = Number(rows()[0].getAttribute('data-seq'));
    expect(first).toBe(3000 - TRANSCRIPT_OVERSCAN);
    expect(rows().length).toBeLessThan(200);
  });

  it('stdout / stderr 标签与筛选；SHA-256 显示与复制', async () => {
    render(<TranscriptViewer span={span()} />);
    await waitFor(() => expect(screen.getByTestId('transcript-viewport')).toBeTruthy());
    const tags = Array.from(document.querySelectorAll('.tv-row .tv-tag')).map((el) => el.textContent);
    expect(tags).toContain('meta');
    expect(tags).toContain('stdout');

    const filters = screen.getByRole('group', { name: '按流筛选' });
    const stderr = within(filters).getByRole('button', { name: /stderr/ });
    expect(stderr.textContent).toContain('1'); // 第一页 0..499 中只有 seq 400 是 stderr
    fireEvent.click(stderr);
    expect(stderr.getAttribute('aria-pressed')).toBe('true');
    const visible = Array.from(document.querySelectorAll('.tv-row'));
    expect(visible).toHaveLength(1);
    expect(visible[0].getAttribute('data-seq')).toBe('400');
    expect(visible[0].classList.contains('s-stderr')).toBe(true);

    expect(screen.getByTitle(SHA).textContent).toBe(`${SHA.slice(0, 12)}…${SHA.slice(-8)}`);
    fireEvent.click(screen.getByRole('button', { name: '复制 SHA-256' }));
    await waitFor(() => expect(fake.writeText).toHaveBeenCalledWith(SHA));
    await waitFor(() => expect(screen.getByRole('button', { name: 'SHA-256 已复制' })).toBeTruthy());
  });

  it('运行中（无 SHA）显示「未记录」，不显示复制按钮', async () => {
    render(<TranscriptViewer span={span({ state: 'running', transcriptSha256: null, transcriptLines: 3, endedAt: null })} />);
    await waitFor(() => expect(fake.ipc.transcriptPage).toHaveBeenCalled());
    expect(screen.getByText(/未记录（运行结束后由后端对 stdout 字节流计算）/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '复制 SHA-256' })).toBeNull();
  });
});
