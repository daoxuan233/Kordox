/**
 * race · 「路由学习」两个开关：经 feature_setting_set（routing.learning）写入，以后端卡交付的 m4FeatureSettings mock 驱动。
 *
 * - 建议关闭时自动采用不可开启（开关禁用），关闭建议会同时关闭自动采用；
 * - 任何一次写入都不会出现 { suggest: false, auto: true }。
 */

import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ipc } from '../../../ipc/client';
import type { SettingsSectionContext } from '../../../kernel/slotContexts';
import RoutingLearningSettings, { routingLearningValue } from '../RoutingLearningSettings';

type Settings = Awaited<ReturnType<typeof ipc.settingsGet>>;

async function installBackend() {
  const { createFeatureSettingsMock } = await vi.importActual<typeof import('../../../ipc/mock/m4FeatureSettings')>(
    '../../../ipc/mock/m4FeatureSettings',
  );
  const features = createFeatureSettingsMock();
  const set = vi.spyOn(ipc, 'featureSettingSet').mockImplementation(async (req) => features.set(req));
  vi.spyOn(ipc, 'settingsGet').mockImplementation(async () => ({ features: features.get() }) as unknown as Settings);
  return { features, set };
}

function ctx(readOnly = false): SettingsSectionContext {
  return { projectId: 'p-1', enabledModules: ['race'], readOnly };
}

afterEach(() => {
  cleanup();
});

describe('路由学习 · 开关', () => {
  it('两开关调用 feature_setting_set；关闭建议时自动采用同时关闭并禁用；从不发送 { suggest: false, auto: true }', async () => {
    const { features, set } = await installBackend();
    const user = userEvent.setup();
    render(<RoutingLearningSettings ctx={ctx()} />);

    const suggest = (await screen.findByRole('switch', { name: '按历史战绩给出路由建议' })) as HTMLInputElement;
    const auto = screen.getByRole('switch', { name: '自动采用高置信建议' }) as HTMLInputElement;
    await vi.waitFor(() => expect(suggest.checked).toBe(true));
    expect(auto.checked).toBe(false);
    expect(auto.disabled).toBe(false);

    await user.click(auto);
    expect(set).toHaveBeenLastCalledWith({ key: 'routing.learning', value: { v: 1, suggest: true, auto: true } });
    await vi.waitFor(() => expect(auto.checked).toBe(true));
    expect(features.get().routingLearning).toEqual({ suggest: true, auto: true, mode: 'auto' });

    await user.click(suggest);
    expect(set).toHaveBeenLastCalledWith({ key: 'routing.learning', value: { v: 1, suggest: false, auto: false } });
    await vi.waitFor(() => expect(suggest.checked).toBe(false));
    expect(auto.checked).toBe(false);
    expect(auto.disabled).toBe(true);

    // 禁用中的自动采用开关点击无效
    await user.click(auto);
    expect(set).toHaveBeenCalledTimes(2);

    await user.click(suggest);
    expect(set).toHaveBeenLastCalledWith({ key: 'routing.learning', value: { v: 1, suggest: true, auto: false } });
    expect(features.get().routingLearning.mode).toBe('suggest');

    for (const [req] of set.mock.calls) {
      const value = req.value as { suggest: boolean; auto: boolean };
      expect(value.suggest === false && value.auto === true).toBe(false);
    }
  });

  it('写入值统一收口：建议关闭时自动采用恒为 false', () => {
    expect(routingLearningValue(false, true)).toEqual({ v: 1, suggest: false, auto: false });
    expect(routingLearningValue(true, true)).toEqual({ v: 1, suggest: true, auto: true });
    expect(routingLearningValue(true, false)).toEqual({ v: 1, suggest: true, auto: false });
  });

  it('只读时两个开关都不可修改', async () => {
    const { set } = await installBackend();
    render(<RoutingLearningSettings ctx={ctx(true)} />);
    const suggest = (await screen.findByRole('switch', { name: '按历史战绩给出路由建议' })) as HTMLInputElement;
    await vi.waitFor(() => expect(suggest.checked).toBe(true));
    expect(suggest.disabled).toBe(true);
    expect((screen.getByRole('switch', { name: '自动采用高置信建议' }) as HTMLInputElement).disabled).toBe(true);
    expect(set).not.toHaveBeenCalled();
  });
});
