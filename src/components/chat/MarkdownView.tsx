/**
 * 安全的轻量 Markdown 渲染器（FE-04 · 只渲染回复正文）。
 *
 * - 零依赖、纯 React 元素树：**不使用 dangerouslySetInnerHTML / innerHTML**；原始 HTML 一律按文本显示
 *   （React 自动转义），因此不存在脚本 / 事件属性注入面。
 * - 支持：标题、段落（单换行保留为换行）、粗体 / 斜体 / 删除线、行内代码、围栏代码块（带复制）、引用、
 *   有序 / 无序列表（可嵌套）、GFM 表格（对齐）、分隔线、链接与裸 URL。
 * - 链接只放行 http / https / mailto，其余协议（javascript: / data: / file: …）降级为纯文本；
 *   一律 target="_blank" + rel="noopener noreferrer nofollow"。图片语法不加载任何资源（C-06：不发起网络），
 *   显示为「图片：alt」占位文本。
 * - 解析深度上限 MAX_DEPTH，防止恶意嵌套导致栈溢出。
 */

import { memo, useMemo, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { Icon } from '../Icon';
import { copyText } from '../common/diagnostics';

const MAX_DEPTH = 6;

type Align = 'left' | 'center' | 'right' | null;

export type MdBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'code'; lang: string; text: string }
  | { type: 'quote'; blocks: MdBlock[] }
  | { type: 'list'; ordered: boolean; start: number; items: MdBlock[][] }
  | { type: 'table'; header: string[]; align: Align[]; rows: string[][] }
  | { type: 'hr' }
  | { type: 'para'; text: string };

/* ───────────────────────── 链接安全 ───────────────────────── */

/** 只放行 http(s) 与 mailto；含控制字符或空白的地址一律拒绝。 */
export function isSafeHref(raw: string): boolean {
  const url = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (url === '' || /[\u0000-\u001f\u007f\s]/.test(url)) return false;
  return /^(https?:\/\/|mailto:)/i.test(url);
}

/* ───────────────────────── 块级解析 ───────────────────────── */

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const HR_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE_RE = /^ {0,3}>\s?(.*)$/;
const LIST_RE = /^( {0,3})([-*+]|\d{1,9}[.)])(\s+)(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function isBlank(line: string): boolean {
  return line.trim() === '';
}

/** 行首空白字符数（制表符按 1 计，与原有缩进判断一致）。 */
function leadingSpaces(line: string): number {
  return /^\s*/.exec(line)?.[0].length ?? 0;
}

function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < row.length; i += 1) {
    const ch = row[i];
    if (ch === '\\' && row[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseAlign(cell: string): Align {
  const c = cell.trim();
  const left = c.startsWith(':');
  const right = c.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  if (left) return 'left';
  return null;
}

function isTableStart(lines: readonly string[], i: number): boolean {
  const head = lines[i];
  const sep = lines[i + 1];
  if (sep === undefined || !head.includes('|')) return false;
  if (!TABLE_SEP_RE.test(sep) || !sep.includes('-')) return false;
  return splitRow(head).length === splitRow(sep).length;
}

function startsBlock(lines: readonly string[], i: number): boolean {
  const line = lines[i];
  return (
    FENCE_RE.test(line) ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    QUOTE_RE.test(line) ||
    LIST_RE.test(line) ||
    isTableStart(lines, i)
  );
}

export function parseMarkdown(source: string, depth = 0): MdBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i += 1;
      continue;
    }

    // 围栏代码块
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1];
      const closeRe = new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}\\s*$`);
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      i += 1; // 跳过结束围栏（缺失时即到文末）
      blocks.push({ type: 'code', lang: fence[2] ?? '', text: body.join('\n') });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] ?? '' });
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && !isBlank(lines[i])) {
        const m = QUOTE_RE.exec(lines[i]);
        body.push(m ? m[1] : lines[i]);
        i += 1;
      }
      blocks.push({
        type: 'quote',
        blocks: depth >= MAX_DEPTH ? [{ type: 'para', text: body.join('\n') }] : parseMarkdown(body.join('\n'), depth + 1),
      });
      continue;
    }

    if (isTableStart(lines, i)) {
      const header = splitRow(line);
      const align = splitRow(lines[i + 1]).map(parseAlign);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|')) {
        const cells = splitRow(lines[i]);
        rows.push(header.map((_, c) => cells[c] ?? ''));
        i += 1;
      }
      blocks.push({ type: 'table', header, align, rows });
      continue;
    }

    const listMatch = LIST_RE.exec(line);
    if (listMatch) {
      const ordered = /\d/.test(listMatch[2]);
      const start = ordered ? Number.parseInt(listMatch[2], 10) : 1;
      // 同级条目按「相对首项」的缩进判断：首项本身允许 0–3 个前导空格（`   - a` 也是列表），
      // 否则带缩进的首项既不算新条目、也不算续行，解析会停在原地不前进（死循环）
      const baseIndent = listMatch[1].length;
      const items: string[][] = [];
      let current: string[] | null = null;
      let contentIndent = 0;
      const isSibling = (m: RegExpExecArray | null): m is RegExpExecArray =>
        m !== null &&
        /\d/.test(m[2]) === ordered &&
        (items.length === 0 || m[1].length < Math.max(baseIndent + 2, contentIndent));
      while (i < lines.length) {
        const l = lines[i];
        const m = LIST_RE.exec(l);
        if (isSibling(m)) {
          current = [m[4]];
          items.push(current);
          contentIndent = m[1].length + m[2].length + m[3].length;
          i += 1;
          continue;
        }
        if (isBlank(l)) {
          // 空行之后仍是同类条目或缩进续行时，列表继续
          const nextLine = lines[i + 1];
          if (nextLine === undefined) break;
          // 空行之后的续行必须缩进到条目内容列（不允许懒续行），否则列表在此结束
          const continues =
            isSibling(LIST_RE.exec(nextLine)) || (!isBlank(nextLine) && leadingSpaces(nextLine) >= contentIndent);
          if (!continues) break;
          current?.push('');
          i += 1;
          continue;
        }
        const indent = leadingSpaces(l);
        // 非空续行（含嵌套子列表）：相对首项缩进 ≥ 2 即可（宽松，兼容 `1. a` 下两空格的子列表）
        if (current && indent >= Math.min(contentIndent, baseIndent + 2)) {
          current.push(l.slice(Math.min(indent, contentIndent)));
          i += 1;
          continue;
        }
        if (current && !startsBlock(lines, i)) {
          current.push(l.trim()); // 懒续行
          i += 1;
          continue;
        }
        break;
      }
      if (items.length === 0) {
        // 兜底：保证外层循环总能前进（不应发生；任何解析分歧都退化为段落，而不是卡死渲染线程）
        blocks.push({ type: 'para', text: line });
        i += 1;
        continue;
      }
      blocks.push({
        type: 'list',
        ordered,
        start,
        items: items.map((item) =>
          depth >= MAX_DEPTH ? [{ type: 'para', text: item.join('\n') }] : parseMarkdown(item.join('\n'), depth + 1),
        ),
      });
      continue;
    }

    // 段落：直到空行或其他块的起点
    const body: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlank(lines[i]) && !startsBlock(lines, i)) {
      body.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: 'para', text: body.join('\n') });
  }
  return blocks;
}

/* ───────────────────────── 行内解析 ───────────────────────── */

const URL_RE = /^https?:\/\/[^\s<>"'`]+/i;
const ESCAPABLE = '\\`*_{}[]()#+-.!|~>';

function trimUrl(url: string): string {
  return url.replace(/[.,;:!?)\]」』。，；：！？]+$/u, '');
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\p{L}\p{N}]/u.test(ch);
}

/** 找到与 open 对应的闭合分隔符位置（跳过行内代码）；找不到返回 -1。 */
function findClose(text: string, from: number, delim: string): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === '`') {
      const run = /^`+/.exec(text.slice(i))?.[0] ?? '`';
      const end = text.indexOf(run, i + run.length);
      i = end === -1 ? i + run.length : end + run.length;
      continue;
    }
    if (text.startsWith(delim, i) && i > from && text[i - 1] !== ' ') return i;
    i += 1;
  }
  return -1;
}

export function renderInline(text: string, keyPrefix = 'i', depth = 0): ReactNode[] {
  const out: ReactNode[] = [];
  let buffer = '';
  let k = 0;
  const key = (): string => `${keyPrefix}-${(k += 1)}`;
  const flush = (): void => {
    if (buffer !== '') {
      out.push(buffer);
      buffer = '';
    }
  };
  const nested = (inner: string): ReactNode[] =>
    depth >= MAX_DEPTH ? [inner] : renderInline(inner, `${keyPrefix}-${k}`, depth + 1);

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const rest = text.slice(i);

    if (ch === '\\' && i + 1 < text.length && ESCAPABLE.includes(text[i + 1])) {
      buffer += text[i + 1];
      i += 2;
      continue;
    }

    if (ch === '\n') {
      flush();
      out.push(<br key={key()} />);
      i += 1;
      continue;
    }

    if (ch === '`') {
      const run = /^`+/.exec(rest)?.[0] ?? '`';
      const end = text.indexOf(run, i + run.length);
      if (end !== -1) {
        flush();
        const code = text.slice(i + run.length, end).replace(/\n/g, ' ');
        out.push(
          <code key={key()} className="md-inline-code">
            {code.length > 2 && code.startsWith(' ') && code.endsWith(' ') ? code.slice(1, -1) : code}
          </code>,
        );
        i = end + run.length;
        continue;
      }
    }

    // 图片：不加载任何资源（C-06），只显示占位文本
    if (ch === '!' && text[i + 1] === '[') {
      const m = /^!\[([^\]\n]*)\]\(([^)\s]*)(?:\s+"[^"]*")?\)/.exec(rest);
      if (m) {
        flush();
        out.push(
          <span key={key()} className="md-image-alt" title="图片不在对话中加载">
            图片：{m[1] || '未命名'}
          </span>,
        );
        i += m[0].length;
        continue;
      }
    }

    if (ch === '[') {
      const m = /^\[([^\]\n]+)\]\(([^)\s]*)(?:\s+"[^"]*")?\)/.exec(rest);
      if (m) {
        flush();
        const href = m[2];
        if (isSafeHref(href)) {
          out.push(
            <a key={key()} className="md-link" href={href} target="_blank" rel="noopener noreferrer nofollow">
              {nested(m[1])}
            </a>,
          );
        } else {
          out.push(
            <span key={key()} className="md-link-blocked" title="已拦截不安全的链接协议">
              {nested(m[1])}
            </span>,
          );
        }
        i += m[0].length;
        continue;
      }
    }

    if ((ch === 'h' || ch === 'H') && !isWordChar(text[i - 1])) {
      const m = URL_RE.exec(rest);
      if (m) {
        const url = trimUrl(m[0]);
        if (isSafeHref(url)) {
          flush();
          out.push(
            <a key={key()} className="md-link" href={url} target="_blank" rel="noopener noreferrer nofollow">
              {url}
            </a>,
          );
          i += url.length;
          continue;
        }
      }
    }

    if ((rest.startsWith('**') || rest.startsWith('__')) && text[i + 2] !== undefined && text[i + 2] !== ' ') {
      const delim = rest.slice(0, 2);
      const intraword = delim === '__' && isWordChar(text[i - 1]);
      const end = intraword ? -1 : findClose(text, i + 2, delim);
      if (end !== -1 && (delim !== '__' || !isWordChar(text[end + 2]))) {
        flush();
        out.push(<strong key={key()}>{nested(text.slice(i + 2, end))}</strong>);
        i = end + 2;
        continue;
      }
    }

    if (rest.startsWith('~~') && text[i + 2] !== undefined && text[i + 2] !== ' ') {
      const end = findClose(text, i + 2, '~~');
      if (end !== -1) {
        flush();
        out.push(<del key={key()}>{nested(text.slice(i + 2, end))}</del>);
        i = end + 2;
        continue;
      }
    }

    if ((ch === '*' || ch === '_') && text[i + 1] !== undefined && text[i + 1] !== ' ' && text[i + 1] !== ch) {
      const intraword = ch === '_' && isWordChar(text[i - 1]);
      const end = intraword ? -1 : findClose(text, i + 1, ch);
      if (end !== -1 && (ch !== '_' || !isWordChar(text[end + 1]))) {
        flush();
        out.push(<em key={key()}>{nested(text.slice(i + 1, end))}</em>);
        i = end + 1;
        continue;
      }
    }

    buffer += ch;
    i += 1;
  }
  flush();
  return out;
}

/* ───────────────────────── 渲染 ───────────────────────── */

function CodeBlock({ lang, text }: { lang: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = async (): Promise<void> => {
    const ok = await copyText(text);
    setCopied(ok);
    if (ok) setTimeout(() => setCopied(false), 1800);
  };
  return (
    <div className="md-code">
      <div className="md-code-head">
        <span className="md-code-lang">{lang || 'text'}</span>
        <button
          type="button"
          className="md-code-copy"
          onClick={() => void handleCopy()}
          aria-label={copied ? '代码已复制' : '复制代码'}
        >
          <Icon icon={copied ? Check : Copy} size="xs" />
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre>
        <code data-lang={lang || undefined}>{text}</code>
      </pre>
    </div>
  );
}

function renderBlocks(blocks: readonly MdBlock[], prefix: string): ReactNode[] {
  return blocks.map((block, index) => {
    const key = `${prefix}-${index}`;
    switch (block.type) {
      case 'heading': {
        const level = Math.min(6, Math.max(1, block.level));
        const Tag = `h${Math.min(6, level + 2)}` as 'h3' | 'h4' | 'h5' | 'h6';
        return (
          <Tag key={key} className={`md-h md-h${level}`}>
            {renderInline(block.text, key)}
          </Tag>
        );
      }
      case 'code':
        return <CodeBlock key={key} lang={block.lang} text={block.text} />;
      case 'quote':
        return (
          <blockquote key={key} className="md-quote">
            {renderBlocks(block.blocks, key)}
          </blockquote>
        );
      case 'list': {
        const items = block.items.map((item, i) => {
          const tight = item.length === 1 && item[0].type === 'para';
          return (
            <li key={`${key}-${i}`}>
              {tight && item[0].type === 'para' ? renderInline(item[0].text, `${key}-${i}`) : renderBlocks(item, `${key}-${i}`)}
            </li>
          );
        });
        return block.ordered ? (
          <ol key={key} className="md-list" start={block.start !== 1 ? block.start : undefined}>
            {items}
          </ol>
        ) : (
          <ul key={key} className="md-list">
            {items}
          </ul>
        );
      }
      case 'table':
        return (
          <div key={key} className="md-table-wrap">
            <table className="md-table">
              <thead>
                <tr>
                  {block.header.map((cell, c) => (
                    <th key={c} style={block.align[c] ? { textAlign: block.align[c] ?? undefined } : undefined}>
                      {renderInline(cell, `${key}-h${c}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map((cell, c) => (
                      <td key={c} style={block.align[c] ? { textAlign: block.align[c] ?? undefined } : undefined}>
                        {renderInline(cell, `${key}-${r}-${c}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'hr':
        return <hr key={key} className="md-hr" />;
      default:
        return (
          <p key={key} className="md-p">
            {renderInline(block.text, key)}
          </p>
        );
    }
  });
}

export interface MarkdownViewProps {
  source: string;
  className?: string;
}

export const MarkdownView = memo(function MarkdownView({ source, className }: MarkdownViewProps) {
  const blocks = useMemo(() => parseMarkdown(source), [source]);
  return <div className={['md', className ?? ''].filter(Boolean).join(' ')}>{renderBlocks(blocks, 'b')}</div>;
});
