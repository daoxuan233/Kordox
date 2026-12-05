import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DrawerSlot } from '../../components/layout/DrawerSlot';
import { defaultReviewConfig, type WorkBoardSnapshot } from '../../ipc/types';
import { readBoardUrl, resetBoardStore, useBoardStore } from '../board';
import { getDrawerPanel, registerDrawerPanel } from '../drawerRegistry';
import { hydrateReview, resetReviewStore, useReviewStore } from '../review';
import { resetUiStore, useUiStore } from '../ui';

const { ipc } = vi.hoisted(() => ({ ipc: { settingsUpdate: vi.fn(), boardSnapshot: vi.fn() } }));
vi.mock('../../ipc/client', () => ({ ipc }));

function snapshot(generatedAt: number): WorkBoardSnapshot {
  return {
    generatedAt, groups: [], waitingCount: 0, runningSessions: 0, truncatedGroups: 0,
    sessionConcurrency: { points: [], peak: 0, serialMs: 0, parallelMs: 0, excludedUnrecorded: 0 },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  window.history.replaceState(null, '', '/');
  resetReviewStore();
  resetBoardStore();
  resetUiStore();
});

afterEach(() => {
  cleanup();
  resetBoardStore();
  resetReviewStore();
  vi.useRealTimers();
});

describe('review singleton', () => {
  it('hydrates without saving and shares updates across both consumers in one commit; writes only the last config after 300 ms', async () => {
    vi.useFakeTimers();
    ipc.settingsUpdate.mockResolvedValue({});
    const controller = renderHook(() => ({
      composer: useReviewStore((state) => state.review),
      topology: useReviewStore((state) => state.review),
    }));
    expect(controller.result.current.composer).toEqual(defaultReviewConfig());
    act(() => hydrateReview({ ...defaultReviewConfig(), r2: false, r3Limit: 1 }));
    expect(controller.result.current.composer).toBe(controller.result.current.topology);
    expect(ipc.settingsUpdate).not.toHaveBeenCalled();

    act(() => useReviewStore.getState().setReview({ master: false }));
    expect(controller.result.current.composer).toMatchObject({ master: false, r1: true, r2: false, r3: true, r3Limit: 1 });
    expect(controller.result.current.composer).toBe(controller.result.current.topology);
    await vi.advanceTimersByTimeAsync(200);
    act(() => useReviewStore.getState().setReview({ master: true }));
    act(() => hydrateReview(defaultReviewConfig())); // A late boot response cannot overwrite local edits.
    expect(controller.result.current.topology).toMatchObject({ master: true, r2: false, r3Limit: 1 });
    await vi.advanceTimersByTimeAsync(299);
    expect(ipc.settingsUpdate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ipc.settingsUpdate).toHaveBeenCalledExactlyOnceWith({ review: controller.result.current.composer });
  });
});

describe('board state', () => {
  it('uses stage defaults, preserves explicit URL overrides, and replaces the query without navigation', () => {
    window.history.replaceState(null, '', '/?stage=board-only-wait&onlyWaiting=0&theme=dark#detail');
    resetBoardStore();
    expect(readBoardUrl('?stage=board-table')).toEqual({ viewMode: 'table', onlyWaiting: false });
    expect(useBoardStore.getState()).toMatchObject({ viewMode: 'timeline', onlyWaiting: false });
    useBoardStore.getState().setViewMode('table');
    useBoardStore.getState().setOnlyWaiting(true);
    expect(window.location.search).toBe('?stage=board-only-wait&onlyWaiting=1&theme=dark&boardView=table');
    expect(window.location.hash).toBe('#detail');
    expect(ipc.boardSnapshot).not.toHaveBeenCalled();
  });

  it('coalesces dirty events, keeps a trailing refresh from in-flight invalidations, and recovers from errors', async () => {
    vi.useFakeTimers();
    const { refreshSnapshot, markDirty } = useBoardStore.getState();
    let resolve!: (value: WorkBoardSnapshot) => void;
    ipc.boardSnapshot.mockImplementationOnce(() => new Promise<WorkBoardSnapshot>((done) => { resolve = done; }))
      .mockRejectedValueOnce({ code: 'DB_ERROR', message: 'busy', retryable: true })
      .mockResolvedValueOnce(snapshot(3));
    const first = refreshSnapshot();
    expect(useBoardStore.getState().loading).toBe(true);
    markDirty();
    markDirty();
    resolve(snapshot(1));
    await first;
    expect(useBoardStore.getState()).toMatchObject({ dirty: true, loading: false, snapshot: { generatedAt: 1 } });
    await vi.advanceTimersByTimeAsync(999);
    expect(ipc.boardSnapshot).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ipc.boardSnapshot).toHaveBeenCalledTimes(2);
    expect(useBoardStore.getState()).toMatchObject({ error: { code: 'DB_ERROR' }, snapshot: { generatedAt: 1 } });
    markDirty();
    await vi.advanceTimersByTimeAsync(1000);
    expect(ipc.boardSnapshot).toHaveBeenCalledTimes(3);
    expect(useBoardStore.getState()).toMatchObject({ dirty: false, error: null, snapshot: { generatedAt: 3 } });
  });

  it('rejects late snapshot responses after the waiting filter changes', async () => {
    let resolve!: (value: WorkBoardSnapshot) => void;
    ipc.boardSnapshot.mockImplementationOnce(() => new Promise<WorkBoardSnapshot>((done) => { resolve = done; }))
      .mockResolvedValueOnce(snapshot(2));
    const old = useBoardStore.getState().refreshSnapshot({ projectId: 'p-1', limit: 2 });
    useBoardStore.getState().setOnlyWaiting(true);
    await useBoardStore.getState().refreshSnapshot();
    resolve(snapshot(1));
    await old;
    expect(ipc.boardSnapshot.mock.calls).toEqual([
      [{ projectId: 'p-1', limit: 2, onlyWaiting: false }],
      [{ projectId: 'p-1', limit: 2, onlyWaiting: true }],
    ]);
    expect(useBoardStore.getState().snapshot?.generatedAt).toBe(2);
  });
});

describe('drawer registry', () => {
  it('reactively mounts a registered panel and falls back to the original drawer when it closes', () => {
    function EventDetails({ close }: { close: () => void }) {
      return <button onClick={close}>Event details</button>;
    }
    useUiStore.getState().openDrawer('event');
    render(<DrawerSlot />);
    expect(screen.queryByText('Event details')).toBeNull();

    let unregister = () => {};
    act(() => { unregister = registerDrawerPanel('event', EventDetails); });
    expect(getDrawerPanel('event')).toBe(EventDetails);
    act(() => screen.getByRole('button', { name: 'Event details' }).click());
    expect(useUiStore.getState().drawer).toBeNull();
    act(() => useUiStore.getState().openDrawer('files'));
    expect(screen.getByRole('tab', { name: '项目文件' })).toBeTruthy();
    act(unregister);
    expect(getDrawerPanel('event')).toBeUndefined();
    expect(() => registerDrawerPanel('files', EventDetails)).toThrow();
  });
});
