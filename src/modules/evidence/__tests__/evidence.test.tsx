/**
 * evidence · 证据报告小节与设置开关：以后端卡交付的 mock（m4Evidence / m4FeatureSettings / m4MergeQueue）驱动。
 *
 * - 关闭态：只展示摘要；复制 / 导出控件为 null，快捷键 / 右键等旁路也不会触发剪贴板写入或导出（调用 0 次）；
 * - 开启态：展示技术报告，「复制 Markdown」写入剪贴板、「导出 .md」生成文件；
 * - 设置开关经 feature_setting_set（evidence.report）写入，关闭后面板回到关闭态；
 * - 无品牌徽标；样式表颜色只用设计令牌。
 */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBackend, ipc } from '../../../ipc/client';
import type { EvidenceReportView } from '../../../ipc/types';
import type { MergeReviewPanelContext, SettingsSectionContext } from '../../../kernel/slotContexts';
import EvidencePanel from '../EvidencePanel';
import EvidenceSettings from '../EvidenceSettings';

type FeatureSettingsMock = ReturnType<typeof import('../../../ipc/mock/m4FeatureSettings').createFeatureSettingsMock>;
type Settings = Awaited<ReturnType<typeof ipc.settingsGet>>;

const fail = (code: string, message: string, detail?: unknown): never => {
  throw { code, message, detail, retryable: false };
};

const MARKDOWN = '# 证据报告\n\n- 验证 3 / 3 通过\n- 审计记录 5 条';

const VIEW: EvidenceReportView = {
  schema: 'evidence.report.v1',
  bundleSha256: '1'.repeat(64),
  integrationCommit: '2'.repeat(40),
  summary: {
    verifier: { passed: 3, total: 3 },
    adversarial: null,
    ledger: 5,
    openFindings: 0,
    contractChanges: 1,
    mutation: 'disabled',
  },
  reportState: 'enabled',
  markdown: MARKDOWN,
  markdownTruncated: false,
};

async function installBackend(sealed: ReadonlyMap<string, EvidenceReportView> = new Map([['batch-1', VIEW]])): Promise<FeatureSettingsMock> {
  const { createFeatureSettingsMock } = await vi.importActual<typeof import('../../../ipc/mock/m4FeatureSettings')>(
    '../../../ipc/mock/m4FeatureSettings',
  );
  const { createEvidenceMock } = await vi.importActual<typeof import('../../../ipc/mock/m4Evidence')>('../../../ipc/mock/m4Evidence');
  const { createMergeQueueMock } = await vi.importActual<typeof import('../../../ipc/mock/m4MergeQueue')>(
    '../../../ipc/mock/m4MergeQueue',
  );
  const features = createFeatureSettingsMock();
  const evidence = createEvidenceMock(() => features.get().evidenceReport.enabled, sealed);
  const queue = createMergeQueueMock(fail);
  vi.spyOn(ipc, 'mergeQueueGet').mockImplementation(async (req) => queue.get(req));
  vi.spyOn(ipc, 'evidenceReportGet').mockImplementation(async (req) => evidence(req));
  vi.spyOn(ipc, 'featureSettingSet').mockImplementation(async (req) => features.set(req));
  vi.spyOn(ipc, 'settingsGet').mockImplementation(async () => ({ features: features.get() }) as unknown as Settings);
  return features;
}

/** 剪贴板 / 导出探针：jsdom 没有剪贴板与 createObjectURL，统一装上可计数的替身。 */
function installSinks() {
  const writeText = vi.fn(async (_text: string) => undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true, writable: true });
  const createObjectURL = vi.fn((_blob: Blob) => 'blob:evidence');
  const revokeObjectURL = vi.fn((_url: string) => undefined);
  Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true, writable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true, writable: true });
  const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  return { writeText, createObjectURL, anchorClick };
}

function panelCtx(): MergeReviewPanelContext {
  return {
    projectId: 'p-1',
    enabledModules: ['evidence'],
    runId: 'run-1',
    cardKey: 'TC-01',
    taskCardId: 'TC-01',
    attempt: 1,
    worktreeRef: null,
    receipt: null,
  };
}

function settingsCtx(): SettingsSectionContext {
  return { projectId: 'p-1', enabledModules: ['evidence'], readOnly: false };
}

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

async function readSource(rel: string): Promise<string> {
  const fsSpec = 'node:fs';
  const urlSpec = 'node:url';
  const fs = (await import(/* @vite-ignore */ fsSpec)) as NodeFs;
  const url = (await import(/* @vite-ignore */ urlSpec)) as NodeUrl;
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
}

let clipboard: PropertyDescriptor | undefined;
let originalShare: PropertyDescriptor | undefined;

beforeEach(() => {
  originalShare = Object.getOwnPropertyDescriptor(navigator, 'share');
  clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (originalShare) Object.defineProperty(navigator, 'share', originalShare);
  else Reflect.deleteProperty(navigator, 'share');
  if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
});

describe('证据报告 · 关闭态', () => {
  it('只展示摘要：复制 / 导出控件为 null，快捷键与右键旁路也不会写剪贴板或导出', async () => {
    const features = await installBackend();
    features.set({ key: 'evidence.report', value: { v: 1, enabled: false } });
    const user = userEvent.setup();
    const sinks = installSinks();
    const invoke = vi.spyOn(await getBackend(), 'invoke');
    const exportBundle = vi.spyOn(ipc, 'orchExportBundle');
    vi.stubGlobal('fetch', vi.fn());
    Object.defineProperty(navigator, 'share', { configurable: true, value: vi.fn() });
    render(<EvidencePanel ctx={panelCtx()} />);

    const summary = await screen.findByTestId('evidence-summary');
    expect(summary.textContent).toContain('3 / 3 项通过');
    expect(screen.getByTestId('evidence-report-off')).toBeTruthy();
    const panel = screen.getByTestId('evidence-panel');
    expect(panel.getAttribute('data-report-state')).toBe('disabled');
    expect(screen.queryByRole('button', { name: /复制|导出/ })).toBeNull();
    expect(screen.queryByTestId('evidence-technical-report')).toBeNull();
    expect(panel.textContent).not.toContain('- 验证 3 / 3 通过');
    expect(panel.querySelector('pre')).toBeNull();

    // 旁路：快捷键 / 右键菜单 / 复制事件（只派发事件，不触发任何默认行为）
    await user.click(screen.getByTestId('evidence-summary'));
    fireEvent.keyDown(panel, { key: 'c', ctrlKey: true });
    fireEvent.keyDown(panel, { key: 's', ctrlKey: true });
    fireEvent.keyDown(panel, { key: 'e', ctrlKey: true, shiftKey: true });
    fireEvent.contextMenu(panel);
    fireEvent.copy(panel);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(sinks.writeText).toHaveBeenCalledTimes(0);
    expect(exportBundle).toHaveBeenCalledTimes(0);
    expect(invoke).toHaveBeenCalledTimes(0);
    expect(fetch).toHaveBeenCalledTimes(0);
    expect(navigator.share).toHaveBeenCalledTimes(0);
    expect(sinks.createObjectURL).toHaveBeenCalledTimes(0);
    expect(sinks.anchorClick).toHaveBeenCalledTimes(0);
  });

  it('证据包尚未封存：只给出说明', async () => {
    await installBackend(new Map());
    render(<EvidencePanel ctx={panelCtx()} />);
    expect(await screen.findByText('证据包尚未封存，请稍后再查看。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /复制|导出/ })).toBeNull();
  });
});

describe('证据报告 · 开启态', () => {
  it('展示技术报告；复制 Markdown 写入剪贴板，导出 .md 生成文件；无品牌徽标', async () => {
    await installBackend();
    const user = userEvent.setup();
    const sinks = installSinks();
    render(<EvidencePanel ctx={panelCtx()} />);

    const report = await screen.findByTestId('evidence-technical-report');
    expect(report.querySelector('pre')?.textContent).toBe(MARKDOWN);
    expect(screen.getByTestId('evidence-panel').getAttribute('data-report-state')).toBe('enabled');

    await user.click(within(report).getByRole('button', { name: '复制 Markdown' }));
    expect(sinks.writeText).toHaveBeenCalledWith(MARKDOWN);
    await user.click(within(report).getByRole('button', { name: '导出 .md' }));
    expect(sinks.createObjectURL).toHaveBeenCalledTimes(1);
    expect(sinks.anchorClick).toHaveBeenCalledTimes(1);

    const text = screen.getByTestId('evidence-panel').textContent ?? '';
    expect(text).not.toMatch(/Kordox|badge|徽标|认证|推广/i);
  });
});

describe('证据报告 · 设置开关', () => {
  it('保存关闭后原面板立即仅保留摘要，重新开启后重新读取', async () => {
    await installBackend();
    const user = userEvent.setup();
    render(<><EvidenceSettings ctx={settingsCtx()} /><EvidencePanel ctx={panelCtx()} /></>);
    const panel = screen.getByTestId('evidence-panel');
    const toggle = screen.getByRole('switch');
    await screen.findByRole('button', { name: '复制 Markdown' });
    expect(screen.getByRole('button', { name: '导出 .md' })).toBeTruthy();
    expect(panel.querySelector('pre')?.textContent).toBe(MARKDOWN);
    await user.click(toggle);
    expect(screen.getByTestId('evidence-panel')).toBe(panel);
    expect(screen.getByTestId('evidence-summary').textContent).toContain('3 / 3 项通过');
    expect(panel.getAttribute('data-report-state')).toBe('disabled');
    expect(panel.querySelector('pre')).toBeNull();
    expect(panel.textContent).not.toContain(MARKDOWN);
    expect(screen.queryByRole('button', { name: /复制|导出/ })).toBeNull();
    await user.click(toggle);
    expect(await screen.findByRole('button', { name: '复制 Markdown' })).toBeTruthy();
    expect(ipc.evidenceReportGet).toHaveBeenCalledTimes(2);
  });

  it('关闭前在途的报告迟到也不能恢复正文', async () => {
    await installBackend();
    let finish!: (value: { view: EvidenceReportView }) => void;
    vi.mocked(ipc.evidenceReportGet).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const user = userEvent.setup();
    render(<><EvidenceSettings ctx={settingsCtx()} /><EvidencePanel ctx={panelCtx()} /></>);
    await vi.waitFor(() => expect(ipc.evidenceReportGet).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('switch'));
    await screen.findByTestId('evidence-report-off');
    await act(async () => finish({ view: VIEW }));
    expect(screen.queryByTestId('evidence-technical-report')).toBeNull();
    expect(screen.queryByRole('button', { name: /复制|导出/ })).toBeNull();
  });

  it('开关经 feature_setting_set（evidence.report）写入；关闭后面板回到关闭态', async () => {
    await installBackend();
    const set = vi.mocked(ipc.featureSettingSet);
    const user = userEvent.setup();
    const { unmount } = render(<EvidenceSettings ctx={settingsCtx()} />);

    const toggle = await screen.findByRole('switch', { name: '证据技术报告' });
    await vi.waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(true));
    await user.click(toggle);
    expect(set).toHaveBeenCalledWith({ key: 'evidence.report', value: { v: 1, enabled: false } });
    await vi.waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(false));
    unmount();

    render(<EvidencePanel ctx={panelCtx()} />);
    expect(await screen.findByTestId('evidence-report-off')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /复制|导出/ })).toBeNull();
  });

  it('只读时开关不可修改', async () => {
    await installBackend();
    render(<EvidenceSettings ctx={{ ...settingsCtx(), readOnly: true }} />);
    const toggle = (await screen.findByRole('switch', { name: '证据技术报告' })) as HTMLInputElement;
    expect(toggle.disabled).toBe(true);
  });
});

describe('证据报告 · 样式', () => {
  it('样式表颜色只用设计令牌', async () => {
    const css = await readSource('../evidence.css');
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
  });
});
