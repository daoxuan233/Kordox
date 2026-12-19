/**
 * M1-F05 · 第一方功能模块装配测试（src/modules 根下的装配级测试，可引用各模块与宿主）。
 *
 * - M1 源码约束：src/modules/<id>/index.ts 只经 React.lazy 引入面板组件（零静态导入面板），每处 registerUiExtension
 *   都带 `module` 字段且与目录名一致，`when` 统一以 `ctx.enabledModules.includes('<id>')` 为前置条件；装配入口
 *   src/modules/index.ts 只经动态 import 加载装配清单（入口包不含模块注册与插槽注册表）。
 *   合入队列 / 证据报告 / 竞速 / 记忆 4 个模块沿用同一约束；唯一例外是记忆模块的降级提示 'memory.unassembled'
 *   （后端已就绪但未装配记忆模块时在设置区展示「记忆模块未装配」），它不属于业务扩展，单独断言。
 * - 运行时：真实注册后各插槽的扩展 id / 所属模块 / 顺序；enabledModules 缺某模块时该模块的业务扩展全部不出现。
 * - 'workflow-drawer.section'：真实模块经节点属性侧栏宿主渲染 F04 原小节（隔离方式 / 验证要求 / 评审多样性），
 *   模块缺席时对应小节不出现；槽位与席位小节仍由宿主直接渲染（内核能力）。
 */

import { Suspense } from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecisionView, SmdpView, WorkflowNode } from '../ipc/types';
import { UI_SLOTS, clearUiExtensionsForTest, getExtensionsForSlot, type UiSlot } from '../kernel/extensions';
import type { SlotContextMap } from '../kernel/slotContexts';
import { WorkflowNodeDrawer } from '../components/canvas/WorkflowNodeDrawer';
import { resetKernelModulesStore, useKernelModulesStore } from '../state/kernelModules';
import { MODULE_REGISTRARS } from './registry';

const fake = vi.hoisted(() => {
  const fns: Record<string, ReturnType<typeof vi.fn>> = {};
  // 任何未设定的 IPC 调用都挂起（只读预览 / 能力读取停在加载态），不触发网络或后端
  const ipc = new Proxy(fns, {
    get(target, key: string) {
      if (!(key in target)) target[key] = vi.fn(() => new Promise(() => undefined));
      return target[key];
    },
  });
  return { ipc };
});

vi.mock('../ipc/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ipc/client')>()),
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

// Companion 的门面与注册约束由 companion/register.test.ts 单独校验。
const M1_MODULE_IDS = ['gates', 'drivers', 'smdp', 'isolation', 'context'] as const;
/** 合入队列 / 证据报告 / 竞速与路由学习 / 记忆。 */
const M4_MODULE_IDS = ['merge-queue', 'evidence', 'race', 'memory'] as const;
const MODULE_IDS = [...M1_MODULE_IDS, 'companion', ...M4_MODULE_IDS] as const;
/** 记忆模块缺席时的降级提示（非业务扩展：enabledModules 非空且不含 memory 时出现在设置区）。 */
const MEMORY_UNASSEMBLED = 'memory.unassembled';
const LAZY = { timeout: 5000 } as const;

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

/** node 内置模块以非字面量说明符动态导入（tsconfig 不引入 @types/node，与既有源码约束测试同一写法）。 */
async function readSource(rel: string): Promise<string> {
  const fsSpec = 'node:fs';
  const urlSpec = 'node:url';
  const fs = (await import(/* @vite-ignore */ fsSpec)) as NodeFs;
  const url = (await import(/* @vite-ignore */ urlSpec)) as NodeUrl;
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
}

function count(source: string, pattern: RegExp): number {
  return [...source.matchAll(pattern)].length;
}

const SMDP: SmdpView = { mode: 'auto', level: 'L0', layers: ['L0'], familyCount: 1, sameFamily: true, reason: '', warnings: [] };

function node(kind: WorkflowNode['kind'], patch: Partial<WorkflowNode> = {}): WorkflowNode {
  return {
    id: `n-${kind}`,
    label: `${kind} 节点`,
    kind,
    slot: null,
    writePermission: kind === 'execute' ? 'sandbox_write' : 'read_only',
    promptTemplate: '',
    binding: null,
    x: 0,
    y: 0,
    ...patch,
  };
}

/** 每个插槽一份「谓词全真」的 ctx（enabledModules 由调用方给定）。 */
function ctxFor<S extends UiSlot>(slot: S, enabledModules: readonly string[], patch: Record<string, unknown> = {}): SlotContextMap[S] {
  const base = { projectId: 'p-1', enabledModules };
  const bySlot: Record<UiSlot, object> = {
    'decision-card.section': {
      runId: 'run-1',
      decision: { id: 'd-1', kind: 'verify_failed', rev: 1 } as unknown as DecisionView,
      taskCardId: 'card-1',
    },
    'nodes-modal.tab': {
      part: 'label',
      activeTabId: 'pool',
      selectTab: () => undefined,
      selectedDeviceId: null,
      selectDevice: () => undefined,
    },
    'topbar.capsule': { activeRunId: 'run-1', smdp: SMDP, openSeatSection: () => undefined },
    'merge-review.panel': { runId: 'run-1', cardKey: 'TC-01', taskCardId: 'card-1', worktreeRef: null },
    'workflow-drawer.section': {
      templateId: 'wf-1',
      nodeId: 'n-execute',
      node: node('execute'),
      readOnly: false,
      applyPatch: () => undefined,
      nodes: [],
      aliases: [],
      runId: null,
      card: null,
      isolation: null,
      direct: false,
      smdpConfig: null,
    },
    'settings.section': { readOnly: false },
  };
  return { ...base, ...bySlot[slot], ...patch } as unknown as SlotContextMap[S];
}

function registerAll(): void {
  for (const { register } of MODULE_REGISTRARS) register();
}

function visible(slot: UiSlot, enabledModules: readonly string[], patch: Record<string, unknown> = {}) {
  return getExtensionsForSlot(slot, ctxFor(slot, enabledModules, patch)).map(({ id, module, order }) => ({ id, module, order }));
}

beforeEach(() => {
  vi.clearAllMocks();
  clearUiExtensionsForTest();
  resetKernelModulesStore();
});

afterEach(() => {
  cleanup();
  clearUiExtensionsForTest();
  resetKernelModulesStore();
});

describe('第一方模块 · 源码约束', () => {
  it('装配清单与目录一一对应：MODULE_REGISTRARS 的 id 即 src/modules/<id> 目录名', () => {
    expect(MODULE_REGISTRARS.map(({ id }) => id)).toEqual([...MODULE_IDS]);
  });

  it.each([...M1_MODULE_IDS, ...M4_MODULE_IDS])('src/modules/%s/index.ts：只经 React.lazy 引入面板组件，module 字段与目录名一致，when 以模块在位为前置条件', async (id) => {
    const source = await readSource(`./${id}/index.ts`);
    // 静态导入只允许：react（lazy）、内核插槽注册表、slotContexts 的类型
    const imports = [...source.matchAll(/^import\s+(type\s+)?([^;]*?)\s+from\s+'([^']+)';/gm)].map((match) => ({
      typeOnly: Boolean(match[1]),
      names: match[2],
      from: match[3],
    }));
    expect(imports.map(({ from }) => from).sort()).toEqual(['../../kernel/extensions', '../../kernel/slotContexts', 'react']);
    expect(imports.find(({ from }) => from === 'react')?.names).toBe('{ lazy }');
    expect(imports.find(({ from }) => from === '../../kernel/slotContexts')?.typeOnly).toBe(true);
    expect(source).not.toMatch(/^import\s+[^;]*from\s+'\.\//m);
    expect(source).not.toMatch(/^export\s+[^;]*from\s+'/m);

    const registrations = count(source, /registerUiExtension(?:<[^>]+>)?\(\{/g);
    expect(registrations).toBeGreaterThan(0);
    expect(count(source, new RegExp(`module: '${id}',`, 'g'))).toBe(registrations);
    expect(count(source, /\bmodule: '/g)).toBe(registrations);
    // 记忆模块的降级提示是唯一例外：只在后端已就绪且未装配记忆模块时出现，不提供任何功能入口
    const degraded = id === 'memory' ? 1 : 0;
    expect(count(source, new RegExp(`when: \\(ctx\\) =>\\s+ctx\\.enabledModules\\.includes\\('${id}'\\)`, 'g'))).toBe(registrations - degraded);
    if (degraded) {
      expect(source).toContain(`id: '${MEMORY_UNASSEMBLED}',`);
      expect(count(source, /when: \(ctx\) => ctx\.enabledModules\.length > 0 && !ctx\.enabledModules\.includes\('memory'\)/g)).toBe(1);
    }
    // 每个动态 import 都包在 React.lazy 中，且指向本模块目录内的组件文件
    const lazyImports = [...source.matchAll(/Component: lazy\(\(\) => import\('\.\/([A-Za-z]+)'\)\)/g)].map((match) => match[1]);
    expect(lazyImports).toHaveLength(registrations);
    expect(count(source, /import\(/g)).toBe(registrations);
    for (const file of lazyImports) {
      expect((await readSource(`./${id}/${file}.tsx`)).length).toBeGreaterThan(100);
    }
  });

  it('装配入口只经动态 import 加载装配清单（入口包不含模块注册与插槽注册表）；src/main.tsx 仍只有一行装配导入', async () => {
    const entry = await readSource('./index.ts');
    expect(entry).toContain("import('./registry')");
    expect(entry).not.toMatch(/^import\s/m);
    const main = await readSource('../main.tsx');
    expect(count(main, /from '\.\/modules|import '\.\/modules/g)).toBe(1);
    expect(main).toContain("import './modules';");
  });

  it('没有安装 / 启用第三方模块或从网络、用户目录加载模块的能力（红线②）', async () => {
    const sources = await Promise.all([
      './index.ts',
      './registry.ts',
      ...MODULE_IDS.map((id) => `./${id}/index.ts`),
      './companion/register.ts',
    ].map(readSource));
    for (const source of sources) {
      expect(source).not.toMatch(/\bfetch\(|import\(\s*[^'"]|https?:\/\/|loadPlugin|installModule/);
    }
  });
});

describe('第一方模块 · 运行时注册', () => {
  it.each([
    { companion: false, m4: false, enabled: M1_MODULE_IDS },
    { companion: true, m4: false, enabled: [...M1_MODULE_IDS, 'companion'] },
    { companion: true, m4: true, enabled: MODULE_IDS },
  ])('各插槽的扩展 id / 所属模块 / 顺序（companion=$companion，m4=$m4）', ({ companion, m4, enabled }) => {
    registerAll();
    const companionExtension = (id: string, order = 20) => companion ? [{ id, module: 'companion', order }] : [];
    const m4Extension = (id: string, module: string, order: number) => m4 ? [{ id, module, order }] : [];
    expect(visible('decision-card.section', enabled)).toEqual([
      { id: 'gates.decision-records', module: 'gates', order: 20 },
      ...companionExtension('companion.decision-section', 30),
    ]);
    expect(visible('nodes-modal.tab', enabled)).toEqual([
      { id: 'drivers.exe-caps', module: 'drivers', order: 10 },
      ...companionExtension('companion.tab'),
      ...m4Extension('race.tab', 'race', 30),
      ...m4Extension('memory.tab', 'memory', 40),
    ]);
    expect(visible('topbar.capsule', enabled)).toEqual([
      { id: 'smdp.independence-capsule', module: 'smdp', order: 10 },
      ...companionExtension('companion.capsule'),
    ]);
    expect(visible('merge-review.panel', enabled)).toEqual([
      { id: 'isolation.card-worktrees', module: 'isolation', order: 10 },
      ...companionExtension('companion.merge-shadow'),
      ...m4Extension('merge-queue.queue', 'merge-queue', 30),
      ...m4Extension('evidence.report', 'evidence', 40),
    ]);
    expect(visible('settings.section', enabled)).toEqual([
      { id: 'context.mcp-server', module: 'context', order: 10 },
      ...companionExtension('companion.settings'),
      ...m4Extension('evidence.settings', 'evidence', 30),
      ...m4Extension('race.routing-learning', 'race', 40),
      // 记忆模块在位：结构规则检查设置；缺席（后端已就绪）：「记忆模块未装配」降级提示
      m4 ? { id: 'memory.ast-grep', module: 'memory', order: 50 } : { id: MEMORY_UNASSEMBLED, module: 'memory', order: 50 },
    ]);
    expect(visible('workflow-drawer.section', enabled)).toEqual([
      { id: 'isolation.write-isolation', module: 'isolation', order: 10 },
      { id: 'gates.verifier-settings', module: 'gates', order: 20 },
    ]);
    expect(visible('workflow-drawer.section', enabled, { node: node('review'), nodeId: 'n-review' })).toEqual([
      { id: 'isolation.write-isolation', module: 'isolation', order: 10 },
      { id: 'smdp.independence-target', module: 'smdp', order: 30 },
    ]);
    // 运行中的执行节点：路由建议条（桌面端唯一的「采用」入口）
    expect(visible('workflow-drawer.section', enabled, { runId: 'run-1' })).toEqual([
      { id: 'isolation.write-isolation', module: 'isolation', order: 10 },
      { id: 'gates.verifier-settings', module: 'gates', order: 20 },
      ...m4Extension('race.route-suggestions', 'race', 40),
    ]);
    expect(visible('workflow-drawer.section', enabled, { runId: 'run-1', node: node('review'), nodeId: 'n-review' })).toEqual([
      { id: 'isolation.write-isolation', module: 'isolation', order: 10 },
      { id: 'smdp.independence-target', module: 'smdp', order: 30 },
    ]);
  });

  it('enabledModules 缺某模块：该模块的业务扩展在所有插槽都不出现；全部缺席时 6 个插槽都为空', () => {
    registerAll();
    for (const modules of [M1_MODULE_IDS, MODULE_IDS]) {
      for (const missing of modules) {
        const enabled = modules.filter((id) => id !== missing);
        for (const slot of UI_SLOTS) {
          for (const patch of [{}, { node: node('review') }, { runId: 'run-1' }]) {
            const business = visible(slot, enabled, patch).filter((item) => item.id !== MEMORY_UNASSEMBLED);
            expect(business.some((item) => item.module === missing)).toBe(false);
          }
        }
      }
    }
    for (const slot of UI_SLOTS) expect(visible(slot, [])).toEqual([]);
  });

  it('记忆模块缺席：不注册任何记忆业务扩展，只在设置区出现「记忆模块未装配」；在位时不出现降级提示', () => {
    registerAll();
    const withoutMemory = MODULE_IDS.filter((id) => id !== 'memory');
    for (const slot of UI_SLOTS) {
      const memory = visible(slot, withoutMemory, { runId: 'run-1' }).filter((item) => item.module === 'memory');
      expect(memory).toEqual(slot === 'settings.section' ? [{ id: MEMORY_UNASSEMBLED, module: 'memory', order: 50 }] : []);
      expect(visible(slot, MODULE_IDS, { runId: 'run-1' }).some((item) => item.id === MEMORY_UNASSEMBLED)).toBe(false);
    }
  });

  it('其余谓词：胶囊只在有运行且产出评估时出现；决策卡补充只用于验证失败 / 收割发现项且关联任务卡', () => {
    registerAll();
    const all = M1_MODULE_IDS;
    expect(visible('topbar.capsule', all, { activeRunId: null })).toEqual([]);
    expect(visible('topbar.capsule', all, { smdp: null })).toEqual([]);
    expect(visible('decision-card.section', all, { taskCardId: null })).toEqual([]);
    const otherKind = { decision: { id: 'd-2', kind: 'd4_plan_dispute', rev: 1 } as unknown as DecisionView };
    expect(visible('decision-card.section', all, otherKind)).toEqual([]);
    const harvest = { decision: { id: 'd-3', kind: 'harvest_findings', rev: 1 } as unknown as DecisionView };
    expect(visible('decision-card.section', all, harvest)).toHaveLength(1);
  });
});

describe("第一方模块 · 'workflow-drawer.section' 经宿主渲染 F04 原小节", () => {
  function renderDrawer(target: WorkflowNode) {
    return render(
      <WorkflowNodeDrawer
        node={target}
        drivers={[]}
        devices={[]}
        onChange={vi.fn()}
        onDelete={vi.fn()}
        templateId="wf-1"
        isolation={{ execution: 'sandbox', writeIsolation: 'write_lock' }}
        onIsolationChange={vi.fn()}
        smdp={{ mode: 'lightweight', layers: [], l3AutoDismiss: true }}
        onSmdpChange={vi.fn()}
      />,
    );
  }

  it('模块在位：执行节点出现写入与隔离、验证要求；审阅节点出现评审多样性', async () => {
    registerAll();
    useKernelModulesStore.setState({ status: 'ready', enabledModules: [...MODULE_IDS] });
    const { unmount } = renderDrawer(node('execute'));
    const drawer = screen.getByRole('complementary', { name: '节点属性' });
    expect(await within(drawer).findByRole('radio', { name: '允许在隔离沙箱修改代码' }, LAZY)).toBeTruthy();
    expect(await within(drawer).findByRole('radio', { name: '单写锁' }, LAZY)).toBeTruthy();
    expect(within(drawer).queryByRole('radio', { name: '轻量' })).toBeNull();
    unmount();

    renderDrawer(node('review'));
    const review = screen.getByRole('complementary', { name: '节点属性' });
    expect((await within(review).findByRole('radio', { name: '轻量' }, LAZY)).getAttribute('aria-checked')).toBe('true');
  });

  it('模块缺席（enabledModules 不含 isolation / smdp）：对应小节不出现，席位小节仍由宿主渲染', async () => {
    registerAll();
    useKernelModulesStore.setState({ status: 'ready', enabledModules: ['gates'] });
    renderDrawer(node('review'));
    const drawer = screen.getByRole('complementary', { name: '节点属性' });
    expect(drawer.querySelector('[data-section="seat"]')).not.toBeNull();
    // 等待宿主内其余懒加载内容稳定后再断言缺席
    await within(drawer).findByText('职责提示词');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(drawer).queryByRole('radio', { name: '轻量' })).toBeNull();
    expect(within(drawer).queryByRole('radio', { name: '允许在隔离沙箱修改代码' })).toBeNull();
  });

  it('只读运行态（NodeConfigDrawer 运行中 Codex 执行节点、无任务卡）：写入与隔离、验证要求小节均不渲染；模板编辑态不受影响', async () => {
    registerAll();
    const codex = node('execute', { id: 'codex', slot: 'executor' });
    const isolation = { isolation: { execution: 'sandbox', writeIsolation: 'write_lock' }, onIsolationChange: () => undefined };

    /** 以同一 ctx 挂载该插槽当前可见的全部扩展组件，等懒加载全部完成后返回。 */
    async function mountAll(patch: Record<string, unknown>) {
      const ctx = ctxFor('workflow-drawer.section', MODULE_IDS, { nodeId: 'codex', node: codex, ...isolation, ...patch });
      const extensions = getExtensionsForSlot('workflow-drawer.section', ctx);
      const view = render(
        <div>
          {extensions.map(({ id, Component }) => (
            <div key={id} data-ext={id}>
              <Suspense fallback={<span data-pending="" />}>
                <Component ctx={ctx} />
              </Suspense>
            </div>
          ))}
        </div>,
      );
      await waitFor(() => expect(view.container.querySelector('[data-pending]')).toBeNull(), LAZY);
      const section = (id: string) => view.container.querySelector(`[data-ext="${id}"]`);
      return { unmount: view.unmount, ids: extensions.map(({ id }) => id), section };
    }

    const running = await mountAll({ readOnly: true, runId: 'run-1', card: null });
    expect(running.ids).toEqual(['isolation.write-isolation', 'gates.verifier-settings', 'race.route-suggestions']);
    expect(running.section('isolation.write-isolation')?.innerHTML).toBe('');
    expect(running.section('gates.verifier-settings')?.innerHTML).toBe('');
    expect(screen.queryByRole('radio', { name: '允许在隔离沙箱修改代码' })).toBeNull();
    expect(screen.queryByRole('radio', { name: '单写锁' })).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: '验证要求' })).toBeNull();
    expect(screen.queryByRole('radio', { name: '跳过验证' })).toBeNull();
    running.unmount();

    const editing = await mountAll({ readOnly: false, runId: null, card: null });
    expect(editing.ids).toEqual(['isolation.write-isolation', 'gates.verifier-settings']);
    expect(screen.getByRole('radio', { name: '允许在隔离沙箱修改代码' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: '单写锁' })).toBeTruthy();
    expect(screen.getByRole('radiogroup', { name: '验证要求' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: '跳过验证' })).toBeTruthy();
  });
});

describe('装配入口 · registerModules', () => {
  it('副作用导入即异步装配：完成后全部模块的扩展均已注册；重复调用返回同一次装配', async () => {
    const entry = await import('./index');
    const first = entry.registerModules();
    expect(entry.registerModules()).toBe(first);
    await first;
    const total = (enabled: readonly string[]) => UI_SLOTS.reduce((sum, slot) => sum + visible(slot, enabled).length, 0);
    // M1 五模块 7 个扩展 + 记忆模块缺席时的降级提示 1 个
    expect(total(M1_MODULE_IDS)).toBe(8);
    // 12（M1 + 手机远程）+ 合入队列 1 + 证据报告 2 + 竞速 2（路由建议条需运行中，默认 ctx 不出现）+ 记忆 2
    expect(total(MODULE_IDS)).toBe(19);
  });
});
