/**
 * FE-04 安全 Markdown 渲染单测：代码块 / 行内代码 / 表格 / 列表 / 链接；原始 HTML 一律按文本显示；
 * 只放行 http(s) / mailto 链接；图片语法不加载资源；深度嵌套不崩溃。
 */

import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MarkdownView, isSafeHref, parseMarkdown } from '../MarkdownView';

afterEach(() => {
  cleanup();
});

describe('MarkdownView · 结构', () => {
  it('标题、段落、粗斜体、行内代码、围栏代码块、引用、列表、表格与分隔线', () => {
    const source = [
      '# 标题',
      '',
      '**粗体** 与 *斜体* 与 ~~删除~~，以及 `transcript_page`。',
      '',
      '```ts',
      'const a = 1 < 2;',
      '```',
      '',
      '> 引用一行',
      '',
      '- 项一',
      '- 项二',
      '  - 子项',
      '',
      '1. 第一',
      '2. 第二',
      '',
      '| 项 | 结论 |',
      '|:---|---:|',
      '| 接口 | `POST /exports` |',
      '',
      '---',
    ].join('\n');
    const { container } = render(<MarkdownView source={source} />);
    expect(container.querySelector('h3.md-h1')?.textContent).toBe('标题');
    expect(container.querySelector('strong')?.textContent).toBe('粗体');
    expect(container.querySelector('em')?.textContent).toBe('斜体');
    expect(container.querySelector('del')?.textContent).toBe('删除');
    expect(container.querySelector('code.md-inline-code')?.textContent).toBe('transcript_page');
    const pre = container.querySelector('.md-code pre code');
    expect(pre?.textContent).toBe('const a = 1 < 2;');
    expect(pre?.getAttribute('data-lang')).toBe('ts');
    expect(screen.getByRole('button', { name: '复制代码' })).toBeTruthy();
    expect(container.querySelector('blockquote')?.textContent).toContain('引用一行');
    const lists = container.querySelectorAll('ul.md-list');
    expect(lists.length).toBe(2); // 外层 + 嵌套子列表
    expect(container.querySelector('ol.md-list')?.querySelectorAll('li')).toHaveLength(2);
    const table = container.querySelector('table.md-table') as HTMLTableElement;
    expect(within(table).getAllByRole('columnheader').map((th) => th.textContent)).toEqual(['项', '结论']);
    expect((table.querySelector('th') as HTMLElement).style.textAlign).toBe('left');
    expect(table.querySelectorAll('th')[1].style.textAlign).toBe('right');
    expect(table.querySelector('td code')?.textContent).toBe('POST /exports');
    expect(container.querySelector('hr.md-hr')).toBeTruthy();
  });

  it('snake_case 不被误判为斜体；转义字符按字面显示；单换行保留', () => {
    const { container } = render(<MarkdownView source={'run_start 与 session_detail\n\\*不是斜体\\*\n第二行'} />);
    expect(container.querySelector('em')).toBeNull();
    expect(container.textContent).toContain('run_start 与 session_detail');
    expect(container.textContent).toContain('*不是斜体*');
    expect(container.querySelectorAll('br').length).toBe(2);
  });

  it('带前导缩进（1–3 个空格）的列表首项照常解析，不会卡在原地（回归：缩进首项曾导致解析死循环）', () => {
    const blocks = parseMarkdown('  - 缩进项一\n  - 缩进项二\n    - 子项\n\n   1. 三空格有序\n   2. 第二条\n\n收尾段落');
    expect(blocks.map((b) => b.type)).toEqual(['list', 'list', 'para']);
    expect(blocks[0]).toMatchObject({ type: 'list', ordered: false });
    expect(blocks[0].type === 'list' ? blocks[0].items : []).toHaveLength(2);
    expect(blocks[1]).toMatchObject({ type: 'list', ordered: true, start: 1 });
    expect(blocks[1].type === 'list' ? blocks[1].items : []).toHaveLength(2);
    expect(blocks[2]).toMatchObject({ type: 'para', text: '收尾段落' });

    const { container } = render(<MarkdownView source={' * 一空格星号\n * 第二项'} />);
    expect(container.querySelectorAll('ul.md-list > li')).toHaveLength(2);
  });

  it('parseMarkdown：表格对齐与未闭合的围栏', () => {
    const blocks = parseMarkdown('| a | b | c |\n|:-:|--:|:--|\n| 1 | 2 | 3 |\n\n```\n未闭合');
    expect(blocks[0]).toMatchObject({ type: 'table', align: ['center', 'right', 'left'], rows: [['1', '2', '3']] });
    expect(blocks[1]).toMatchObject({ type: 'code', text: '未闭合' });
  });
});

describe('MarkdownView · 安全', () => {
  it('原始 HTML 按文本显示：不生成 script / img / iframe 元素，也没有任何 on* 事件属性', () => {
    const source = '<script>alert(1)</script>\n\n<img src=x onerror="alert(2)"> <iframe src="https://evil.example"></iframe>';
    const { container } = render(<MarkdownView source={source} />);
    expect(container.querySelector('script, img, iframe')).toBeNull();
    expect(container.textContent).toContain('<script>alert(1)</script>');
    expect(container.textContent).toContain('onerror="alert(2)"');
    for (const el of Array.from(container.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) expect(attr.name.startsWith('on')).toBe(false);
    }
  });

  it('只放行 http / https / mailto；javascript: / data: / file: 降级为纯文本', () => {
    const source =
      '[官网](https://example.com) [邮件](mailto:a@example.com) [坏](javascript:alert(1)) [数据](data:text/html;base64,AAAA) [文件](file:///C:/x) 裸链接 https://example.org/path。';
    const { container } = render(<MarkdownView source={source} />);
    const anchors = Array.from(container.querySelectorAll('a'));
    expect(anchors.map((a) => a.getAttribute('href'))).toEqual([
      'https://example.com',
      'mailto:a@example.com',
      'https://example.org/path',
    ]);
    for (const a of anchors) {
      expect(a.getAttribute('target')).toBe('_blank');
      expect(a.getAttribute('rel')).toContain('noopener');
      expect(a.getAttribute('rel')).toContain('noreferrer');
    }
    expect(container.querySelectorAll('.md-link-blocked')).toHaveLength(3);
    expect(container.innerHTML).not.toContain('javascript:');
    expect(isSafeHref('JAVASCRIPT:alert(1)')).toBe(false);
    expect(isSafeHref('https://ok.example')).toBe(true);
    expect(isSafeHref('https://bad example')).toBe(false);
  });

  it('图片语法不加载任何资源，只显示占位文本', () => {
    const { container } = render(<MarkdownView source={'![架构图](https://example.com/a.png)'} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.md-image-alt')?.textContent).toBe('图片：架构图');
  });

  it('深度嵌套（引用 / 列表 / 强调）不会栈溢出', () => {
    const deepQuote = `${'>'.repeat(200)} 深`;
    const deepEm = `${'**'.repeat(200)}x${'**'.repeat(200)}`;
    expect(() => render(<MarkdownView source={`${deepQuote}\n\n${deepEm}`} />)).not.toThrow();
  });
});
