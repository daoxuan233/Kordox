/**
 * FE-N3 · 席位级联网策略（state/seatNetwork）单测：
 * - 主机名归一化与白名单校验（1–128 个精确 DNS 主机名；与后端 normalize_proxy_host 同一规则）；
 * - 读取：seat_network_get 视图规整，未知 enforcement 一律按 none（不虚报受控），形状不符按协议错误；
 * - 档位切换：off / api 直接生效且不带 confirm、hosts 一律为空；
 * - 两段确认：allowlist（T2）/ open（T3）首次提交 → CONFIRMATION_REQUIRED（network_access）→ 待确认；确认后以同一
 *   requestId、相同 level / hosts 携带服务端门票原样重试；取消即丢弃门票；原因不符或低档位意外要求确认 → 失败即关闭；
 * - 错误反馈：后端拒绝按席位保存 AppError；重试被拒不再循环；提交中重复提交返回 busy。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SeatNetworkSetReq, SeatRef } from '../../ipc/types';
import {
  DEFAULT_NETWORK_LEVEL,
  NETWORK_ENFORCEMENT_LABEL,
  NETWORK_HOSTS_MAX,
  NETWORK_LEVELS,
  NETWORK_LEVEL_TIER,
  checkHostList,
  normalizeNetworkHost,
  normalizeSeatNetworkView,
  prepareNetworkChange,
  resetSeatNetworkStore,
  seatNetworkKey,
  useSeatNetworkStore,
} from '../seatNetwork';

const fake = vi.hoisted(() => ({ ipc: { seatNetworkGet: vi.fn(), seatNetworkSet: vi.fn() } }));

vi.mock('../../ipc/client', () => ({ ipc: fake.ipc }));

const SEAT: SeatRef = { executableId: 'claude', aliasId: 'opus', deviceId: 'local' };
const DIGEST = '0123456789abcdef'.repeat(4);

function challenge(tier: 't2' | 't3', reason = 'network_access') {
  return {
    code: 'CONFIRMATION_REQUIRED',
    message: 'Allow persistent network access?',
    detail: { reason, tier, summary: 'Allow persistent network access?', digest: DIGEST },
    retryable: false,
  };
}

const entry = () => useSeatNetworkStore.getState().entries[seatNetworkKey(SEAT)];
const setCalls = () => fake.ipc.seatNetworkSet.mock.calls.map(([req]) => req as SeatNetworkSetReq);

beforeEach(() => {
  vi.resetAllMocks();
  resetSeatNetworkStore();
});

afterEach(() => {
  resetSeatNetworkStore();
});

describe('主机名与白名单校验', () => {
  it('归一化：去首尾空白与末尾点、转小写', () => {
    expect(normalizeNetworkHost('  Registry.NPMJS.org. ')).toBe('registry.npmjs.org');
    expect(normalizeNetworkHost('xn--fiqs8s.example')).toBe('xn--fiqs8s.example');
    expect(normalizeNetworkHost('localhost')).toBe('localhost');
  });

  it.each([
    '', '.', '*.example.com', 'example.com:443', 'https://example.com', 'example.com/path', '10.0.0.1', '1.2.3.0x1f',
    '123', 'a..b', '-a.example.com', 'a-.example.com', 'a_b.example.com', '例子.com', `${'a'.repeat(64)}.com`,
    `${'a.'.repeat(127)}com`,
  ])('拒绝非精确主机名：%s', (host) => {
    expect(normalizeNetworkHost(host)).toBeNull();
  });

  it('拆分换行 / 逗号 / 空白，合并重复项并保持输入顺序', () => {
    expect(checkHostList('api.github.com\nRegistry.npmjs.org, api.github.com；pypi.org')).toEqual({
      hosts: ['api.github.com', 'registry.npmjs.org', 'pypi.org'], invalid: [], error: null,
    });
    expect(checkHostList(['a.example.com', 'b.example.com']).hosts).toEqual(['a.example.com', 'b.example.com']);
  });

  it('空列表、非法项与超过 128 个都给出中文提示', () => {
    expect(checkHostList('  ').error).toBe('白名单主机至少需要 1 个主机名。');
    const invalid = checkHostList('ok.example.com\n*.bad.com\n10.0.0.1');
    expect(invalid.invalid).toEqual(['*.bad.com', '10.0.0.1']);
    expect(invalid.error).toContain('「*.bad.com」、「10.0.0.1」');
    expect(invalid.error).toContain('不支持网址、端口、IP 地址或通配符');
    const many = Array.from({ length: NETWORK_HOSTS_MAX + 1 }, (_, index) => `h${index}.example.com`).join('\n');
    expect(checkHostList(many).error).toBe(`白名单主机最多 ${NETWORK_HOSTS_MAX} 个（当前 ${NETWORK_HOSTS_MAX + 1} 个）。`);
    expect(checkHostList(many.split('\n').slice(0, NETWORK_HOSTS_MAX)).error).toBeNull();
  });

  it('只有 allowlist 携带主机；其余档位一律传空列表', () => {
    expect(prepareNetworkChange('open', 'a.example.com')).toEqual({ hosts: [], error: null });
    expect(prepareNetworkChange('allowlist', 'a.example.com')).toEqual({ hosts: ['a.example.com'], error: null });
    expect(prepareNetworkChange('allowlist', '').error).not.toBeNull();
  });

  it('四档与审批档位：allowlist = T2，open = T3，off / api 无需确认；默认 api', () => {
    expect(NETWORK_LEVELS).toEqual(['off', 'api', 'allowlist', 'open']);
    expect(NETWORK_LEVEL_TIER).toEqual({ off: null, api: null, allowlist: 't2', open: 't3' });
    expect(DEFAULT_NETWORK_LEVEL).toBe('api');
    expect(NETWORK_ENFORCEMENT_LABEL.none).toBe('未强制执行（不受控）');
  });
});

describe('读取 seat_network_get', () => {
  it('按席位读取一次；非强制重复读取跳过', async () => {
    fake.ipc.seatNetworkGet.mockResolvedValue({ level: 'api', hosts: [], enforcement: 'proxy' });
    await useSeatNetworkStore.getState().load(SEAT);
    await useSeatNetworkStore.getState().load(SEAT);
    expect(fake.ipc.seatNetworkGet).toHaveBeenCalledTimes(1);
    expect(fake.ipc.seatNetworkGet).toHaveBeenCalledWith(SEAT);
    expect(entry()).toMatchObject({ status: 'ready', view: { level: 'api', hosts: [], enforcement: 'proxy' } });
    await useSeatNetworkStore.getState().load(SEAT, { force: true });
    expect(fake.ipc.seatNetworkGet).toHaveBeenCalledTimes(2);
  });

  it('未知 enforcement 一律按 none；形状不符按协议错误；读取失败保存错误', async () => {
    expect(normalizeSeatNetworkView({ level: 'open', hosts: [], enforcement: 'magic', grantAuditSeq: 7 }))
      .toEqual({ level: 'open', hosts: [], enforcement: 'none', grantAuditSeq: 7 });
    expect(normalizeSeatNetworkView({ level: 'wide', hosts: [], enforcement: 'proxy' })).toBeNull();
    fake.ipc.seatNetworkGet.mockResolvedValueOnce({ level: 'api', hosts: 'x', enforcement: 'proxy' });
    await useSeatNetworkStore.getState().load(SEAT);
    expect(entry()).toMatchObject({ status: 'error', loadError: { code: 'CLIENT_PROTOCOL' } });
    fake.ipc.seatNetworkGet.mockRejectedValueOnce({ code: 'INVALID_ARGUMENT', message: 'Invalid network seat', retryable: false });
    await useSeatNetworkStore.getState().load(SEAT, { force: true });
    expect(entry()).toMatchObject({ status: 'error', loadError: { code: 'INVALID_ARGUMENT' } });
  });
});

describe('档位切换与两段确认', () => {
  it('off / api 直接生效：不带 confirm，hosts 为空', async () => {
    fake.ipc.seatNetworkSet.mockResolvedValueOnce({ level: 'off', hosts: [], enforcement: 'none' });
    expect(await useSeatNetworkStore.getState().submit(SEAT, 'off', 'ignored.example.com')).toBe('applied');
    const [req] = setCalls();
    expect(req).toEqual({ requestId: expect.any(String), seat: SEAT, level: 'off', hosts: [] });
    expect(req).not.toHaveProperty('confirm');
    expect(entry()).toMatchObject({ status: 'ready', view: { level: 'off', enforcement: 'none' }, pending: null, saving: false });
    expect(entry().notice).toBe('联网档位已设为「禁止联网」。');
  });

  it('allowlist（T2）：首次提交得到挑战 → 确认后同一 requestId、相同参数携带门票重试', async () => {
    fake.ipc.seatNetworkSet
      .mockRejectedValueOnce(challenge('t2'))
      .mockResolvedValueOnce({ level: 'allowlist', hosts: ['api.github.com', 'registry.npmjs.org'], enforcement: 'proxy', grantAuditSeq: 12 });
    const outcome = await useSeatNetworkStore.getState().submit(SEAT, 'allowlist', 'Registry.npmjs.org\napi.github.com');
    expect(outcome).toBe('confirm');
    const first = setCalls()[0];
    expect(first).toEqual({ requestId: expect.any(String), seat: SEAT, level: 'allowlist', hosts: ['registry.npmjs.org', 'api.github.com'] });
    expect(entry().pending).toMatchObject({
      level: 'allowlist', hosts: ['registry.npmjs.org', 'api.github.com'], requestId: first.requestId,
      challenge: { gate: { reason: 'network_access', digest: DIGEST }, tier: 't2' },
    });

    expect(await useSeatNetworkStore.getState().confirm(SEAT)).toBe('applied');
    const second = setCalls()[1];
    expect(second).toEqual({ ...first, confirm: { reason: 'network_access', digest: DIGEST } });
    expect(entry()).toMatchObject({
      pending: null, saving: false, failure: null,
      view: { level: 'allowlist', hosts: ['api.github.com', 'registry.npmjs.org'], grantAuditSeq: 12 },
    });
    expect(await useSeatNetworkStore.getState().confirm(SEAT)).toBe('stale');
  });

  it('open（T3）：取消即丢弃门票，档位不变、不再提交', async () => {
    fake.ipc.seatNetworkGet.mockResolvedValue({ level: 'api', hosts: [], enforcement: 'none' });
    await useSeatNetworkStore.getState().load(SEAT);
    fake.ipc.seatNetworkSet.mockRejectedValueOnce(challenge('t3'));
    expect(await useSeatNetworkStore.getState().submit(SEAT, 'open')).toBe('confirm');
    expect(entry().pending?.challenge.tier).toBe('t3');
    useSeatNetworkStore.getState().cancel(SEAT);
    expect(entry()).toMatchObject({ pending: null, view: { level: 'api' }, notice: '已取消，联网档位保持不变。' });
    expect(fake.ipc.seatNetworkSet).toHaveBeenCalledTimes(1);
    expect(await useSeatNetworkStore.getState().confirm(SEAT)).toBe('stale');
  });

  it('失败即关闭：原因不是 network_access、或低档位意外要求确认，都按失败处理', async () => {
    fake.ipc.seatNetworkSet.mockRejectedValueOnce(challenge('t2', 'unverified_seat'));
    expect(await useSeatNetworkStore.getState().submit(SEAT, 'allowlist', 'a.example.com')).toBe('failed');
    expect(entry()).toMatchObject({ pending: null, failure: { code: 'CONFIRMATION_REQUIRED' } });
    fake.ipc.seatNetworkSet.mockRejectedValueOnce(challenge('t2'));
    expect(await useSeatNetworkStore.getState().submit(SEAT, 'api')).toBe('failed');
    expect(entry().pending).toBeNull();
  });

  it('确认重试被拒（门票失效）：不再循环确认，保存错误供展示', async () => {
    fake.ipc.seatNetworkSet
      .mockRejectedValueOnce(challenge('t3'))
      .mockRejectedValueOnce({ code: 'CONFIRM_DIGEST_MISMATCH', message: 'stale', detail: challenge('t3').detail, retryable: false });
    await useSeatNetworkStore.getState().submit(SEAT, 'open');
    expect(await useSeatNetworkStore.getState().confirm(SEAT)).toBe('failed');
    expect(entry()).toMatchObject({ pending: null, saving: false, failure: { code: 'CONFIRM_DIGEST_MISMATCH' } });
    expect(fake.ipc.seatNetworkSet).toHaveBeenCalledTimes(2);
    useSeatNetworkStore.getState().dismiss(SEAT);
    expect(entry().failure).toBeNull();
  });

  it('前端校验未通过不调用后端；每次新提交使用新的 requestId；提交中重复提交返回 busy', async () => {
    expect(await useSeatNetworkStore.getState().submit(SEAT, 'allowlist', 'https://example.com')).toBe('invalid');
    expect(entry().validation).toContain('不是精确的主机名');
    expect(fake.ipc.seatNetworkSet).not.toHaveBeenCalled();

    let release: (value: unknown) => void = () => undefined;
    fake.ipc.seatNetworkSet.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const running = useSeatNetworkStore.getState().submit(SEAT, 'off');
    await Promise.resolve();
    expect(await useSeatNetworkStore.getState().submit(SEAT, 'api')).toBe('busy');
    release({ level: 'off', hosts: [], enforcement: 'proxy' });
    expect(await running).toBe('applied');
    fake.ipc.seatNetworkSet.mockResolvedValueOnce({ level: 'api', hosts: [], enforcement: 'proxy' });
    expect(await useSeatNetworkStore.getState().submit(SEAT, 'api')).toBe('applied');
    const [a, b] = setCalls();
    expect(a.requestId).not.toBe(b.requestId);
  });

  it('写入成功后，较早发出的读取结果不会覆盖新视图', async () => {
    let resolveGet: (value: unknown) => void = () => undefined;
    fake.ipc.seatNetworkGet.mockImplementationOnce(() => new Promise((resolve) => { resolveGet = resolve; }));
    const loading = useSeatNetworkStore.getState().load(SEAT);
    fake.ipc.seatNetworkSet.mockResolvedValueOnce({ level: 'off', hosts: [], enforcement: 'proxy' });
    expect(await useSeatNetworkStore.getState().submit(SEAT, 'off')).toBe('applied');
    resolveGet({ level: 'api', hosts: [], enforcement: 'proxy' });
    await loading;
    expect(entry().view?.level).toBe('off');
  });
});
