/**
 * memory · 注册行为与降级提示。
 *
 * - enabledModules 含 memory：设置区出现结构规则检查、节点对话框出现「记忆」页签，不出现降级提示；
 * - enabledModules 非空但不含 memory：不出现任何记忆业务扩展，设置区只出现「记忆模块未装配」；
 * - enabledModules 为空（未就绪 / 读取失败）：与其他模块一样完全不出现；
 * - 降级提示不发起任何 IPC；样式表颜色只用设计令牌。
 */

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ipc } from '../../../ipc/client';
import { UI_SLOTS, clearUiExtensionsForTest, getExtensionsForSlot, type UiSlot } from '../../../kernel/extensions';
import type { SlotContextMap } from '../../../kernel/slotContexts';
import { register } from '../index';
import MemoryUnassembled from '../MemoryUnassembled';

function ctxFor(enabledModules: readonly string[]): SlotContextMap[UiSlot] {
  return {
    projectId: 'p-1',
    enabledModules,
    readOnly: false,
    part: 'label',
    activeTabId: 'pool',
    selectTab: () => undefined,
    selectedDeviceId: null,
    selectDevice: () => undefined,
  } as unknown as SlotContextMap[UiSlot];
}

function ids(slot: UiSlot, enabledModules: readonly string[]): string[] {
  return getExtensionsForSlot(slot, ctxFor(enabledModules)).map(({ id }) => id);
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

beforeEach(() => {
  clearUiExtensionsForTest();
  register();
});

afterEach(() => {
  cleanup();
  clearUiExtensionsForTest();
});

describe('记忆模块 · 注册与降级提示', () => {
  it('在位：注册结构规则检查与「记忆」页签，不出现降级提示', () => {
    expect(ids('settings.section', ['memory'])).toEqual(['memory.ast-grep']);
    expect(ids('nodes-modal.tab', ['memory'])).toEqual(['memory.tab']);
  });

  it('缺席（后端已就绪）：不注册任何记忆业务扩展，设置区只出现「记忆模块未装配」', () => {
    const enabled = ['gates', 'drivers', 'context'];
    for (const slot of UI_SLOTS) {
      expect(ids(slot, enabled)).toEqual(slot === 'settings.section' ? ['memory.unassembled'] : []);
    }
  });

  it('未就绪（enabledModules 为空）：所有插槽都不出现', () => {
    for (const slot of UI_SLOTS) expect(ids(slot, [])).toEqual([]);
  });

  it('降级提示只读展示「记忆模块未装配」，不发起任何 IPC', () => {
    const calls = [
      vi.spyOn(ipc, 'memoryCandidatesList'),
      vi.spyOn(ipc, 'memoryItemsList'),
      vi.spyOn(ipc, 'astGrepProbe'),
      vi.spyOn(ipc, 'settingsGet'),
    ];
    render(<MemoryUnassembled />);
    expect(screen.getByTestId('memory-unassembled').textContent).toContain('记忆模块未装配');
    expect(screen.queryByRole('button')).toBeNull();
    for (const call of calls) expect(call).not.toHaveBeenCalled();
  });

  it('样式表颜色只用设计令牌', async () => {
    const css = await readSource('../memory.css');
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
  });
});
