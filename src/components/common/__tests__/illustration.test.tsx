/**
 * M2-FE-06 · `<Illustration>` 组件测试（m2-plan §3.6 · m2-img01-spec §6）。
 *
 * 覆盖：
 * - 6 个场景 × dark / light：只渲染一个装饰性 img（alt="" · role="presentation" · width / height = viewBox 尺寸 ·
 *   decoding="async" · loading="lazy" · draggable=false），src 指向 `${scene}-${theme}.svg`；容器内没有内联 SVG、
 *   object / embed / iframe（安全边界）。
 * - 主题切换（setThemePreference）：src 随 useThemeState().resolved 切换，尺寸不变（FA-05 不重排）。
 * - 资产一致性：ILLUSTRATIONS 声明的尺寸与 src/assets/illustrations 下 SVG 根节点的 width / height / viewBox 一致。
 * - 源码约束：组件源码不含 HTML 字符串注入 API 与内联 SVG / object / embed / iframe 标签，且零颜色字面量（FA-01）。
 */

import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { disposeTheme, initTheme, setThemePreference } from '../../../lib/theme';
import { ILLUSTRATIONS, ILLUSTRATION_SCENES, Illustration, type IllustrationScene } from '../Illustration';

const EXPECTED_SIZE: Readonly<Record<IllustrationScene, [number, number]>> = {
  'chat-empty': [320, 200],
  'onboarding-strip': [640, 160],
  'board-empty': [320, 200],
  'board-no-waiting': [320, 200],
  'canvas-idle': [320, 200],
  'bridge-offline': [320, 200],
};

const THEMES = ['dark', 'light'] as const;

function bootTheme(theme: 'dark' | 'light'): void {
  disposeTheme();
  initTheme({ search: `?theme=${theme}`, storage: null, matchMedia: null });
}

beforeEach(() => {
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('data-theme-pref');
});

afterEach(() => {
  cleanup();
  disposeTheme();
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.removeAttribute('data-theme-pref');
  document.documentElement.removeAttribute('data-theme-switching');
});

describe('Illustration · 6 场景 × 双主题只渲染装饰性 img', () => {
  it('场景清单与规格一致（6 个，尺寸取自 m2-img01-spec §4）', () => {
    expect([...ILLUSTRATION_SCENES]).toEqual([
      'chat-empty',
      'onboarding-strip',
      'board-empty',
      'board-no-waiting',
      'canvas-idle',
      'bridge-offline',
    ]);
    for (const scene of ILLUSTRATION_SCENES) {
      expect([ILLUSTRATIONS[scene].width, ILLUSTRATIONS[scene].height]).toEqual(EXPECTED_SIZE[scene]);
      expect(ILLUSTRATIONS[scene].src.dark).not.toBe(ILLUSTRATIONS[scene].src.light);
    }
  });

  for (const theme of THEMES) {
    it.each([...ILLUSTRATION_SCENES])(`${theme} 主题 · %s`, (scene) => {
      bootTheme(theme);
      const { container } = render(<Illustration scene={scene} className="host-extra" />);
      const imgs = container.querySelectorAll('img');
      expect(imgs).toHaveLength(1);
      const img = imgs[0];
      expect(container.children).toHaveLength(1);
      expect(container.firstElementChild).toBe(img);

      expect(img.getAttribute('alt')).toBe('');
      expect(img.getAttribute('role')).toBe('presentation');
      expect(img.getAttribute('width')).toBe(String(EXPECTED_SIZE[scene][0]));
      expect(img.getAttribute('height')).toBe(String(EXPECTED_SIZE[scene][1]));
      expect(img.getAttribute('decoding')).toBe('async');
      expect(img.getAttribute('loading')).toBe('lazy');
      expect(img.getAttribute('draggable')).toBe('false');
      expect(img.getAttribute('src')).toBe(ILLUSTRATIONS[scene].src[theme]);
      expect(img.getAttribute('src')).toContain(`${scene}-${theme}`);
      expect(img.getAttribute('data-illustration-scene')).toBe(scene);
      expect(img.getAttribute('data-illustration-theme')).toBe(theme);
      expect(img.className).toBe(`illus illus-${scene} host-extra`);

      // 安全边界：没有内联 SVG / 嵌入式文档，img 内部没有任何子节点
      expect(container.querySelector('svg, object, embed, iframe, script, foreignObject')).toBeNull();
      expect(img.childNodes).toHaveLength(0);
      expect(container.innerHTML).not.toMatch(/<svg|<object|<embed|<iframe/i);
    });
  }

  it('主题切换只换 src，尺寸与类名不变（FA-05 不重排）', () => {
    bootTheme('dark');
    const { container } = render(<Illustration scene="board-no-waiting" />);
    const img = container.querySelector('img') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe(ILLUSTRATIONS['board-no-waiting'].src.dark);
    const before = [img.getAttribute('width'), img.getAttribute('height'), img.className];

    act(() => setThemePreference('light'));
    const after = container.querySelector('img') as HTMLImageElement;
    expect(after).toBe(img); // 同一个 DOM 节点，只更新属性
    expect(after.getAttribute('src')).toBe(ILLUSTRATIONS['board-no-waiting'].src.light);
    expect(after.getAttribute('data-illustration-theme')).toBe('light');
    expect([after.getAttribute('width'), after.getAttribute('height'), after.className]).toEqual(before);

    act(() => setThemePreference('dark'));
    expect(img.getAttribute('src')).toBe(ILLUSTRATIONS['board-no-waiting'].src.dark);
  });
});

/* ───────────────────────── 资产与源码约束 ───────────────────────── */

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

/** 与 topology-canvas.test.tsx 相同：node 内置模块以非字面量说明符动态导入（tsconfig 不引入 @types/node）。 */
async function readSource(rel: string): Promise<string> {
  const fsSpec = 'node:fs';
  const urlSpec = 'node:url';
  const fs = (await import(/* @vite-ignore */ fsSpec)) as NodeFs;
  const url = (await import(/* @vite-ignore */ urlSpec)) as NodeUrl;
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
}

// 用字符串拼接构造模式，避免本测试源码自身被 fe-lint-tokens 当成颜色字面量
const HEX_LITERAL = new RegExp('#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?![0-9a-z_-])', 'i');
const FUNC_LITERAL = new RegExp('\\b(?:rg' + 'ba?|hs' + 'la?)\\s*\\(', 'i');

describe('Illustration · 资产与源码约束', () => {
  it.each([...ILLUSTRATION_SCENES])('%s：dark / light 两份 SVG 的根节点尺寸与组件声明一致', async (scene) => {
    const [width, height] = EXPECTED_SIZE[scene];
    for (const theme of THEMES) {
      const svg = await readSource(`../../../assets/illustrations/${scene}-${theme}.svg`);
      const root = /^<svg\b[^>]*>/.exec(svg)?.[0] ?? '';
      expect(root).toContain(`width="${width}"`);
      expect(root).toContain(`height="${height}"`);
      expect(root).toContain(`viewBox="0 0 ${width} ${height}"`);
    }
  });

  it('组件源码：只用 img 加载，不含 HTML 字符串注入或嵌入式文档；零颜色字面量', async () => {
    const source = await readSource('../Illustration.tsx');
    expect(source.length).toBeGreaterThan(500);
    expect(source).not.toMatch(new RegExp('dangerously' + 'SetInnerHTML'));
    expect(source).not.toMatch(/\binnerHTML\b/);
    expect(source).not.toMatch(/<(?:svg|object|embed|iframe)\b/i);
    expect(source).toMatch(/<img\b/);
    expect(source.split(/\r?\n/).filter((line) => HEX_LITERAL.test(line) || FUNC_LITERAL.test(line))).toEqual([]);
    // 12 份资产全部以 ?url 静态导入（构建时产出独立文件，不内联）
    expect(source.match(/\.svg\?url['"]/g)).toHaveLength(12);
  });
});
