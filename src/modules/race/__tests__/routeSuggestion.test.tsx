/**
 * race · 节点属性侧栏「路由建议」：以后端卡交付的 m4Routing mock 驱动。
 *
 * - 「采用」只出现在 mode === 'suggested' 的数据驱动建议上；已采用（applied）的只读标注；
 * - 采用调用 routing_suggestion_accept({ runId, slot, seat })，成功后同槽位不再提供采用入口；
 * - 只读时不提供采用入口；
 * - 桌面端唯一：除 IPC 客户端与 mock 外，只有本小节调用 routingSuggestionAccept。
 */

import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ipc } from '../../../ipc/client';
import type { OrchestrationRunView, RouteAdjustment, WorkflowNode } from '../../../ipc/types';
import type { WorkflowDrawerSectionContext } from '../../../kernel/slotContexts';
import RouteSuggestionSection from '../RouteSuggestionSection';

const fail = (code: string, message: string): never => {
  throw { code, message, retryable: false };
};

const seat = (aliasId: string) => ({ executableId: 'exe-claude', aliasId, deviceId: 'local' });

const SUGGESTED: RouteAdjustment = {
  kind: 'data_driven',
  slot: 'executor',
  from: seat('alias-a'),
  to: seat('alias-b'),
  prefix: 'src/ipc/',
  lowerBoundPermille: 732,
  samples: 18,
  mode: 'suggested',
};

const APPLIED: RouteAdjustment = {
  kind: 'data_driven',
  slot: 'executor',
  from: seat('alias-a'),
  to: seat('alias-c'),
  prefix: '',
  lowerBoundPermille: 801,
  samples: 30,
  mode: 'applied',
};

const RUN = {
  id: 'run-1',
  route: [
    { workflowNodeId: 'n-execute', slot: 'executor', adjustments: [SUGGESTED, APPLIED, SUGGESTED] },
    { workflowNodeId: 'n-review', slot: 'reviewer', adjustments: [{ ...SUGGESTED, slot: 'reviewer' }] },
  ],
  routeAdjustments: [],
  steps: [
    { id: 'step-1', kind: 'execution', state: 'pending', spanId: null },
    { id: 'step-2', kind: 'execution', state: 'done', spanId: 'span-1' },
  ],
} as unknown as OrchestrationRunView;

async function installBackend() {
  const { createRoutingMock } = await vi.importActual<typeof import('../../../ipc/mock/m4Routing')>('../../../ipc/mock/m4Routing');
  const { approvalHistory } = await vi.importActual<typeof import('../../../ipc/mock/approval')>('../../../ipc/mock/approval');
  const requireRun = (id: string): OrchestrationRunView => (id === RUN.id ? RUN : fail('NOT_FOUND', 'Run not found'));
  const accept = createRoutingMock(requireRun, fail, approvalHistory());
  vi.spyOn(ipc, 'orchGet').mockImplementation(async (req) => requireRun(req.runId));
  return vi.spyOn(ipc, 'routingSuggestionAccept').mockImplementation(async (req) => accept(req));
}

function node(): WorkflowNode {
  return {
    id: 'n-execute',
    label: '执行',
    kind: 'execute',
    slot: null,
    writePermission: 'sandbox_write',
    promptTemplate: '',
    binding: null,
    x: 0,
    y: 0,
  } as WorkflowNode;
}

function ctx(patch: Partial<WorkflowDrawerSectionContext> = {}): WorkflowDrawerSectionContext {
  return {
    projectId: 'p-1',
    enabledModules: ['race'],
    templateId: 'wf-1',
    nodeId: 'n-execute',
    node: node(),
    readOnly: false,
    applyPatch: () => undefined,
    nodes: [],
    aliases: [],
    runId: 'run-1',
    card: null,
    isolation: null,
    direct: false,
    smdpConfig: null,
    ...patch,
  };
}

interface DirEntry {
  name: string;
  isDirectory(): boolean;
}
interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
  readdirSync(path: string, options: { withFileTypes: true }): DirEntry[];
}

afterEach(() => {
  cleanup();
});

describe('路由建议 · 采用', () => {
  it('「采用」只出现在建议项上；已采用项只读；采用调用 routing_suggestion_accept 并回显适用步骤', async () => {
    const accept = await installBackend();
    const user = userEvent.setup();
    render(<RouteSuggestionSection ctx={ctx()} />);

    const section = await screen.findByTestId('race-route-suggestions');
    await within(section).findByRole('list', { name: '路由建议' });
    // 去重后：1 条建议 + 1 条已采用；评审节点的建议不属于本节点
    expect(within(section).getAllByRole('listitem')).toHaveLength(2);
    const buttons = within(section).getAllByRole('button', { name: '采用' });
    expect(buttons).toHaveLength(1);
    expect(within(section).getAllByTestId('route-suggestion-applied')).toHaveLength(1);
    expect(section.textContent).toContain('胜率下限 73.2%');

    await user.click(buttons[0]);
    expect(accept).toHaveBeenCalledWith({ runId: 'run-1', slot: 'executor', seat: seat('alias-b') });
    expect(await within(section).findByText('将用于后续 1 个执行步骤。')).toBeTruthy();
    expect(within(section).queryByRole('button', { name: '采用' })).toBeNull();
    expect(within(section).getAllByTestId('route-suggestion-applied')).toHaveLength(2);
  });

  it('只读时不提供采用入口', async () => {
    const accept = await installBackend();
    render(<RouteSuggestionSection ctx={ctx({ readOnly: true })} />);
    const section = await screen.findByTestId('race-route-suggestions');
    await within(section).findByRole('list', { name: '路由建议' });
    expect(within(section).queryByRole('button', { name: '采用' })).toBeNull();
    expect(accept).not.toHaveBeenCalled();
  });

  it('桌面端唯一：除 IPC 客户端与 mock 外只有路由建议小节调用 routingSuggestionAccept', async () => {
    const fsSpec = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsSpec)) as NodeFs;
    const hits: string[] = [];
    const walk = (dir: string, rel: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (entry.name === '__tests__' || entry.name === 'node_modules' || childRel === 'ipc') continue;
          walk(`${dir}/${entry.name}`, childRel);
        } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
          if (fs.readFileSync(`${dir}/${entry.name}`, 'utf8').includes('routingSuggestionAccept')) hits.push(childRel);
        }
      }
    };
    walk('src', '');
    expect(hits).toEqual(['modules/race/RouteSuggestionSection.tsx']);
  });
});
