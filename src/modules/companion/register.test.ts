/**
 * M2-F01 · companion 模块装配约束（UI-1 / UI-3 / RQ-4 第 1 条）的静态断言与注册行为。
 *
 * - register.ts 只含 registerUiExtension(...) 与 lazy()：静态 import 只有 react（lazy）、内核插槽注册表与
 *   slotContexts 的类型；不静态引用任何组件实体、./api 或样式表；
 * - index.ts 只转出 register；装配清单 registry.ts 恰有 1 行 import 与 1 个 companion 条目；
 * - companion.css 只允许被 CompanionTab.tsx / CompanionSettings.tsx 引入（index.ts、register.ts、CompanionCapsule.tsx
 *   三个源文件均不含 companion.css 引用）；UI 组件内不放桩、不读取 URL 参数。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearUiExtensionsForTest, getExtensionsForSlot, type UiSlot } from '../../kernel/extensions';
import type { SlotContextMap } from '../../kernel/slotContexts';
import { register } from './register';

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
  readdirSync(path: string): string[];
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

async function node(): Promise<{ fs: NodeFs; url: NodeUrl }> {
  const fsSpec = 'node:fs';
  const urlSpec = 'node:url';
  return {
    fs: (await import(/* @vite-ignore */ fsSpec)) as NodeFs,
    url: (await import(/* @vite-ignore */ urlSpec)) as NodeUrl,
  };
}

async function readSource(rel: string): Promise<string> {
  const { fs, url } = await node();
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
}

function count(source: string, pattern: RegExp): number {
  return [...source.matchAll(pattern)].length;
}

/** 去掉块注释与行注释，只对代码做「不含」类断言（说明性注释可以提到被禁止的名字）。 */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const SLOTS: ReadonlyArray<readonly [UiSlot, string, string]> = [
  ['topbar.capsule', 'companion.capsule', 'CompanionCapsule'],
  ['nodes-modal.tab', 'companion.tab', 'CompanionTab'],
  ['settings.section', 'companion.settings', 'CompanionSettings'],
];

/** 各插槽 when 只依赖公共字段 enabledModules：一份含各插槽必需字段的 ctx 即可覆盖三个插槽。 */
function ctxFor(enabledModules: readonly string[]): SlotContextMap[UiSlot] {
  return { projectId: 'p-1', enabledModules, readOnly: false, part: 'label', activeTabId: 'pool' } as unknown as SlotContextMap[UiSlot];
}

beforeEach(() => clearUiExtensionsForTest());
afterEach(() => clearUiExtensionsForTest());

describe('register.ts · 只含注册调用与 lazy()（UI-3）', () => {
  it('静态 import 只有 react（lazy）、内核插槽注册表与 slotContexts 类型', async () => {
    const source = await readSource('./register.ts');
    const imports = [...source.matchAll(/^import\s+(type\s+)?([^;]*?)\s+from\s+'([^']+)';/gm)].map((match) => ({
      typeOnly: Boolean(match[1]),
      names: match[2],
      from: match[3],
    }));
    expect(imports.map(({ from }) => from).sort()).toEqual(['../../kernel/extensions', '../../kernel/slotContexts', 'react']);
    expect(imports.find(({ from }) => from === 'react')?.names).toBe('{ lazy }');
    expect(imports.find(({ from }) => from === '../../kernel/slotContexts')?.typeOnly).toBe(true);
    expect(count(source, /^import\s/gm)).toBe(3);
    // 不静态引用组件实体、./api 或样式表；没有 import 副作用
    const body = code(source);
    expect(body).not.toMatch(/^import\s+[^;]*from\s+'\.\//m);
    expect(body).not.toMatch(/^import\s+'/m);
    expect(body).not.toMatch(/\.\/api\b/);
    expect(body).not.toMatch(/\.css\b/);
  });

  it('恰 5 处 registerUiExtension（M2-F01 三处 + M2-F02 两处），每处 module 为 companion、when 以模块在位为前置、Component 为 lazy 动态 import', async () => {
    const source = await readSource('./register.ts');
    expect(count(source, /registerUiExtension<[^>]+>\(\{/g)).toBe(5);
    expect(count(source, /module: 'companion',/g)).toBe(5);
    expect(count(source, /when: \(ctx\) => ctx\.enabledModules\.includes\('companion'\)/g)).toBe(5);
    const lazyImports = [...source.matchAll(/Component: lazy\(\(\) => import\('\.\/([A-Za-z]+)'\)\)/g)].map((match) => match[1]);
    expect(lazyImports).toEqual(['CompanionCapsule', 'CompanionTab', 'CompanionSettings', 'DecisionCompanionSection', 'MergeShadowPanel']);
    expect(count(source, /import\(/g)).toBe(5);
    // 除注册函数外没有任何其它语句（无 Suspense 包装、无组件定义；胶囊的 fallback={null} 由宿主 TopbarCapsules 提供）
    expect(code(source)).not.toMatch(/Suspense|function\s+(?!register\b)\w+|=>\s*</);
  });

  it('index.ts 只转出 register；registry.ts 恰 1 行 import 与 1 个 companion 条目', async () => {
    expect((await readSource('./index.ts')).trim()).toBe("export { register } from './register';");
    const registry = await readSource('../registry.ts');
    expect(count(registry, /^import \{ register as registerCompanion \} from '\.\/companion';$/gm)).toBe(1);
    expect(count(registry, /\{ id: 'companion', register: registerCompanion \},/g)).toBe(1);
    expect(count(registry, /companion/gi)).toBe(4);
  });
});

describe('RQ-4 · companion.css 引用面', () => {
  it('index.ts、register.ts、CompanionCapsule.tsx 不含 companion.css 引用', async () => {
    for (const file of ['./index.ts', './register.ts', './CompanionCapsule.tsx']) {
      expect(await readSource(file)).not.toMatch(/companion\.css/);
    }
  });

  it('全目录只有 CompanionTab.tsx / CompanionSettings.tsx 引入 companion.css；UI 组件不放桩、不读 URL 参数', async () => {
    const { fs, url } = await node();
    const self = url.fileURLToPath(import.meta.url);
    const dir = self.slice(0, Math.max(self.lastIndexOf('/'), self.lastIndexOf('\\')));
    const sources = fs.readdirSync(dir).filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name));
    const importers: string[] = [];
    for (const name of sources) {
      const source = await readSource(`./${name}`);
      if (/import\s+'\.\/companion\.css';/.test(source)) importers.push(name);
      if (/^Companion\w*\.tsx$/.test(name)) expect(source, name).not.toMatch(/stub|location\.search/i);
    }
    expect(importers.sort()).toEqual(['CompanionSettings.tsx', 'CompanionTab.tsx']);
  });
});

describe('register() · 运行时注册', () => {
  it('三个插槽各注册 1 个扩展；enabledModules 含 companion 时出现、缺席时全部不出现', () => {
    register();
    for (const [slot, id] of SLOTS) {
      const present = getExtensionsForSlot(slot, ctxFor(['companion']));
      expect(present.map((extension) => ({ id: extension.id, module: extension.module, order: extension.order }))).toEqual([
        { id, module: 'companion', order: 20 },
      ]);
      expect(getExtensionsForSlot(slot, ctxFor(['drivers', 'smdp']))).toEqual([]);
    }
    for (const slot of ['workflow-drawer.section'] as const) {
      expect(getExtensionsForSlot(slot, ctxFor(['companion']))).toEqual([]);
    }
  });

  it('重复注册直接抛错（扩展 id 全局唯一）', () => {
    register();
    expect(() => register()).toThrow(/重复的扩展 id/);
  });
});

describe('M2-F02 · 追加的 2 条注册（K-01）', () => {
  const ADDED: ReadonlyArray<readonly [UiSlot, string, string, string]> = [
    ['decision-card.section', 'companion.decision-section', 'DecisionCardSectionContext', 'DecisionCompanionSection'],
    ['merge-review.panel', 'companion.merge-shadow', 'MergeReviewPanelContext', 'MergeShadowPanel'],
  ];

  it('插槽、module、when 与 F01 同口径，Component 为 lazy 动态 import；不静态引用组件实体、./api 或样式表', async () => {
    const body = code(await readSource('./register.ts'));
    for (const [slot, id, context, file] of ADDED) {
      const block = new RegExp(
        String.raw`registerUiExtension<${context}>\(\{\s*id: '${id.replace('.', String.raw`\.`)}',\s*module: 'companion',\s*` +
          String.raw`slot: '${slot.replace('.', String.raw`\.`)}',\s*order: \d+,\s*` +
          String.raw`when: \(ctx\) => ctx\.enabledModules\.includes\('companion'\),\s*` +
          String.raw`Component: lazy\(\(\) => import\('\./${file}'\)\),\s*\}\);`,
      );
      expect(body, id).toMatch(block);
      expect(body).not.toMatch(new RegExp(String.raw`^import\s+[^;]*from\s+'\./${file}'`, 'm'));
    }
    expect(body).not.toMatch(/^import\s+[^;]*from\s+'\.\/api'/m);
    expect(body).not.toMatch(/companion\.css/);
  });

  it('运行时：companion 在位时两插槽各出现 1 个 companion 扩展（order 与第一方 gates = 20 / isolation = 10 错开）；缺席时都不出现', () => {
    register();
    const seen = ADDED.map(([slot]) =>
      getExtensionsForSlot(slot, ctxFor(['companion'])).map(({ id, module, order }) => ({ slot, id, module, order })),
    );
    expect(seen).toEqual([
      [{ slot: 'decision-card.section', id: 'companion.decision-section', module: 'companion', order: 30 }],
      [{ slot: 'merge-review.panel', id: 'companion.merge-shadow', module: 'companion', order: 20 }],
    ]);
    for (const [slot] of ADDED) {
      expect(getExtensionsForSlot(slot, ctxFor(['gates', 'isolation']))).toEqual([]);
      expect(getExtensionsForSlot(slot, ctxFor([]))).toEqual([]);
    }
  });

  it('两个新组件都不引入 companion.css（RQ-4：样式只用既有类名与设计令牌）', async () => {
    for (const file of ['./DecisionCompanionSection.tsx', './MergeShadowPanel.tsx']) {
      expect(await readSource(file), file).not.toMatch(/companion\.css/);
    }
  });
});
