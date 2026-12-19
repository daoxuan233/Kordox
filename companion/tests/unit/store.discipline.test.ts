// 状态与框架纪律（AP-4 / AP-5）：
// - useStore 经 @testing-library/preact 真渲染：只返回普通值（无 Signal brand），store 变更触发重渲染；
// - store 对外只有 {get, set, update}，不泄露 Signal；store.ts 模块只导出 createStore / useStore；
// - 源码导入纪律（TypeScript AST）：@preact/signals 只在 src/app/store.ts，preact / preact/* 只在 src/ui/runtime.ts，
//   全仓不得出现 react / react-dom / zustand / @tauri-apps/* / relay；生产代码不得依赖 tests，
//   fixtures 只允许经唯一的演示数据适配点 src/app/demo.ts 引用；十二个交互屏只经路由表 lazy() 动态加载；
// - 禁用 API：useActionState、useOptimistic、<form action>、onChange、use()；
// - fixtures/** 不声明线类型（无 export interface / export type）；tests/unit/** 无跳过、待办或独占用例，且不少于 9 个文件。

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, cleanup, render } from '@testing-library/preact';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import * as storeModule from '../../src/app/store';
import { createStore, useStore, type Store } from '../../src/app/store';
import { parseHash, routeStore, ROUTES, startRouter, titleFor } from '../../src/app/router';
import { h, type VNode } from '../../src/ui/runtime';

const COMPANION = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SIGNAL_BRAND = Symbol.for('preact-signals');

function isSignalLike(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as { brand?: unknown }).brand === SIGNAL_BRAND;
}

function walk(dir: string, accept: (file: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path, accept));
    else if (entry.isFile() && accept(path)) out.push(path);
  }
  return out.sort();
}

const isTs = (file: string): boolean => /\.tsx?$/.test(file);
const rel = (file: string): string => relative(COMPANION, file).split(sep).join('/');

function parse(file: string): ts.SourceFile {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true, kind);
}

function forEachNode(source: ts.SourceFile, visit: (node: ts.Node) => void): void {
  const walkNode = (node: ts.Node): void => {
    visit(node);
    ts.forEachChild(node, walkNode);
  };
  walkNode(source);
}

/** import / export-from / 动态 import() / require() 的模块说明符。 */
function moduleSpecifiers(source: ts.SourceFile): string[] {
  const specifiers: string[] = [];
  forEachNode(source, (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      if (ts.isStringLiteral(node.moduleSpecifier)) specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0])) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (isDynamicImport || isRequire) specifiers.push(node.arguments[0].text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      const literal = node.argument.literal;
      if (ts.isStringLiteral(literal)) specifiers.push(literal.text);
    }
  });
  return specifiers;
}

const SRC_FILES = walk(join(COMPANION, 'src'), isTs);
/** src/** 中唯一允许引用 fixtures/** 的演示数据适配点。 */
const DEMO_ADAPTER = 'src/app/demo.ts';
/** 十二个交互屏的路由表（唯一以动态 import() 引用屏模块的文件）。 */
const SCREEN_REGISTRY = 'src/components/screens/index.ts';
/** tests/unit/** 的测试文件数下限（含 screens.test.tsx）。 */
const MIN_TEST_FILES = 9;

afterEach(() => cleanup());

describe('useStore renders plain values', () => {
  it('re-renders on store updates and never hands a Signal to the component', () => {
    const counter = createStore({ count: 1, label: 'demo' });
    const seen: unknown[] = [];
    function Counter(): VNode {
      const count = useStore(counter, (state) => state.count);
      const label = useStore(counter, (state) => state.label);
      seen.push(count, label);
      return h('output', null, `${label}:${count}`);
    }
    const { container } = render(h(Counter, null));
    expect(container.textContent).toBe('demo:1');
    act(() => counter.update((state) => ({ ...state, count: state.count + 1 })));
    expect(container.textContent).toBe('demo:2');
    act(() => counter.set({ count: 5, label: 'next' }));
    expect(container.textContent).toBe('next:5');
    expect(seen.length).toBeGreaterThanOrEqual(6);
    for (const value of seen) {
      expect(isSignalLike(value)).toBe(false);
      expect(['number', 'string']).toContain(typeof value);
    }
  });

  it('does not re-render when an unrelated slice changes', () => {
    const store = createStore({ a: 1, b: 1 });
    let renders = 0;
    function OnlyA(): VNode {
      renders += 1;
      return h('span', null, String(useStore(store, (state) => state.a)));
    }
    const { container } = render(h(OnlyA, null));
    const before = renders;
    act(() => store.update((state) => ({ ...state, b: state.b + 1 })));
    expect(renders).toBe(before);
    act(() => store.update((state) => ({ ...state, a: 7 })));
    expect(container.textContent).toBe('7');
  });

  it('rejects objects that were not created by createStore', () => {
    const fake: Store<number> = { get: () => 1, set: () => undefined, update: () => undefined };
    function Bad(): VNode {
      return h('span', null, String(useStore(fake, (value) => value)));
    }
    expect(() => render(h(Bad, null))).toThrow('createStore');
  });

  it('drives the hash router through the same store API', () => {
    const listeners = new Set<() => void>();
    const win = {
      location: { hash: '#/inbox?from=push' },
      addEventListener: (_type: 'hashchange', listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: 'hashchange', listener: () => void) => listeners.delete(listener),
    };
    const stop = startRouter(win, routeStore);
    function Title(): VNode {
      return h('h1', null, titleFor(useStore(routeStore, (state) => state.route)));
    }
    const { container } = render(h(Title, null));
    expect(container.textContent).toBe('收件箱');
    win.location.hash = '#/settings';
    act(() => listeners.forEach((listener) => listener()));
    expect(container.textContent).toBe('设置');
    stop();
    expect(listeners.size).toBe(0);
    expect(parseHash('#/no-such-screen')).toBe('today');
    // M4-M01：十二屏之外追加 race（赛马战绩）与 memory（记忆沉淀）；parseHash 只取路由段。
    expect(ROUTES).toHaveLength(14);
    expect(parseHash('#/race?run=run-1')).toBe('race');
    expect(parseHash('#/memory')).toBe('memory');
  });
});

describe('store surface', () => {
  it('exposes only get / set / update on a frozen object without Signals', () => {
    const store = createStore({ n: 1 });
    expect(Object.keys(store).sort()).toEqual(['get', 'set', 'update']);
    expect(Object.isFrozen(store)).toBe(true);
    for (const member of Object.values(store)) expect(isSignalLike(member)).toBe(false);
    expect(isSignalLike(store.get())).toBe(false);
    store.set({ n: 2 });
    expect(store.get()).toEqual({ n: 2 });
  });

  it('exports only createStore and useStore at runtime', () => {
    expect(Object.keys(storeModule).sort()).toEqual(['createStore', 'useStore']);
    for (const value of Object.values(storeModule)) expect(isSignalLike(value)).toBe(false);
  });
});

describe('import discipline (TypeScript AST over src/**)', () => {
  const imports = SRC_FILES.map((file) => ({ file: rel(file), specifiers: moduleSpecifiers(parse(file)) }));
  const importersOf = (match: (specifier: string) => boolean): string[] =>
    imports.filter((entry) => entry.specifiers.some(match)).map((entry) => entry.file);

  it('scans a non-trivial tree', () => {
    expect(SRC_FILES.length).toBeGreaterThan(40);
    expect(imports.some((entry) => entry.file === 'src/app/store.ts')).toBe(true);
  });

  it('confines @preact/signals to src/app/store.ts', () => {
    expect(importersOf((s) => s === '@preact/signals' || s.startsWith('@preact/signals-'))).toEqual([
      'src/app/store.ts',
    ]);
  });

  it('confines preact and preact/* to src/ui/runtime.ts', () => {
    expect(importersOf((s) => s === 'preact' || s.startsWith('preact/'))).toEqual(['src/ui/runtime.ts']);
    const store = imports.find((entry) => entry.file === 'src/app/store.ts');
    expect(store?.specifiers).toEqual(['@preact/signals']);
  });

  it('never imports React, Zustand, Tauri or the relay package', () => {
    const banned = (s: string): boolean =>
      /^(?:react|react-dom|zustand)(?:\/|$)/.test(s) || s.startsWith('@tauri-apps/') || /(?:^|\/)relay(?:\/|$)/.test(s);
    expect(importersOf(banned)).toEqual([]);
  });

  it('lets only the src/app/demo.ts adapter reach fixtures and never imports tests', () => {
    // 唯一例外：演示数据适配点 src/app/demo.ts；其余 src/** 一律不得引用 fixtures/ 或 tests/（含动态 import）。
    expect(importersOf((s) => /(?:^|\/)fixtures(?:\/|$)/.test(s))).toEqual([DEMO_ADAPTER]);
    expect(importersOf((s) => /(?:^|\/)tests(?:\/|$)/.test(s))).toEqual([]);
    const demo = imports.find((entry) => entry.file === DEMO_ADAPTER);
    expect(demo?.specifiers.length ?? 0).toBeGreaterThan(0);
    for (const specifier of demo?.specifiers ?? []) expect(specifier).toMatch(/^\.\.\/\.\.\/fixtures\/demo-[a-z]+$/);
  });

  it('loads every interactive screen lazily from src/components/screens', () => {
    // M4-M01：十四个交互屏（十二屏 + M11Race / M12Memory）。
    const screens = imports.filter((entry) => entry.file.startsWith('src/components/screens/M'));
    expect(screens.map((entry) => entry.file.replace(/^.*\//, ''))).toHaveLength(14);
    const registry = parse(join(COMPANION, 'src', 'components', 'screens', 'index.ts'));
    const dynamic: string[] = [];
    forEachNode(registry, (node) => {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const [first] = node.arguments;
        if (first && ts.isStringLiteralLike(first)) dynamic.push(first.text);
      }
    });
    expect(dynamic).toHaveLength(14);
    expect(new Set(dynamic).size).toBe(14);
    // 屏模块只经 lazy() 动态加载：除路由表外没有任何源文件引用它们（相对路径解析后比对）。
    const screenModule = /^src\/components\/screens\/M(?:\d+|C)[A-Za-z]+$/;
    const referrers = imports
      .filter((entry) => entry.file !== SCREEN_REGISTRY)
      .filter((entry) =>
        entry.specifiers.some(
          (s) => s.startsWith('.') && screenModule.test(posix.join(posix.dirname(entry.file), s).replace(/\.tsx?$/, '')),
        ),
      )
      .map((entry) => entry.file);
    expect(referrers).toEqual([]);
  });

  it('keeps bindings type-only', () => {
    for (const entry of imports.filter((item) => item.file.startsWith('src/') && !item.file.startsWith('src/ccp/bindings/'))) {
      const source = parse(join(COMPANION, entry.file));
      forEachNode(source, (node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          if (node.moduleSpecifier.text.includes('/bindings/')) {
            const typeOnly =
              node.importClause?.isTypeOnly === true ||
              (node.importClause?.namedBindings !== undefined &&
                ts.isNamedImports(node.importClause.namedBindings) &&
                node.importClause.name === undefined &&
                node.importClause.namedBindings.elements.every((element) => element.isTypeOnly));
            expect(typeOnly, `${entry.file}: ${node.moduleSpecifier.text}`).toBe(true);
          }
        }
      });
    }
  });
});

describe('forbidden React-19-only and form APIs', () => {
  const BANNED_IDENTIFIERS = new Set(['useActionState', 'useOptimistic', 'useFormStatus']);

  it('src/** uses none of them', () => {
    const hits: string[] = [];
    for (const file of SRC_FILES) {
      const source = parse(file);
      forEachNode(source, (node) => {
        if (ts.isIdentifier(node) && BANNED_IDENTIFIERS.has(node.text)) hits.push(`${rel(file)}: ${node.text}`);
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'use') {
          hits.push(`${rel(file)}: use()`);
        }
        if (ts.isJsxAttribute(node)) {
          const name = node.name.getText(source);
          if (name === 'onChange') hits.push(`${rel(file)}: onChange`);
          const element = node.parent.parent;
          if (
            (name === 'action' || name === 'formAction') &&
            (ts.isJsxOpeningElement(element) || ts.isJsxSelfClosingElement(element)) &&
            ['form', 'button', 'input'].includes(element.tagName.getText(source))
          ) {
            hits.push(`${rel(file)}: <${element.tagName.getText(source)} ${name}>`);
          }
        }
      });
    }
    expect(hits).toEqual([]);
  });

  it('the detector itself catches each banned construct', () => {
    const sample = ts.createSourceFile(
      'sample.tsx',
      'const a = useOptimistic(1); const b = use(p); const c = <form action={f} onChange={g} />;',
      ts.ScriptTarget.ES2022,
      true,
      ts.ScriptKind.TSX,
    );
    const found: string[] = [];
    forEachNode(sample, (node) => {
      if (ts.isIdentifier(node) && BANNED_IDENTIFIERS.has(node.text)) found.push(node.text);
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'use') found.push('use');
      if (ts.isJsxAttribute(node)) found.push(node.name.getText(sample));
    });
    expect(found).toEqual(['useOptimistic', 'use', 'action', 'onChange']);
  });
});

describe('fixtures and tests hygiene', () => {
  it('fixtures/** declares no exported interfaces or type aliases', () => {
    const files = walk(join(COMPANION, 'fixtures'), isTs);
    expect(files.length).toBeGreaterThan(0);
    const hits: string[] = [];
    for (const file of files) {
      for (const statement of parse(file).statements) {
        const exported = ts.canHaveModifiers(statement)
          ? (ts.getModifiers(statement) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
          : false;
        if (exported && (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement))) {
          hits.push(`${rel(file)}: ${statement.name.text}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it('tests/unit/** contains no skipped, pending or exclusive cases', () => {
    // 名称按片段拼接，避免本文件自身成为文本扫描的命中项。
    const modifiers = new Set([['sk', 'ip'], ['sk', 'ipIf'], ['run', 'If'], ['to', 'do'], ['on', 'ly']].map((p) => p.join('')));
    const runners = new Set(['it', 'test', 'describe', 'suite', 'bench']);
    const prefixed = new Set(['x', 'f'].flatMap((prefix) => ['it', 'test', 'describe'].map((name) => prefix + name)));
    const files = walk(join(COMPANION, 'tests', 'unit'), isTs);
    expect(files.length).toBeGreaterThanOrEqual(MIN_TEST_FILES);
    expect(files.some((file) => rel(file) === 'tests/unit/screens.test.tsx')).toBe(true);
    const hits: string[] = [];
    for (const file of files) {
      const source = parse(file);
      forEachNode(source, (node) => {
        if (ts.isPropertyAccessExpression(node) && modifiers.has(node.name.text)) {
          let root: ts.Expression = node.expression;
          while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root)) root = root.expression;
          if (ts.isIdentifier(root) && runners.has(root.text)) hits.push(`${rel(file)}: ${node.getText(source)}`);
        }
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && prefixed.has(node.expression.text)) {
          hits.push(`${rel(file)}: ${node.expression.text}()`);
        }
      });
    }
    expect(hits).toEqual([]);
  });
});
