/**
 * FE-08 `<Unrecorded>` 与计数三态（CP §8.4「未记录」铁律 · C-04 未知值绝不写 0）。
 *
 * - `null` / `undefined` / `''` →「未记录」；真实数值 `0` 照常显示 `0`。
 * - 计数类字段结合 parserCaps 三态：unsupported（能力位 false，0 也是假零）/ unrecorded（值缺失）/ recorded（含 0）。
 */

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ParserCapabilities } from '../../../ipc/types';
import {
  UNRECORDED_LABEL,
  Unrecorded,
  UnrecordedCount,
  isUnrecordedValue,
  resolveCount,
} from '../../common/Unrecorded';

const CAPS_ALL: ParserCapabilities = { file: true, mcp: true, skill: true, usage: true, duration: true };
const CAPS_NO_MCP: ParserCapabilities = { ...CAPS_ALL, mcp: false };

afterEach(() => {
  cleanup();
});

describe('<Unrecorded> · 缺失值显示「未记录」', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['空串', ''],
  ])('%s →「未记录」', (_label, value) => {
    const { container } = render(<Unrecorded value={value} />);
    expect(container.textContent).toBe(UNRECORDED_LABEL);
    expect(UNRECORDED_LABEL).toBe('未记录');
    const marker = container.querySelector('.unrecorded');
    expect(marker).not.toBeNull();
    expect(marker?.getAttribute('data-unrecorded')).toBe('missing');
  });

  it('真实数值 0 照常显示 0（不是缺失）', () => {
    const { container } = render(<Unrecorded value={0} />);
    expect(container.textContent).toBe('0');
    expect(container.querySelector('.unrecorded')).toBeNull();
  });

  it('已记录时优先渲染 children（如格式化时间）；缺失时忽略 children', () => {
    const recorded = render(
      <Unrecorded value={1795575480000}>
        <time>2026-11-25 10:58</time>
      </Unrecorded>,
    );
    expect(recorded.container.textContent).toBe('2026-11-25 10:58');
    cleanup();

    const missing = render(
      <Unrecorded value={null} reason="后端尚未记录">
        <time>不应出现</time>
      </Unrecorded>,
    );
    expect(missing.container.textContent).toBe('未记录');
    expect(missing.container.querySelector('.unrecorded')?.getAttribute('title')).toBe('后端尚未记录');
  });

  it('isUnrecordedValue：null / undefined / "" / NaN 为缺失；0、false、"0" 不是', () => {
    expect([null, undefined, '', Number.NaN, Number.POSITIVE_INFINITY].map(isUnrecordedValue)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect([0, -0, false, '0', ' '].map(isUnrecordedValue)).toEqual([false, false, false, false, false]);
  });
});

describe('resolveCount · 计数类字段三态（parserCaps）', () => {
  it('能力位 false → unsupported（即使数据是 0 也不显示，0 是假零）', () => {
    expect(resolveCount(0, CAPS_NO_MCP, 'mcp')).toEqual({ state: 'unsupported', value: null });
    expect(resolveCount(3, CAPS_NO_MCP, 'mcp')).toEqual({ state: 'unsupported', value: null });
  });

  it('能力位 true：数字（含 0）→ recorded；缺失 → unrecorded', () => {
    expect(resolveCount(0, CAPS_ALL, 'file')).toEqual({ state: 'recorded', value: 0 });
    expect(resolveCount(7, CAPS_ALL, 'file')).toEqual({ state: 'recorded', value: 7 });
    expect(resolveCount(null, CAPS_ALL, 'file')).toEqual({ state: 'unrecorded', value: null });
    expect(resolveCount(undefined, CAPS_ALL, 'file')).toEqual({ state: 'unrecorded', value: null });
    expect(resolveCount('', CAPS_ALL, 'file')).toEqual({ state: 'unrecorded', value: null });
  });

  it('能力未知（caps 缺省 / null）：只按值判定，0 仍是 0', () => {
    expect(resolveCount(0)).toEqual({ state: 'recorded', value: 0 });
    expect(resolveCount(0, null, 'skill')).toEqual({ state: 'recorded', value: 0 });
    expect(resolveCount(null, null, 'skill')).toEqual({ state: 'unrecorded', value: null });
  });
});

describe('<UnrecordedCount>', () => {
  it('三态渲染：unsupported / unrecorded →「未记录」并标注原因；recorded 显示真实值（含 0）', () => {
    const { container } = render(
      <ul>
        <li data-case="unsupported">
          <UnrecordedCount value={0} caps={CAPS_NO_MCP} cap="mcp" />
        </li>
        <li data-case="unrecorded">
          <UnrecordedCount value={null} caps={CAPS_ALL} cap="file" />
        </li>
        <li data-case="zero">
          <UnrecordedCount value={0} caps={CAPS_ALL} cap="skill" />
        </li>
        <li data-case="formatted">
          <UnrecordedCount value={1234} caps={CAPS_ALL} cap="duration" format={(v) => `${v} ms`} />
        </li>
      </ul>,
    );
    const cell = (name: string): Element => {
      const el = container.querySelector(`[data-case="${name}"]`);
      if (!el) throw new Error(name);
      return el;
    };
    expect(cell('unsupported').textContent).toBe('未记录');
    expect(cell('unsupported').querySelector('[data-unrecorded="unsupported"]')?.getAttribute('title')).toContain(
      'parserCaps = false',
    );
    expect(cell('unrecorded').textContent).toBe('未记录');
    expect(cell('unrecorded').querySelector('[data-unrecorded="unrecorded"]')).not.toBeNull();
    expect(cell('zero').textContent).toBe('0');
    expect(cell('zero').querySelector('.unrecorded')).toBeNull();
    expect(cell('formatted').textContent).toBe('1234 ms');
  });
});
