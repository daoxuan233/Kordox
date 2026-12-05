/**
 * FE-06 ArtifactPreviewPanel 组件测试（N-1 / N-6 / FA-08）：
 * - artifact_read 省略 maxPreviewBytes（绝不传 0）；
 * - 文本未截断：@noble/hashes 前端复算 = 后端哈希 →「✓ 与磁盘一致（后端流式哈希 = 前端复算）」；行号 + 等宽；
 * - UTF-8 BOM：后端剥离 BOM 时按「BOM + 内容」复算一致（N-1）；
 * - utf8Lossy →「无法复算（含非 UTF-8 字节）」；truncated → 不报错、提示全文件哈希；哈希不一致 → 显式告警；
 * - 图片 base64 → <img src="data:…"> + 像素尺寸 + 解码字节复算；SVG 只走 <img src>（无内联 XML / script）；
 * - 超过 8 MiB 的图片不渲染 <img>；二进制只显示元信息 + 一键复制 SHA-256；
 * - 快捷操作：复制路径 / 复制 SHA-256 / 引用到 Composer（仅当前会话与文件同项目）。
 *
 * IPC 经 vi.mock 替换 src/ipc/client（组件与测试都不直接引用开发态 mock 目录，G0）。
 */

import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIMITS, type ArtifactContent, type Project, type SessionSummary } from '../../../ipc/types';
import { resetArtifactStore, type ArtifactTarget } from '../../../state/artifacts';
import { resetComposerStore, useComposerStore } from '../../../state/composer';
import { resetWorkspaceStore, useWorkspaceStore } from '../../../state/projects';
import { useToastStore } from '../../../state/toast';
import { resetUiStore } from '../../../state/ui';
import { ArtifactPreviewPanel } from '../ArtifactPreviewPanel';
import {
  VERIFY_TEXT,
  countLines,
  decodeBase64,
  imageDataUrl,
  lineNumberText,
  verifyArtifact,
} from '../artifactVerify';
import { REF_BLOCKED_NO_SESSION, REF_BLOCKED_OTHER_PROJECT } from '../useComposerRef';

const fake = vi.hoisted(() => ({
  ipc: { artifactRead: vi.fn() },
  writeText: vi.fn(),
}));

vi.mock('../../../ipc/client', () => ({
  ipc: fake.ipc,
  getIpcMode: () => 'mock',
  getDevUiHints: () => Promise.resolve(null),
}));

const enc = new TextEncoder();
const hex = (bytes: Uint8Array): string => bytesToHex(sha256(bytes));
const MiB = 1024 * 1024;

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const PROJECT: Project = {
  id: 'p-1',
  name: 'arrangement-studio',
  rootPath: 'D:\\work\\arrangement-studio',
  uiCollapsed: false,
  sortOrder: 0,
  createdAt: 0,
  bridgeProjectId: 'arr-m1',
};
const OTHER: Project = { ...PROJECT, id: 'p-2', name: 'order-service', rootPath: 'D:\\work\\order-service', sortOrder: 1 };

function session(id: string, projectId: string, title: string): SessionSummary {
  return {
    id,
    projectId,
    title,
    status: 'idle',
    updatedAt: 0,
    lastReplyPreview: null,
    activeSpanCount: 0,
    lastErrorCode: null,
  };
}

function seedWorkspace(activeSessionId: string | null): void {
  const sessions = [session('s-1', 'p-1', '梳理 M1 IPC 契约'), session('s-9', 'p-2', '订单导出接口评估')];
  const active = sessions.find((s) => s.id === activeSessionId) ?? null;
  useWorkspaceStore.setState({
    status: 'ready',
    sessionsStatus: 'ready',
    projects: [PROJECT, OTHER],
    sessions,
    activeSessionId: active?.id ?? null,
    activeProjectId: active?.projectId ?? null,
  });
}

function textArtifact(relPath: string, text: string, patch: Partial<ArtifactContent> = {}): ArtifactContent {
  const bytes = enc.encode(text);
  return {
    projectId: 'p-1',
    relPath,
    bytes: bytes.length,
    sha256: hex(bytes),
    mime: 'text/plain',
    kind: 'text',
    encoding: 'utf8',
    content: text,
    truncated: false,
    utf8Lossy: false,
    ...patch,
  };
}

function imageArtifact(relPath: string, mime: string, bytes: Uint8Array, patch: Partial<ArtifactContent> = {}): ArtifactContent {
  return {
    projectId: 'p-1',
    relPath,
    bytes: bytes.length,
    sha256: hex(bytes),
    mime,
    kind: 'image',
    encoding: 'base64',
    content: toBase64(bytes),
    truncated: false,
    utf8Lossy: false,
    ...patch,
  };
}

function target(relPath: string, source: ArtifactTarget['source'] = 'file'): ArtifactTarget {
  return { projectId: 'p-1', relPath, source, nonce: 1 };
}

function renderPanel(content: ArtifactContent) {
  fake.ipc.artifactRead.mockImplementation(async () => content);
  return render(<ArtifactPreviewPanel target={target(content.relPath)} />);
}

/** 等到前端复算结束（徽章离开 pending）。 */
async function settledBadge(): Promise<HTMLElement> {
  return waitFor(() => {
    const badge = screen.getByTestId('verify-badge');
    expect(badge.getAttribute('data-verify')).not.toBe('pending');
    return badge;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
  resetUiStore();
  resetArtifactStore();
  resetWorkspaceStore();
  resetComposerStore();
  useToastStore.getState().clear();
  seedWorkspace('s-1');
  fake.writeText.mockImplementation(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: fake.writeText }, configurable: true });
});

afterEach(() => {
  cleanup();
  resetWorkspaceStore();
  resetComposerStore();
});

describe('artifactVerify 纯函数', () => {
  it('行号：末尾换行不额外占一行；CRLF 按 \\n 计；行号栏为单个文本', () => {
    expect(countLines('')).toBe(1);
    expect(countLines('a')).toBe(1);
    expect(countLines('a\n')).toBe(1);
    expect(countLines('a\nb')).toBe(2);
    expect(countLines('a\r\nb\r\n')).toBe(2);
    expect(lineNumberText(3)).toBe('1\n2\n3');
  });

  it('base64：容忍缺省补齐，非法输入返回 null；图片 data URL 只接受 image/<subtype> + 合法 base64', () => {
    expect(Array.from(decodeBase64('AAEC') ?? [])).toEqual([0, 1, 2]);
    expect(Array.from(decodeBase64('AAE') ?? [])).toEqual([0, 1]);
    expect(decodeBase64('***')).toBeNull();
    expect(decodeBase64('A')).toBeNull();

    const png = imageArtifact('a.png', 'image/png', new Uint8Array([137, 80, 78, 71]));
    expect(imageDataUrl(png)).toBe(`data:image/png;base64,${png.content}`);
    expect(imageDataUrl({ ...png, mime: 'text/html' })).toBeNull();
    expect(imageDataUrl({ ...png, mime: 'image/svg+xml;charset=utf-8' })).toBeNull();
    expect(imageDataUrl({ ...png, content: 'not base64!' })).toBeNull();
    expect(imageDataUrl({ ...png, encoding: 'utf8' })).toBeNull();
    expect(imageDataUrl({ ...png, kind: 'binary' })).toBeNull();
  });

  it('verifyArtifact：截断优先于 lossy；图片编码异常与 base64 损坏标为 invalid；二进制永不复算', () => {
    expect(verifyArtifact(textArtifact('a.txt', 'x', { truncated: true, utf8Lossy: true }))).toEqual({
      status: 'truncated',
      lossy: true,
    });
    expect(verifyArtifact(textArtifact('a.txt', 'x', { utf8Lossy: true }))).toEqual({ status: 'lossy' });
    const png = imageArtifact('a.png', 'image/png', new Uint8Array([1, 2, 3]));
    expect(verifyArtifact({ ...png, content: '!!!' }).status).toBe('invalid');
    expect(verifyArtifact({ ...png, encoding: 'utf8' }).status).toBe('invalid');
    expect(verifyArtifact({ ...png, content: null, encoding: null, truncated: true }).status).toBe('oversize');
    expect(verifyArtifact({ ...png, kind: 'binary', content: null, encoding: null }).status).toBe('binary');
    // 后端哈希大小写不敏感
    expect(verifyArtifact({ ...png, sha256: png.sha256.toUpperCase() }).status).toBe('match');
  });
});

describe('ArtifactPreviewPanel · 文本', () => {
  it('未截断：省略 maxPreviewBytes 读取；前端复算一致 →「✓ 与磁盘一致」；行号 + 等宽 + 横向滚动容器', async () => {
    const text = 'fn main() {\n    println!("arrangement mock");\n}\n';
    renderPanel(textArtifact('src/main.rs', text, { mime: 'text/x-rust' }));

    const badge = await settledBadge();
    expect(badge.getAttribute('data-verify')).toBe('match');
    expect(within(badge).getByText(VERIFY_TEXT.match)).toBeTruthy();
    expect(badge.getAttribute('role')).toBe('status');

    expect(fake.ipc.artifactRead).toHaveBeenCalledTimes(1);
    const req = fake.ipc.artifactRead.mock.calls[0][0] as Record<string, unknown>;
    expect(req).toEqual({ projectId: 'p-1', relPath: 'src/main.rs' });
    expect('maxPreviewBytes' in req).toBe(false);

    const code = screen.getByTestId('artifact-code');
    expect(code.getAttribute('data-lines')).toBe('3');
    expect(code.getAttribute('aria-label')).toContain('3 行');
    expect(screen.getByTestId('artifact-gutter').textContent).toBe('1\n2\n3');
    expect(code.querySelector('.ap-text code')?.textContent).toBe(text);
    expect(screen.getByTestId('artifact-sha').textContent).toBe(hex(enc.encode(text)));
    expect(screen.getByTestId('artifact-sha-computed').textContent).toBe(hex(enc.encode(text)));
    expect(screen.getByText('arrangement-studio · 项目文件')).toBeTruthy();
    expect(document.querySelector('.ap')?.getAttribute('data-verify')).toBe('match');
  });

  it('UTF-8 BOM（N-1）：后端剥离 BOM、哈希含 BOM → 按「BOM + 内容」复算一致', async () => {
    const text = '# BOM 样本\r\n第二行\n';
    const bytes = enc.encode(text);
    const withBom = new Uint8Array([239, 187, 191, ...bytes]);
    renderPanel(textArtifact('docs/notes-bom.md', text, { bytes: withBom.length, sha256: hex(withBom), mime: 'text/markdown' }));

    const badge = await settledBadge();
    expect(badge.getAttribute('data-verify')).toBe('match');
    expect(badge.textContent).toContain(VERIFY_TEXT.match);
    expect(badge.textContent).toContain('已兼容 UTF-8 BOM');
    expect(screen.getByTestId('artifact-sha-computed').textContent).toBe(hex(withBom));
  });

  it('哈希不一致 → 显式告警「校验不一致（文件可能已变化）」（role=alert），并给出前端复算值', async () => {
    renderPanel(textArtifact('README.md', '# 当前内容\n', { sha256: hex(enc.encode('# 磁盘上的旧内容\n')) }));
    const badge = await settledBadge();
    expect(badge.getAttribute('data-verify')).toBe('mismatch');
    expect(badge.getAttribute('role')).toBe('alert');
    expect(within(badge).getByText(VERIFY_TEXT.mismatch)).toBeTruthy();
    expect(screen.queryByText(VERIFY_TEXT.match)).toBeNull();
    expect(screen.getByTestId('artifact-sha-computed').className).toContain('is-mismatch');
  });

  it('utf8Lossy = true → 标注「无法复算（含非 UTF-8 字节）」，绝不宣称一致', async () => {
    renderPanel(
      textArtifact('docs/legacy-gbk.txt', 'legacy export\n\uFFFD\uFFFD\uFFFD\uFFFD\n', {
        utf8Lossy: true,
        sha256: 'c'.repeat(64),
      }),
    );
    const badge = await settledBadge();
    expect(badge.getAttribute('data-verify')).toBe('lossy');
    expect(within(badge).getByText(VERIFY_TEXT.lossy)).toBeTruthy();
    expect(screen.queryByText(VERIFY_TEXT.match)).toBeNull();
    expect(screen.queryByTestId('artifact-sha-computed')).toBeNull();
    expect(screen.getByTestId('artifact-code')).toBeTruthy(); // 内容仍可只读查看
  });

  it('truncated = true → 不报错，提示「已截断（前端未复算，SHA-256 为后端全文件哈希）」', async () => {
    const preview = 'a'.repeat(4096);
    renderPanel(
      textArtifact('logs/build-full.log', preview, {
        bytes: 3 * MiB,
        sha256: 'd'.repeat(64),
        truncated: true,
      }),
    );
    const badge = await settledBadge();
    expect(badge.getAttribute('data-verify')).toBe('truncated');
    expect(within(badge).getByText(VERIFY_TEXT.truncated)).toBeTruthy();
    expect(badge.textContent).toContain('2.0 MiB');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('artifact-sha').textContent).toBe('d'.repeat(64));
    expect(screen.queryByTestId('artifact-sha-computed')).toBeNull();
    expect(screen.getByText(/已截断：仅显示前 2\.0 MiB（全文件 3\.0 MiB）/)).toBeTruthy();
    expect(LIMITS.artifactTextPreviewMaxBytes).toBe(2 * MiB);
  });

  it('读取失败显示 ErrorCard，可重新读取', async () => {
    fake.ipc.artifactRead.mockRejectedValueOnce({ code: 'NOT_FOUND', message: '文件不存在：gone.md', retryable: false });
    fake.ipc.artifactRead.mockImplementation(async () => textArtifact('gone.md', 'back\n'));
    render(<ArtifactPreviewPanel target={target('gone.md')} />);
    const retry = await screen.findByRole('button', { name: /重新读取/ });
    expect(screen.getByText('NOT_FOUND')).toBeTruthy();
    fireEvent.click(retry);
    await settledBadge();
    expect(fake.ipc.artifactRead).toHaveBeenCalledTimes(2);
  });
});

describe('ArtifactPreviewPanel · 图片 / SVG / 二进制', () => {
  it('图片 base64 → <img src="data:image/png;base64,…" alt=相对路径>，onLoad 读像素尺寸，解码字节复算一致', async () => {
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 1, 2, 3]);
    const content = imageArtifact('assets/brand/app-icon-64.png', 'image/png', bytes);
    const { container } = renderPanel(content);

    const img = await screen.findByRole('img', { name: 'assets/brand/app-icon-64.png' });
    expect(img.getAttribute('src')).toBe(`data:image/png;base64,${content.content}`);
    expect(screen.getByTestId('artifact-dims').textContent).toBe('读取像素尺寸…');
    Object.defineProperty(img, 'naturalWidth', { value: 64, configurable: true });
    Object.defineProperty(img, 'naturalHeight', { value: 48, configurable: true });
    fireEvent.load(img);
    expect(screen.getByTestId('artifact-dims').textContent).toBe('64 × 48 px');

    const badge = await settledBadge();
    expect(badge.getAttribute('data-verify')).toBe('match');
    expect(within(badge).getByText(VERIFY_TEXT.match)).toBeTruthy();
    expect(screen.getByTestId('artifact-sha-computed').textContent).toBe(hex(bytes));
    expect(container.querySelector('.ap-stage')).toBeTruthy();
    expect(screen.queryByTestId('artifact-code')).toBeNull();
  });

  it('SVG（含 <script> / onload）只经 <img src="data:image/svg+xml;base64,…"> 只读渲染：DOM 中没有内联 XML 与脚本', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" onload="alert(\'svg-onload\')">' +
      '<script>alert(\'svg-script\')</script><rect width="16" height="16" fill="black"/></svg>';
    const bytes = enc.encode(svg);
    const content = imageArtifact('assets/brand/unsafe-script.svg', 'image/svg+xml', bytes);
    const { container } = renderPanel(content);

    const img = await screen.findByRole('img', { name: 'assets/brand/unsafe-script.svg' });
    expect(img.tagName).toBe('IMG');
    expect(img.getAttribute('src')?.startsWith('data:image/svg+xml;base64,')).toBe(true);
    expect(img.className).toContain('is-svg');
    expect(screen.getByText(/SVG 仅以 <img> 只读渲染/)).toBeTruthy();

    // DOM 中的 <svg> 只能是 Lucide 图标（class 含 ico）；没有 <script> / onload，原文也不以明文出现在 DOM 中
    for (const el of Array.from(container.querySelectorAll('svg'))) {
      expect(el.getAttribute('class') ?? '').toContain('ico');
    }
    expect(container.querySelector('svg:not(.ico)')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('[onload]')).toBeNull();
    expect(container.innerHTML).not.toContain('svg-script');
    expect(container.innerHTML).not.toContain('<script');

    const badge = await settledBadge();
    expect(badge.getAttribute('data-verify')).toBe('match');
  });

  it('图片超过 8 MiB（content = null、truncated = true）：不渲染 <img>，只显示元信息卡片', async () => {
    const { container } = renderPanel({
      projectId: 'p-1',
      relPath: 'assets/renders/hero-8k.png',
      bytes: 9.5 * MiB,
      sha256: 'e'.repeat(64),
      mime: 'image/png',
      kind: 'image',
      encoding: null,
      content: null,
      truncated: true,
      utf8Lossy: false,
    });
    const badge = await settledBadge();
    expect(badge.getAttribute('data-verify')).toBe('oversize');
    expect(within(badge).getByText(VERIFY_TEXT.oversize)).toBeTruthy();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByTestId('artifact-image-meta').textContent).toContain('8.0 MiB');
    expect(screen.getByText(/9\.5 MiB/)).toBeTruthy();
    expect(screen.getByTestId('artifact-sha').textContent).toBe('e'.repeat(64));
  });

  it('二进制：只显示大小 / MIME / 后端全文件 SHA-256（一键复制）与只读说明，不解码、不渲染', async () => {
    const sha = 'f'.repeat(64);
    const { container } = renderPanel({
      projectId: 'p-1',
      relPath: 'assets/fixture.bin',
      bytes: 10,
      sha256: sha,
      mime: 'application/octet-stream',
      kind: 'binary',
      encoding: null,
      content: null,
      truncated: false,
      utf8Lossy: false,
    });
    const badge = await settledBadge();
    expect(badge.getAttribute('data-verify')).toBe('binary');
    expect(screen.getByText('application/octet-stream · binary')).toBeTruthy();
    expect(screen.getByText('10 B')).toBeTruthy();
    expect(screen.getByTestId('artifact-binary').textContent).toContain('不做文本解码');
    expect(container.querySelector('img')).toBeNull();
    expect(screen.queryByTestId('artifact-code')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /复制 SHA-256/ }));
    await waitFor(() => expect(fake.writeText).toHaveBeenCalledWith(sha));
    await waitFor(() => expect(screen.getAllByText('已复制').length).toBeGreaterThan(0));
  });
});

describe('ArtifactPreviewPanel · 快捷操作', () => {
  it('复制路径；引用到 Composer：当前会话同项目时加入草稿 @引用（去重、按钮态与 Toast 反馈）', async () => {
    renderPanel(textArtifact('docs/architecture.md', '# 架构\n'));
    await settledBadge();

    fireEvent.click(screen.getByRole('button', { name: /复制路径/ }));
    await waitFor(() => expect(fake.writeText).toHaveBeenCalledWith('docs/architecture.md'));

    const quote = screen.getByRole('button', { name: /引用到 Composer/ });
    expect((quote as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(quote);
    expect(useComposerStore.getState().drafts['s-1']?.refs).toEqual(['docs/architecture.md']);
    const on = screen.getByRole('button', { name: /已引用/ });
    expect(on.getAttribute('aria-pressed')).toBe('true');
    expect(useToastStore.getState().toasts[0]).toMatchObject({ tone: 'success', title: '已加入 @引用' });

    fireEvent.click(on);
    expect(useComposerStore.getState().drafts['s-1']?.refs).toEqual(['docs/architecture.md']);
    expect(useToastStore.getState().toasts[0]).toMatchObject({ tone: 'info', title: '已在 @引用 中' });
  });

  it('当前会话属于其他项目 / 未选会话：「引用到 Composer」置灰并说明原因', async () => {
    seedWorkspace('s-9');
    const { unmount } = renderPanel(textArtifact('README.md', '# readme\n'));
    await settledBadge();
    const quote = screen.getByRole('button', { name: /引用到 Composer/ }) as HTMLButtonElement;
    expect(quote.disabled).toBe(true);
    expect(quote.title).toBe(REF_BLOCKED_OTHER_PROJECT);
    unmount();

    seedWorkspace(null);
    renderPanel(textArtifact('README.md', '# readme\n'));
    await settledBadge();
    const blocked = screen.getByRole('button', { name: /引用到 Composer/ }) as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    expect(blocked.title).toBe(REF_BLOCKED_NO_SESSION);
    expect(useComposerStore.getState().drafts).toEqual({});
  });
});
