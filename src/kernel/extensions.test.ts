/**
 * M0-F01b · 扩展插槽注册表单元测试 + eslint 模块边界实测（真实 eslint.config.js，new ESLint() + lintText）。
 */
import { act, cleanup, render } from '@testing-library/react';
import { ESLint } from 'eslint';
import {
  createElement,
  Fragment,
  useEffect,
  type ComponentType,
  type ReactElement,
} from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  UI_SLOTS,
  clearUiExtensionsForTest,
  getExtensionsForSlot,
  isUiSlot,
  registerUiExtension,
  unregisterUiExtension,
  useSlot,
  type UiExtension,
  type UiExtensionProps,
  type UiSlot,
  type UiSlotContext,
} from './extensions';

// ── 测试辅助 ──────────────────────────────────────────────────────────────────

const EMPTY_CTX: UiSlotContext = Object.freeze({});

interface RoleCtx {
  readonly role: 'admin' | 'viewer';
}

function Noop(): null {
  return null;
}

function labelled<C extends UiSlotContext = UiSlotContext>(
  text: string,
): ComponentType<UiExtensionProps<C>> {
  function Labelled(): ReactElement {
    return createElement('span', null, text);
  }
  return Labelled;
}

function ext(
  id: string,
  slot: UiSlot,
  order: number,
  overrides: Partial<UiExtension> = {},
): UiExtension {
  return { id, module: 'test', slot, order, Component: Noop, ...overrides };
}

function ids<C extends UiSlotContext>(list: readonly UiExtension<C>[]): string[] {
  return list.map((extension) => extension.id);
}

function visible(slot: UiSlot, ctx: UiSlotContext = EMPTY_CTX): string[] {
  return ids(getExtensionsForSlot(slot, ctx));
}

/** 记录每个插槽 useSlot 返回的快照引用（相邻相同引用合并，兼容 StrictMode 下 effect 重放）。 */
function createSnapshotLog() {
  const log = new Map<UiSlot, (readonly UiExtension[])[]>();
  const onSnapshot = (slot: UiSlot, extensions: readonly UiExtension[]): void => {
    const entries = log.get(slot) ?? [];
    if (entries[entries.length - 1] !== extensions) entries.push(extensions);
    log.set(slot, entries);
  };
  const of = (slot: UiSlot): (readonly UiExtension[])[] => log.get(slot) ?? [];
  return { onSnapshot, of };
}

interface SlotHostProps {
  readonly slot: UiSlot;
  readonly ctx: UiSlotContext;
  readonly onSnapshot: (slot: UiSlot, extensions: readonly UiExtension[]) => void;
}

function SlotHost({ slot, ctx, onSnapshot }: SlotHostProps): ReactElement {
  const extensions = useSlot(slot, ctx);
  useEffect(() => {
    onSnapshot(slot, extensions);
  }, [slot, extensions, onSnapshot]);
  return createElement(
    'section',
    { 'data-slot': slot },
    extensions.map(({ id, Component }) => createElement(Component, { key: id, ctx })),
  );
}

function slotText(container: HTMLElement, slot: UiSlot): string | null {
  return container.querySelector(`[data-slot="${slot}"]`)?.textContent ?? null;
}

beforeEach(() => {
  cleanup();
  clearUiExtensionsForTest();
});

afterEach(() => {
  cleanup();
  clearUiExtensionsForTest();
});

// ── 注册表语义 ────────────────────────────────────────────────────────────────

describe('UI_SLOTS / isUiSlot', () => {
  it('包含全部 6 个标准插槽且 isUiSlot 校验正确', () => {
    expect([...UI_SLOTS]).toEqual([
      'decision-card.section',
      'nodes-modal.tab',
      'topbar.capsule',
      'merge-review.panel',
      'workflow-drawer.section',
      'settings.section',
    ]);
    expect(new Set(UI_SLOTS).size).toBe(6);
    for (const slot of UI_SLOTS) expect(isUiSlot(slot), slot).toBe(true);

    const invalid: unknown[] = [
      '',
      'topbar',
      'TOPBAR.CAPSULE',
      ' topbar.capsule',
      'topbar.capsule ',
      'unknown.slot',
      42,
      null,
      undefined,
      {},
      ['topbar.capsule'],
    ];
    for (const value of invalid) expect(isUiSlot(value), String(value)).toBe(false);
  });
});

describe('registerUiExtension 排序', () => {
  it('order 升序，同 order 按注册先后稳定排序，插槽之间互不影响', () => {
    registerUiExtension(ext('c', 'topbar.capsule', 20));
    registerUiExtension(ext('a', 'topbar.capsule', 10));
    registerUiExtension(ext('b', 'topbar.capsule', 10));
    registerUiExtension(ext('half', 'topbar.capsule', 10.5));
    registerUiExtension(ext('neg', 'topbar.capsule', -5));
    registerUiExtension(ext('other', 'settings.section', 0));

    expect(visible('topbar.capsule')).toEqual(['neg', 'a', 'b', 'half', 'c']);
    expect(visible('settings.section')).toEqual(['other']);
    expect(visible('nodes-modal.tab')).toEqual([]);
  });

  it('注销后再注册视为新注册，排到同 order 末尾', () => {
    const disposeA = registerUiExtension(ext('a', 'topbar.capsule', 10));
    registerUiExtension(ext('b', 'topbar.capsule', 10));
    registerUiExtension(ext('c', 'topbar.capsule', 10));
    expect(visible('topbar.capsule')).toEqual(['a', 'b', 'c']);

    disposeA();
    registerUiExtension(ext('a', 'topbar.capsule', 10));
    expect(visible('topbar.capsule')).toEqual(['b', 'c', 'a']);

    expect(unregisterUiExtension('b')).toBe(true);
    registerUiExtension(ext('b', 'topbar.capsule', 10));
    expect(visible('topbar.capsule')).toEqual(['c', 'a', 'b']);
  });

  it('入库时浅拷贝并冻结：调用方事后改动原对象不影响注册表', () => {
    const source = { id: 'copy', module: 'test', slot: 'topbar.capsule' as UiSlot, order: 1, Component: Noop };
    registerUiExtension(source);
    source.id = 'mutated';
    source.order = 99;

    const [stored] = getExtensionsForSlot('topbar.capsule', EMPTY_CTX);
    expect(stored).not.toBe(source);
    expect(stored?.id).toBe('copy');
    expect(stored?.order).toBe(1);
    expect(Object.isFrozen(stored)).toBe(true);
  });
});

describe('registerUiExtension 参数校验', () => {
  it('非法参数与重复 id 显式抛错，且不破坏既有注册', () => {
    const original = labelled('original');
    registerUiExtension(ext('keep', 'topbar.capsule', 1, { Component: original }));

    expect(() => registerUiExtension(ext('', 'topbar.capsule', 0))).toThrow(/id 必须是非空字符串/);
    expect(() => registerUiExtension(ext('   ', 'topbar.capsule', 0))).toThrow(/id 必须是非空字符串/);
    expect(() => registerUiExtension(ext('bad.module', 'topbar.capsule', 0, { module: '' }))).toThrow(
      /module 必须是非空字符串/,
    );
    expect(() => registerUiExtension(ext('bad.module', 'topbar.capsule', 0, { module: '  ' }))).toThrow(
      /module 必须是非空字符串/,
    );
    expect(() => registerUiExtension(ext('bad.slot', 'unknown.slot' as string as UiSlot, 0))).toThrow(
      /未知插槽/,
    );
    for (const order of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => registerUiExtension(ext('bad.order', 'topbar.capsule', order)), String(order)).toThrow(
        /order 必须是有限数值/,
      );
    }
    expect(() =>
      registerUiExtension(ext('keep', 'settings.section', 0, { module: 'intruder' })),
    ).toThrow(/重复的扩展 id/);
    expect(() => registerUiExtension(ext('keep', 'topbar.capsule', 1))).toThrow(/重复的扩展 id/);

    expect(visible('topbar.capsule')).toEqual(['keep']);
    expect(visible('settings.section')).toEqual([]);
    const [kept] = getExtensionsForSlot('topbar.capsule', EMPTY_CTX);
    expect(kept?.module).toBe('test');
    expect(kept?.Component).toBe(original);

    // 失败的注册不占用 id：修正参数后可正常注册
    registerUiExtension(ext('bad.order', 'topbar.capsule', 2));
    expect(visible('topbar.capsule')).toEqual(['keep', 'bad.order']);
  });
});

describe('注销', () => {
  it('注销函数幂等，且旧注销函数不会误删注销后重新注册的同 id 扩展', () => {
    const dispose = registerUiExtension(ext('x', 'topbar.capsule', 1));
    dispose();
    dispose();
    expect(visible('topbar.capsule')).toEqual([]);

    const disposeNew = registerUiExtension(ext('x', 'topbar.capsule', 2, { module: 'second' }));
    dispose();
    expect(visible('topbar.capsule')).toEqual(['x']);
    expect(getExtensionsForSlot('topbar.capsule', EMPTY_CTX)[0]?.module).toBe('second');

    disposeNew();
    disposeNew();
    expect(visible('topbar.capsule')).toEqual([]);
  });

  it('unregisterUiExtension 返回准确布尔值，且与旧注销函数互不误伤', () => {
    expect(unregisterUiExtension('missing')).toBe(false);

    const staleDispose = registerUiExtension(ext('y', 'settings.section', 0));
    expect(unregisterUiExtension('y')).toBe(true);
    expect(unregisterUiExtension('y')).toBe(false);

    registerUiExtension(ext('y', 'settings.section', 0, { module: 'again' }));
    staleDispose();
    expect(visible('settings.section')).toEqual(['y']);
    expect(unregisterUiExtension('y')).toBe(true);
    expect(visible('settings.section')).toEqual([]);
  });
});

describe('when 过滤', () => {
  it('以每次读取传入的 ctx 动态过滤可见扩展，不改变注册表', () => {
    const seen: RoleCtx[] = [];
    registerUiExtension<RoleCtx>({
      id: 'admin-only',
      module: 'test',
      slot: 'settings.section',
      order: 1,
      when: (ctx) => {
        seen.push(ctx);
        return ctx.role === 'admin';
      },
      Component: Noop,
    });
    registerUiExtension<RoleCtx>({
      id: 'always',
      module: 'test',
      slot: 'settings.section',
      order: 2,
      Component: Noop,
    });
    registerUiExtension<RoleCtx>({
      id: 'viewer-only',
      module: 'test',
      slot: 'settings.section',
      order: 0,
      when: (ctx) => ctx.role === 'viewer',
      Component: Noop,
    });

    const viewer: RoleCtx = { role: 'viewer' };
    const admin: RoleCtx = { role: 'admin' };
    expect(ids(getExtensionsForSlot<RoleCtx>('settings.section', viewer))).toEqual([
      'viewer-only',
      'always',
    ]);
    expect(ids(getExtensionsForSlot<RoleCtx>('settings.section', admin))).toEqual([
      'admin-only',
      'always',
    ]);
    expect(ids(getExtensionsForSlot<RoleCtx>('settings.section', viewer))).toEqual([
      'viewer-only',
      'always',
    ]);
    expect(seen).toEqual([viewer, admin, viewer]);
    expect(seen[1]).toBe(admin);
  });
});

// ── useSlot（React 挂载） ─────────────────────────────────────────────────────

describe('useSlot', () => {
  it('动态注册 / 注销触发所在插槽重渲染，未变动插槽的快照引用保持 Object.is 稳定', () => {
    const log = createSnapshotLog();
    registerUiExtension(ext('topbar.a', 'topbar.capsule', 10, { Component: labelled('A') }));
    registerUiExtension(ext('settings.s', 'settings.section', 0, { Component: labelled('S') }));

    const { container } = render(
      createElement(
        Fragment,
        null,
        createElement(SlotHost, { slot: 'topbar.capsule', ctx: EMPTY_CTX, onSnapshot: log.onSnapshot }),
        createElement(SlotHost, { slot: 'settings.section', ctx: EMPTY_CTX, onSnapshot: log.onSnapshot }),
      ),
    );
    expect(slotText(container, 'topbar.capsule')).toBe('A');
    expect(slotText(container, 'settings.section')).toBe('S');
    expect(log.of('settings.section')).toHaveLength(1);
    const settingsSnapshot = log.of('settings.section')[0];

    let disposeB: () => void = () => undefined;
    act(() => {
      disposeB = registerUiExtension(ext('topbar.b', 'topbar.capsule', 5, { Component: labelled('B') }));
    });
    expect(slotText(container, 'topbar.capsule')).toBe('BA');

    act(() => {
      registerUiExtension(ext('topbar.c', 'topbar.capsule', 5, { Component: labelled('C') }));
    });
    expect(slotText(container, 'topbar.capsule')).toBe('BCA');

    act(() => {
      disposeB();
    });
    expect(slotText(container, 'topbar.capsule')).toBe('CA');

    act(() => {
      expect(unregisterUiExtension('topbar.a')).toBe(true);
    });
    expect(slotText(container, 'topbar.capsule')).toBe('C');

    // 被改动插槽：每次变更都换新快照引用
    const topbarSnapshots = log.of('topbar.capsule');
    expect(topbarSnapshots.map((snapshot) => ids(snapshot))).toEqual([
      ['topbar.a'],
      ['topbar.b', 'topbar.a'],
      ['topbar.b', 'topbar.c', 'topbar.a'],
      ['topbar.c', 'topbar.a'],
      ['topbar.c'],
    ]);
    expect(new Set(topbarSnapshots).size).toBe(topbarSnapshots.length);

    // 未变动插槽：快照引用自始至终 Object.is 稳定
    const settingsSnapshots = log.of('settings.section');
    expect(settingsSnapshots).toHaveLength(1);
    expect(Object.is(settingsSnapshots[0], settingsSnapshot)).toBe(true);
    expect(slotText(container, 'settings.section')).toBe('S');
  });

  it('宿主传入新的 ctx 时 when 重新求值；同一 ctx 引用不产生新快照', () => {
    const log = createSnapshotLog();
    registerUiExtension<RoleCtx>({
      id: 'settings.admin',
      module: 'test',
      slot: 'settings.section',
      order: 1,
      when: (ctx) => ctx.role === 'admin',
      Component: labelled<RoleCtx>('Admin'),
    });
    registerUiExtension<RoleCtx>({
      id: 'settings.all',
      module: 'test',
      slot: 'settings.section',
      order: 2,
      Component: labelled<RoleCtx>('All'),
    });

    const viewer: RoleCtx = { role: 'viewer' };
    const admin: RoleCtx = { role: 'admin' };
    const host = (ctx: RoleCtx): ReactElement =>
      createElement(SlotHost, { slot: 'settings.section', ctx, onSnapshot: log.onSnapshot });

    const { container, rerender } = render(host(viewer));
    expect(slotText(container, 'settings.section')).toBe('All');

    rerender(host(admin));
    expect(slotText(container, 'settings.section')).toBe('AdminAll');

    rerender(host(admin));
    expect(slotText(container, 'settings.section')).toBe('AdminAll');
    expect(log.of('settings.section')).toHaveLength(2);
  });
});

// ── eslint.config.js 边界规则实测 ─────────────────────────────────────────────

const ESLINT_TIMEOUT_MS = 30_000;
const MODULE_RULE = 'kordox/module-boundaries';
const IPC_RULE = 'no-restricted-imports';

describe('eslint.config.js 边界规则（new ESLint() + lintText）', () => {
  let eslint: ESLint;

  beforeAll(async () => {
    eslint = new ESLint();
    // 预热：加载 flat config 与插件，避免首个用例冷启动超时
    await eslint.calculateConfigForFile('src/main.tsx');
  }, ESLINT_TIMEOUT_MS);

  /** 返回命中的边界规则 ID（按报告顺序）；同时确认文件未被忽略、没有解析错误。 */
  async function boundaryHits(filePath: string, code: string): Promise<string[]> {
    expect(await eslint.isPathIgnored(filePath), filePath).toBe(false);
    const [result] = await eslint.lintText(code, { filePath });
    if (result === undefined) throw new Error(`lintText 未返回结果：${filePath}`);
    const fatal = result.messages.filter((message) => message.fatal === true);
    expect(fatal, `${filePath}\n${code}`).toEqual([]);
    return result.messages
      .map((message) => message.ruleId)
      .filter((ruleId): ruleId is string => ruleId === MODULE_RULE || ruleId === IPC_RULE);
  }

  it(
    'IPC 边界保留：宿主组件直连 Tauri API 或 ipc/mock 报错，src/ipc/client.ts 放行',
    async () => {
      const foo = 'src/components/Foo.tsx';
      expect(
        await boundaryHits(foo, "import { invoke } from '@tauri-apps/api/core';\nexport const call = invoke;\n"),
      ).toEqual([IPC_RULE]);
      expect(
        await boundaryHits(foo, "import { listen } from '@tauri-apps/api/event';\nexport const on = listen;\n"),
      ).toEqual([IPC_RULE]);
      expect(await boundaryHits(foo, "import '../ipc/mock';\n")).toEqual([IPC_RULE]);
      expect(
        await boundaryHits(
          'src/ipc/client.ts',
          "import { invoke } from '@tauri-apps/api/core';\nimport './mock';\nexport const call = invoke;\nexport const loadMock = () => import('./mock');\n",
        ),
      ).toEqual([]);
    },
    ESLINT_TIMEOUT_MS,
  );

  it(
    '两条边界规则并存，模块边界不覆盖 no-restricted-imports',
    async () => {
      expect(
        await boundaryHits(
          'src/components/Foo.tsx',
          "import '../modules';\nimport { invoke } from '@tauri-apps/api/core';\nexport const call = invoke;\n",
        ),
      ).toEqual([MODULE_RULE, IPC_RULE]);
    },
    ESLINT_TIMEOUT_MS,
  );

  it(
    '规则 A：宿主代码不得引用 src/modules/**，src/main.tsx 的装配入口放行',
    async () => {
      const rejected = [
        "import '../modules';\n",
        "import { registerModules } from '../modules';\nexport const boot = registerModules;\n",
        "import '../modules/demo';\n",
        "export const load = () => import('../modules');\n",
        "export * from '../modules/demo/panel';\n",
        "export { registerModules } from '@/modules';\n",
        "import 'src/modules/demo';\n",
      ];
      for (const code of rejected) {
        expect(await boundaryHits('src/components/Foo.tsx', code), code).toEqual([MODULE_RULE]);
      }
      expect(await boundaryHits('src/kernel/registry.ts', "import '../modules/demo';\n")).toEqual([
        MODULE_RULE,
      ]);

      expect(await boundaryHits('src/main.tsx', "import './lib/theme';\nimport './modules';\n")).toEqual([]);
      expect(await boundaryHits('src/main.tsx', "import './modules/index';\n")).toEqual([]);
      // src/main.tsx 也只能经装配入口，不得直接引用模块内部
      expect(await boundaryHits('src/main.tsx', "import './modules/demo/panel';\n")).toEqual([MODULE_RULE]);
    },
    ESLINT_TIMEOUT_MS,
  );

  it(
    '规则 B：模块之间不得互相引用、不得反向引用装配入口；kernel 与模块内引用放行',
    async () => {
      const comp = 'src/modules/a/Comp.tsx';
      const rejected = [
        "import '../b/util';\n",
        "import '..';\n",
        "import '../';\n",
        "import '../index';\n",
        "export * from '../b';\n",
        "export const load = () => import('../b/panel');\n",
        "import '@/modules/b/util';\n",
        "import '@/modules';\n",
      ];
      for (const code of rejected) {
        expect(await boundaryHits(comp, code), code).toEqual([MODULE_RULE]);
      }
      expect(await boundaryHits('src/modules/a/deep/nested.ts', "import '../../b';\n")).toEqual([
        MODULE_RULE,
      ]);

      const allowed = [
        "import { registerUiExtension } from '../../kernel/extensions';\nexport const register = registerUiExtension;\n",
        "import './helper';\n",
        "import '../a/helper';\n",
        "import '@/modules/a/helper';\n",
        "import '@/kernel/extensions';\n",
      ];
      for (const code of allowed) {
        expect(await boundaryHits(comp, code), code).toEqual([]);
      }
      expect(
        await boundaryHits('src/modules/index.ts', "import './a';\nimport './b/register';\nexport * from './a';\n"),
      ).toEqual([]);
    },
    ESLINT_TIMEOUT_MS,
  );
});
