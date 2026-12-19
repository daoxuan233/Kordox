/**
 * race · 战绩与周汇总：以后端卡交付的 m4RaceReport / m4FeatureSettings mock 驱动。
 *
 * - 关闭态（技术报告未开启）：只展示结论；复制 / 导出控件为 null，快捷键 / 右键旁路不触发剪贴板写入或导出（0 次）；
 * - 开启态：完整战绩，「复制战绩」写入服务端分享文本，「导出 .md」生成文件；
 * - 周汇总只读，无复制 / 导出；任何状态都没有推广或品牌标识。
 */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBackend, ipc } from '../../../ipc/client';
import type { RaceReportDto, RaceReportGetResult } from '../../../ipc/types';
import { RaceReports } from '../RaceReports';

type FeatureSettingsMock = ReturnType<typeof import('../../../ipc/mock/m4FeatureSettings').createFeatureSettingsMock>;

const fail = (code: string, message: string): never => {
  throw { code, message, retryable: false };
};

const SHARE_TEXT = '## 竞速战绩\n\n胜出：seat-1';

function seat(seatId: string, won: boolean): RaceReportDto['seats'][number] {
  return {
    seatId,
    family: won ? 'family-a' : 'family-b',
    provider: 'provider-x',
    effort: null,
    gate: won ? 'passed' : 'failed',
    scorePermille: won ? 912 : 455,
    validOpponentTests: 3,
    diffLines: 42,
    costTokens: 12_000,
    durationMs: 64_000,
    rank: won ? 1 : 2,
    won,
  };
}

const REPORT: RaceReportDto = {
  mutationScorePermille: null,
  schema: 'race.report.v1',
  date: '2026-12-17',
  window: null,
  outcome: 'winner',
  windowEnded: true,
  seats: [seat('seat-1', true), seat('seat-2', false)],
  tests: { valid: 4, flaky: 0, invalid: 1 },
  adversarialInsufficient: false,
  winner: { entryId: 'entry-1', queueEntryId: null },
  evidence: null,
  truncated: false,
};

async function installBackend(): Promise<FeatureSettingsMock> {
  const { createFeatureSettingsMock } = await vi.importActual<typeof import('../../../ipc/mock/m4FeatureSettings')>(
    '../../../ipc/mock/m4FeatureSettings',
  );
  const { createRaceReportMock } = await vi.importActual<typeof import('../../../ipc/mock/m4RaceReport')>(
    '../../../ipc/mock/m4RaceReport',
  );
  const features = createFeatureSettingsMock();
  const reports = createRaceReportMock(
    () => features.get().evidenceReport.enabled,
    fail,
    new Map([['race-1', { report: REPORT, shareText: SHARE_TEXT }]]),
  );
  vi.spyOn(ipc, 'raceReportGet').mockImplementation(async (req) => reports.race_report_get(req));
  vi.spyOn(ipc, 'raceWeeklyGet').mockImplementation(async (req) => reports.race_weekly_get(req));
  return features;
}

function installSinks() {
  const writeText = vi.fn(async (_text: string) => undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true, writable: true });
  const createObjectURL = vi.fn((_blob: Blob) => 'blob:race');
  Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true, writable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true, writable: true });
  const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  return { writeText, createObjectURL, anchorClick };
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

describe('竞速战绩 · 关闭态', () => {
  it('切换运行立即清除旧战绩和按钮，关闭态不会被迟到的开态战绩覆盖', async () => {
    const features = await installBackend();
    const { rerender } = render(<RaceReports projectId="p-1" requestedRunId="race-1" />);
    await screen.findByRole('button', { name: '复制战绩' });
    let finish!: (value: RaceReportGetResult) => void;
    vi.mocked(ipc.raceReportGet).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    rerender(<RaceReports projectId="p-1" requestedRunId="race-2" />);
    expect(screen.queryByTestId('race-report-full')).toBeNull();
    expect(screen.queryByRole('button', { name: /复制|导出/ })).toBeNull();
    features.set({ key: 'evidence.report', value: { v: 1, enabled: false } });
    rerender(<RaceReports projectId="p-1" requestedRunId="race-1" />);
    await screen.findByTestId('race-report-brief');
    await act(async () => finish({ report: REPORT, reportState: 'enabled', shareText: SHARE_TEXT }));
    expect(screen.getByTestId('race-report-brief')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /复制|导出/ })).toBeNull();
  });

  it('跨项目读取失败不保留旧战绩、导出入口或汇总', async () => {
    await installBackend();
    const { rerender } = render(<RaceReports projectId="p-1" requestedRunId="race-1" />);
    await screen.findByTestId('race-report-full');
    await screen.findByText(/共 0 场竞速/);
    vi.mocked(ipc.raceReportGet).mockRejectedValueOnce(new Error('offline'));
    vi.mocked(ipc.raceWeeklyGet).mockRejectedValueOnce(new Error('offline'));
    rerender(<RaceReports projectId="p-2" requestedRunId="race-2" />);
    expect(screen.queryByText(/共 0 场竞速/)).toBeNull();
    expect(screen.queryByTestId('race-report-full')).toBeNull();
    expect(await screen.findAllByRole('alert')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /复制|导出/ })).toBeNull();
  });

  it('只展示结论：复制 / 导出控件为 null，快捷键与右键旁路调用 0 次；周汇总也没有复制 / 导出', async () => {
    const features = await installBackend();
    features.set({ key: 'evidence.report', value: { v: 1, enabled: false } });
    const user = userEvent.setup();
    const sinks = installSinks();
    const invoke = vi.spyOn(await getBackend(), 'invoke');
    const exportBundle = vi.spyOn(ipc, 'orchExportBundle');
    vi.stubGlobal('fetch', vi.fn());
    Object.defineProperty(navigator, 'share', { configurable: true, value: vi.fn() });
    render(<RaceReports projectId="p-1" requestedRunId="race-1" />);

    const brief = await screen.findByTestId('race-report-brief');
    expect(brief.textContent).toContain('已决出胜者');
    expect(brief.textContent).toContain('seat-1');
    expect(screen.getByTestId('race-report').getAttribute('data-report-state')).toBe('disabled');
    expect(screen.queryByTestId('race-report-full')).toBeNull();
    expect(screen.queryByRole('button', { name: /复制|导出/ })).toBeNull();
    expect(screen.queryByRole('table', { name: '各席位战绩' })).toBeNull();

    const report = screen.getByTestId('race-report');
    await user.click(brief);
    fireEvent.keyDown(report, { key: 'c', ctrlKey: true });
    fireEvent.keyDown(report, { key: 's', ctrlKey: true });
    fireEvent.contextMenu(report);
    fireEvent.copy(report);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(sinks.writeText).toHaveBeenCalledTimes(0);
    expect(exportBundle).toHaveBeenCalledTimes(0);
    expect(invoke).toHaveBeenCalledTimes(0);
    expect(fetch).toHaveBeenCalledTimes(0);
    expect(navigator.share).toHaveBeenCalledTimes(0);
    expect(sinks.createObjectURL).toHaveBeenCalledTimes(0);
    expect(sinks.anchorClick).toHaveBeenCalledTimes(0);

    const weekly = await screen.findByTestId('race-weekly');
    await vi.waitFor(() => expect(weekly.textContent).toContain('共 0 场竞速'));
    expect(within(weekly).queryByRole('button', { name: /复制|导出/ })).toBeNull();
  });
});

describe('竞速战绩 · 开启态', () => {
  it('完整战绩；复制战绩写入分享文本，导出 .md 生成文件；无推广或品牌标识', async () => {
    await installBackend();
    const user = userEvent.setup();
    const sinks = installSinks();
    render(<RaceReports projectId="p-1" requestedRunId="race-1" />);

    const full = await screen.findByTestId('race-report-full');
    expect(within(full).getByRole('table', { name: '各席位战绩' })).toBeTruthy();
    expect(full.textContent).toContain('91.2%');
    await user.click(within(full).getByRole('button', { name: '复制战绩' }));
    expect(sinks.writeText).toHaveBeenCalledWith(SHARE_TEXT);
    await user.click(within(full).getByRole('button', { name: '导出 .md' }));
    expect(sinks.createObjectURL).toHaveBeenCalledTimes(1);
    expect(sinks.anchorClick).toHaveBeenCalledTimes(1);

    const text = document.body.textContent ?? '';
    expect(text).not.toMatch(/Kordox|badge|徽标|推广|认证/i);
  });

  it('按运行编号查询：没有战绩时给出说明', async () => {
    await installBackend();
    const user = userEvent.setup();
    render(<RaceReports projectId="p-1" requestedRunId={null} />);
    await user.type(screen.getByLabelText('运行编号'), 'race-404');
    await user.click(screen.getByRole('button', { name: '查看战绩' }));
    expect(await screen.findByText(/该运行暂无战绩/)).toBeTruthy();
    expect(ipc.raceReportGet).toHaveBeenCalledWith({ runId: 'race-404' });
  });
});
