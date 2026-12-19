/**
 * FE-N3 · 能力徽章（CapabilityChips）单测：
 * - 读 / 写按 exe_caps 的沙箱声明与实测分类：原生沙箱 / 包装沙箱 / 未实测 / 弱隔离 / 未知；写入另看免交互编辑（不支持）；
 * - 联网只按后端 enforcement 分类：代理受控 / 原生开关 / 不受控；none 与未知取值都如实显示「不受控」，绝不虚报受控；
 * - 渲染：三枚徽章（读 → 写 → 联网）、语气类名、悬停说明、only 过滤；
 * - 能力标签与节点属性侧栏「槽位与执行席位」的席位徽标用词一致。
 */

import { readFileSync } from 'node:fs';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExeCaps, NetworkEnforcement, SandboxCap, SeatNetworkView } from '../../../ipc/types';
import {
  CAPABILITY_LABEL,
  CapabilityChips,
  capabilityChips,
  carrierClass,
  networkChip,
  readChip,
  writeChip,
} from '../CapabilityChips';

const STAMP = { via: 'probe:local', at: 1_760_000_000_000, probeVersion: 1 };

function verified<T>(declared: T | null, ok: boolean) {
  return { declared, declaredBy: 'spec', verified: ok ? STAMP : null };
}

function caps(sandbox: SandboxCap | null, sandboxVerified: boolean, headlessEdit: boolean | null = true): ExeCaps {
  return {
    headlessEdit: verified(headlessEdit, true),
    sandbox: verified(sandbox, sandboxVerified),
    supportsFreshSession: verified(true, true),
    supportsJsonSchema: verified(false, false),
    supportsMcp: verified(true, false),
    readsAgentsMd: verified(true, false),
    deliveries: [],
    launch: 'direct',
  };
}

const NATIVE: SandboxCap = { kind: 'native', name: 'workspace-write', flags: [] };
const WRAP: SandboxCap = { kind: 'wrappable' };
const NONE: SandboxCap = { kind: 'none' };

function view(enforcement: NetworkEnforcement, level: SeatNetworkView['level'] = 'api'): SeatNetworkView {
  return { level, hosts: [], enforcement };
}

afterEach(() => {
  cleanup();
});

describe('读 / 写：沙箱载体分类', () => {
  it.each([
    ['原生沙箱 · 已实测', NATIVE, true, 'native', '原生沙箱', 'ok'],
    ['包装沙箱 · 已实测', WRAP, true, 'wrapped', '包装沙箱', 'ok'],
    ['原生沙箱 · 未实测', NATIVE, false, 'unverified', '原生沙箱（未实测）', 'warn'],
    ['包装沙箱 · 未实测', WRAP, false, 'unverified', '包装沙箱（未实测）', 'warn'],
    ['无沙箱', NONE, true, 'weak', '弱隔离', 'err'],
  ] as const)('%s', (_name, sandbox, ok, kind, value, tone) => {
    const record = caps(sandbox, ok);
    expect(carrierClass(record)).toEqual({ kind, value });
    expect(readChip(record)).toMatchObject({ key: 'read', label: '读', kind, value, tone });
    expect(writeChip(record)).toMatchObject({ key: 'write', label: '写', kind, value, tone });
    expect(readChip(record).hint).not.toBe('');
    expect(writeChip(record).hint).not.toBe('');
  });

  it('没有能力记录或沙箱声明缺失时为「未知」，不推断为受控', () => {
    expect(readChip(null)).toMatchObject({ kind: 'unknown', value: '未知', tone: 'muted' });
    expect(writeChip(caps(null, false))).toMatchObject({ kind: 'unknown', value: '未知', tone: 'muted' });
  });

  it('声明不支持免交互编辑时「写」为「不支持」，「读」仍按载体分类', () => {
    const record = caps(NATIVE, true, false);
    expect(writeChip(record)).toMatchObject({ kind: 'unsupported', value: '不支持', tone: 'muted' });
    expect(readChip(record)).toMatchObject({ kind: 'native', value: '原生沙箱' });
  });

  it('弱隔离的写入说明提示需席位授权并标记弱隔离', () => {
    expect(writeChip(caps(NONE, false)).hint).toContain('席位级授权');
    expect(readChip(caps(NONE, false)).hint).toContain('本机其他文件');
  });
});

describe('联网：只按后端 enforcement 如实分类', () => {
  it('代理受控 / 原生开关 / 不受控', () => {
    expect(networkChip(view('proxy'))).toMatchObject({ kind: 'proxy', value: '代理受控', tone: 'ok' });
    expect(networkChip(view('native-flag'))).toMatchObject({ kind: 'native-flag', value: '原生开关', tone: 'sig' });
    const none = networkChip(view('none', 'off'));
    expect(none).toMatchObject({ kind: 'uncontrolled', value: '不受控', tone: 'err' });
    expect(none.hint).toContain('未强制执行');
    expect(none.hint).toContain('禁止联网');
  });

  it('未知的执行方式按不受控展示（绝不虚报代理受控）；未读取时为「未读取」', () => {
    const unknown = networkChip({ level: 'api', enforcement: 'sandboxed' as unknown as NetworkEnforcement });
    expect(unknown).toMatchObject({ kind: 'uncontrolled', value: '不受控' });
    expect(networkChip(null)).toMatchObject({ kind: 'unknown', value: '未读取', tone: 'muted' });
    expect(networkChip(undefined).value).toBe('未读取');
  });

  it('三枚徽章顺序固定：读 → 写 → 联网', () => {
    expect(capabilityChips(caps(NATIVE, true), view('proxy')).map((chip) => chip.label)).toEqual(['读', '写', '联网']);
  });
});

describe('<CapabilityChips />', () => {
  it('渲染三枚徽章：分类、语气类名与悬停说明', () => {
    render(<CapabilityChips caps={caps(WRAP, false)} network={view('none', 'allowlist')} label="codex（本机）的隔离能力" />);
    const list = screen.getByRole('list', { name: 'codex（本机）的隔离能力' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => item.dataset.cap)).toEqual(['read', 'write', 'network']);
    expect(items.map((item) => item.dataset.kind)).toEqual(['unverified', 'unverified', 'uncontrolled']);
    expect(items[0].textContent).toBe('读：包装沙箱（未实测）');
    expect(items[2].textContent).toBe('联网：不受控');
    expect(items[0].className).toContain('pill-badge');
    expect(items[0].className).toContain('warn');
    expect(items[2].className).toContain('err');
    expect(items[2].getAttribute('title')).toContain('白名单主机');
  });

  it('代理受控显示为 ok；only 只渲染所选徽章；缺省 network 为「未读取」', () => {
    const { rerender } = render(<CapabilityChips caps={caps(NATIVE, true)} network={view('proxy')} />);
    const network = screen.getAllByRole('listitem').find((item) => item.dataset.cap === 'network');
    expect(network?.textContent).toBe('联网：代理受控');
    expect(network?.className).toContain('ok');
    rerender(<CapabilityChips caps={caps(NATIVE, true)} only={['network']} />);
    const only = screen.getAllByRole('listitem');
    expect(only).toHaveLength(1);
    expect(only[0].textContent).toBe('联网：未读取');
  });
});

describe('能力标签用词统一', () => {
  it('与节点属性侧栏的席位徽标一致（免交互编辑 / 隔离沙箱 / 结构化输出 / 工具扩展）', () => {
    const slotSeatSection = readFileSync('src/components/drawer-sections/SlotSeatSection.tsx', 'utf8');
    for (const key of ['headlessEdit', 'sandbox', 'supportsJsonSchema', 'supportsMcp'] as const) {
      expect(slotSeatSection).toContain(`['${key}', '${CAPABILITY_LABEL[key]}']`);
    }
    expect(CAPABILITY_LABEL).toMatchObject({
      headlessEdit: '免交互编辑',
      sandbox: '隔离沙箱',
      supportsJsonSchema: '结构化输出',
      supportsMcp: '工具扩展',
    });
  });
});
