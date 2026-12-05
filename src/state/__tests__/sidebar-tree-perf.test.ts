/**
 * FA-06 会话树模型基准（代理指标）：mock 4 项目 × 50 会话，buildTree + visibleKeys 单次中位耗时 < 16ms；
 * 关键字逐字输入与「仅在跑 / 待处理」切换时每次重建同样 < 16ms。
 * 完整的 React Profiler 渲染基准（渲染 < 16ms、每次筛选按键 < 16ms）由 VER-FE 在 dev:mock 中复测。
 */

import { describe, expect, it } from 'vitest';
import type { Project, SessionStatus, SessionSummary } from '../../ipc/types';
import { buildTree, visibleKeys } from '../sidebarTree';

const STATUSES: readonly SessionStatus[] = ['idle', 'running', 'waiting_user', 'done', 'failed', 'interrupted'];
const FRAME_BUDGET_MS = 16;

function fixture(): { projects: Project[]; sessions: SessionSummary[] } {
  const now = Date.now();
  const projects: Project[] = Array.from({ length: 4 }, (_, i) => ({
    id: `p${i}`,
    name: `project-${i}`,
    rootPath: `D:\\work\\project-${i}`,
    uiCollapsed: false,
    sortOrder: i,
    createdAt: i,
    bridgeProjectId: null,
  }));
  const sessions: SessionSummary[] = projects.flatMap((project, pi) =>
    Array.from({ length: 50 }, (_, si) => {
      const status = STATUSES[(pi * 50 + si) % STATUSES.length];
      return {
        id: `${project.id}-s${si}`,
        projectId: project.id,
        title: `会话 ${pi}-${si} · ${si % 7 === 0 ? 'IPC 契约' : '常规任务'}`,
        status,
        updatedAt: now - (pi * 50 + si) * 60_000,
        lastReplyPreview: null,
        activeSpanCount: status === 'running' ? 1 : 0,
        lastErrorCode: status === 'failed' ? 'PROCESS_EXIT_NONZERO' : null,
      };
    }),
  );
  return { projects, sessions };
}

function median(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

describe('FA-06 · 会话树模型（4 项目 × 50 会话）', () => {
  it('全量构建与可见键展平：结果正确，单次中位耗时 < 16ms', () => {
    const { projects, sessions } = fixture();
    const model = buildTree({ projects, sessions });
    expect(model.groups).toHaveLength(4);
    expect(model.totalSessions).toBe(200);
    expect(visibleKeys(model)).toHaveLength(204);

    const samples: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      const start = performance.now();
      visibleKeys(buildTree({ projects, sessions }));
      samples.push(performance.now() - start);
    }
    expect(median(samples)).toBeLessThan(FRAME_BUDGET_MS);
  });

  it('每次筛选按键（关键字逐字输入 × 「仅在跑 / 待处理」开关）重建模型：单次中位耗时 < 16ms', () => {
    const { projects, sessions } = fixture();
    const typed = ['i', 'ip', 'ipc', 'ipc ', 'ipc 契', 'ipc 契约'];
    const samples: number[] = [];
    for (let round = 0; round < 6; round += 1) {
      for (const query of typed) {
        const start = performance.now();
        visibleKeys(buildTree({ projects, sessions, query, onlyActive: round % 2 === 1 }));
        samples.push(performance.now() - start);
      }
    }
    expect(median(samples)).toBeLessThan(FRAME_BUDGET_MS);

    const filtered = buildTree({ projects, sessions, query: 'IPC 契约' });
    expect(filtered.visibleSessions).toBe(sessions.filter((s) => s.title.includes('IPC 契约')).length);
    expect(filtered.visibleSessions).toBe(32);
  });
});
