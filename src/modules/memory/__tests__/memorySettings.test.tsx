/**
 * memory · 结构规则检查（ast-grep 来源）设置：以后端卡交付的 m4HardCheck / m4FeatureSettings mock 驱动。
 *
 * - 外部安装的「主.次」版本号与附带版本不一致时单选项禁用、不可选用；
 * - 选择外部安装先打开确认，完整复述路径、版本与 SHA-256，确认后写入 memory.astGrep（source = external）；
 * - 切回附带版本直接写入 source = bundled。
 */

import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ipc } from '../../../ipc/client';
import type { SettingsSectionContext } from '../../../kernel/slotContexts';
import MemorySettings, { externalSelectable } from '../MemorySettings';

type Settings = Awaited<ReturnType<typeof ipc.settingsGet>>;

const SAME = { path: '/usr/local/bin/sg', version: '0.51.2', sha256: 'ab'.repeat(32) };
const OTHER = { path: '/opt/tools/sg', version: '0.52.0', sha256: 'cd'.repeat(32) };

async function installBackend() {
  const { createFeatureSettingsMock } = await vi.importActual<typeof import('../../../ipc/mock/m4FeatureSettings')>(
    '../../../ipc/mock/m4FeatureSettings',
  );
  const { astGrepProbe } = await vi.importActual<typeof import('../../../ipc/mock/m4HardCheck')>('../../../ipc/mock/m4HardCheck');
  const features = createFeatureSettingsMock();
  const probe = { ...astGrepProbe(), external: [SAME, OTHER] };
  vi.spyOn(ipc, 'astGrepProbe').mockImplementation(async () => probe);
  vi.spyOn(ipc, 'settingsGet').mockImplementation(async () => ({ features: features.get() }) as unknown as Settings);
  const set = vi.spyOn(ipc, 'featureSettingSet').mockImplementation(async (req) => features.set(req));
  return { features, set, probe };
}

function ctx(readOnly = false): SettingsSectionContext {
  return { projectId: 'p-1', enabledModules: ['memory'], readOnly };
}

afterEach(() => {
  cleanup();
});

describe('结构规则检查 · ast-grep 来源', () => {
  it('主次版本号不一致的外部安装不可选用', async () => {
    const { set, probe } = await installBackend();
    const user = userEvent.setup();
    render(<MemorySettings ctx={ctx()} />);

    const bundled = (await screen.findByRole('radio', { name: /随应用附带/ })) as HTMLInputElement;
    await vi.waitFor(() => expect(bundled.checked).toBe(true));
    expect(bundled.closest('label')?.textContent).toContain(`v${probe.bundled.version}`);

    const other = screen.getByRole('radio', { name: /\/opt\/tools\/sg/ }) as HTMLInputElement;
    expect(other.disabled).toBe(true);
    expect(other.closest('label')?.textContent).toContain('不可选用');
    await user.click(other);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(set).not.toHaveBeenCalled();

    expect(externalSelectable({ version: '0.51.9' }, '0.51.4')).toBe(true);
    expect(externalSelectable({ version: '0.52.0' }, '0.51.4')).toBe(false);
    expect(externalSelectable({ version: '1.51.4' }, '0.51.4')).toBe(false);
    expect(externalSelectable({ version: 'unknown' }, '0.51.4')).toBe(false);
  });

  it('选择外部安装：确认框复述路径、版本与 SHA-256，确认后写入 memory.astGrep（external）', async () => {
    const { features, set } = await installBackend();
    const user = userEvent.setup();
    render(<MemorySettings ctx={ctx()} />);

    const same = (await screen.findByRole('radio', { name: /\/usr\/local\/bin\/sg/ })) as HTMLInputElement;
    await vi.waitFor(() => expect(same.disabled).toBe(false));
    await user.click(same);

    const gate = screen.getByRole('alertdialog');
    expect(within(gate).getByTestId('ast-grep-confirm-path').textContent).toBe(SAME.path);
    expect(within(gate).getByTestId('ast-grep-confirm-version').textContent).toBe(SAME.version);
    expect(within(gate).getByTestId('ast-grep-confirm-sha256').textContent).toBe(SAME.sha256);
    expect(set).not.toHaveBeenCalled();

    await user.click(within(gate).getByRole('button', { name: '确认改用外部 ast-grep' }));
    expect(set).toHaveBeenCalledWith({
      key: 'memory.astGrep',
      value: { v: 1, source: 'external', path: SAME.path, sha256: SAME.sha256, version: SAME.version, confirmedAt: expect.any(Number) },
    });
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(features.get().astGrep).toMatchObject({ source: 'external', path: SAME.path, sha256: SAME.sha256, version: SAME.version });
    await vi.waitFor(() => expect((screen.getByRole('radio', { name: /\/usr\/local\/bin\/sg/ }) as HTMLInputElement).checked).toBe(true));

    // 切回附带版本：直接写入 bundled
    await user.click(screen.getByRole('radio', { name: /随应用附带/ }));
    expect(set).toHaveBeenLastCalledWith({ key: 'memory.astGrep', value: { v: 1, source: 'bundled' } });
    await vi.waitFor(() => expect(features.get().astGrep).toEqual({ source: 'bundled' }));
  });

  it('取消确认：不写入设置', async () => {
    const { set } = await installBackend();
    const user = userEvent.setup();
    render(<MemorySettings ctx={ctx()} />);
    const same = (await screen.findByRole('radio', { name: /\/usr\/local\/bin\/sg/ })) as HTMLInputElement;
    await vi.waitFor(() => expect(same.disabled).toBe(false));
    await user.click(same);
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(set).not.toHaveBeenCalled();
  });
});
