// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const src = resolve('src');
const pathInSrc = (file: string): string => relative(src, file).replaceAll('\\', '/');
const forbidden = (file: string): boolean => /^components\/(board|canvas)(\/|$)/.test(pathInSrc(file));

function references(file: string, productionOnly: boolean): string[] {
  const ast = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const deps: string[] = [];
  const collect = (specifier: ts.Node | undefined): void => {
    if (specifier && ts.isStringLiteralLike(specifier) && specifier.text.startsWith('.')) {
      deps.push(resolve(dirname(file), specifier.text));
    }
  };
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      if (!productionOnly || !node.importClause?.isTypeOnly) collect(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node)) {
      if (!productionOnly || !node.isTypeOnly) collect(node.moduleSpecifier);
    } else if (!productionOnly && ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      collect(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return deps;
}

function walk(file: string, visited: Set<string>): void {
  if (visited.has(file)) return;
  visited.add(file);
  for (const imported of references(file, true)) {
    const resolved = [imported, `${imported}.ts`, `${imported}.tsx`, resolve(imported, 'index.ts'), resolve(imported, 'index.tsx')]
      .find((candidate) => /\.tsx?$/.test(candidate) && statSync(candidate, { throwIfNoEntry: false })?.isFile());
    if (resolved) walk(resolved, visited);
  }
}

it('FA-13: board and canvas are absent from the eager entry graph and state/slot references', () => {
  const entry = new Set<string>();
  walk(resolve(src, 'main.tsx'), entry);
  expect([...entry].map(pathInSrc)).toContain('components/layout/DrawerSlot.tsx');
  expect([...entry].filter(forbidden).map(pathInSrc)).toEqual([]);
  const state = resolve(src, 'state');
  const constrained = readdirSync(state, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file)).map((file) => resolve(state, file));
  constrained.push(resolve(src, 'components/layout/DrawerSlot.tsx'));
  expect(constrained.flatMap((file) => references(file, false).filter(forbidden).map(pathInSrc))).toEqual([]);
});

it('FA-13: cross-device panels, the add-device wizard and their state stay out of the eager entry graph', () => {
  const entry = new Set<string>();
  walk(resolve(src, 'main.tsx'), entry);
  const eager = [...entry].map(pathInSrc);
  // M1-F01：NodesModal 整体经 React.lazy 拆出入口（layout/NodesModalSlot.tsx 是入口内的挂载点），
  // 其页签（含 ComputePoolTab）与跨设备面板、向导、状态一并只能出现在懒加载 chunk 中
  expect(eager).toContain('components/layout/NodesModalSlot.tsx');
  for (const lazyOnly of [
    'components/nodes/NodesModal.tsx',
    'components/nodes/ComputePoolTab.tsx',
    'components/nodes/ComputeDevicesPanel.tsx',
    'components/nodes/AddDeviceWizard.tsx',
    'state/devices.ts',
  ]) {
    expect(eager).not.toContain(lazyOnly);
  }
});
