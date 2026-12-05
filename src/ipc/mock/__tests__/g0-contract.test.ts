/**
 * G0 R3 契约对齐的 mock 单测（FE-01 跟进；与 src/ipc/bindings/ 对齐）。
 *
 * - ProjectFilesReq.limit / TranscriptPageReq.limit 为必填：缺省、非整数或越界 → INVALID_ARGUMENT（不再静默回落默认页大小）。
 * - artifact_read 预览上限：文本 2 MiB、图片 8 MiB；显式 n 取 min(n, 上限)；n = 0 → INVALID_ARGUMENT；
 *   图片不做部分预览（超过上限 content = null、truncated = true）；sha256 恒为全文件哈希。
 * - FA-01 回归：fixture 样本 SVG 只用 SVG 具名颜色，不含颜色字面量，且仍可作为图片预览解码。
 */

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { IPC_EVENT } from '../../events';
import {
  BINDINGS_MIRROR_CHECK, COMMANDS, DEVICE_COMMANDS, ERROR_CODES, EVENTS, LIMITS, M2_COMMANDS, POLICY_CLI_COMMANDS,
  REMOTE_PLUGIN_COMMANDS, WORKFLOW_COMMANDS, type NodeStatus,
  type ArtifactReadReq, type ProjectFilesReq, type TranscriptPageReq,
} from '../../types';
import type { MockFile } from '../fixtures';
import { createMockBackend, type MockBackend } from '../index';

const P1 = 'p-arr-mock-fixture-1';
const ICON = 'assets/brand/app-icon.svg';
const MiB = 1024 * 1024;
const created: MockBackend[] = [];

/** latencyScale = 0：命令延迟归零（与 mock-isolation.test.ts 相同的构造方式）。 */
function mockBackend(): MockBackend {
  const backend = createMockBackend({ search: '?stage=chat', latencyScale: 0 });
  created.push(backend);
  return backend;
}

/** 向 fixture 项目注入额外文件（state 仅供单测直接改写）。 */
function addFile(backend: MockBackend, file: MockFile): void {
  const files = backend.state.files.get(P1);
  if (!files) throw new Error(`fixture 项目缺失：${P1}`);
  files.push(file);
}

afterEach(() => {
  for (const backend of created.splice(0)) backend.dispose();
});

describe('G0-M2: frozen wire catalog', () => {
  it('matches all 77 Rust registrations, 9 event constants, and 45 generated error codes in order', () => {
    const lib = readFileSync('src-tauri/src/lib.rs', 'utf8');
    const table = lib.split('generate_handler![')[1].split(']')[0];
    const rustCommands = [...table.matchAll(/commands::\w+::(\w+),/g)].map((match) => match[1]);
    const rustEvents = readFileSync('crates/arr-core/src/ipc/events.rs', 'utf8');
    const eventNames = [...rustEvents.matchAll(/pub const \w+: &str = "([^"]+)";/g)].map((match) => match[1]);
    const errors = readFileSync('src/ipc/bindings/ErrorCode.ts', 'utf8');
    const errorNames = [...errors.matchAll(/"([A-Z_]+)"/g)].map((match) => match[1]);

    expect(COMMANDS).toHaveLength(77);
    expect(EVENTS).toHaveLength(9);
    expect(ERROR_CODES).toHaveLength(45);
    expect(COMMANDS).toEqual(rustCommands);
    expect(mockBackend().handledCommands).toEqual(rustCommands);
    // V1.1：9 个策略 / 授权 / 自定义 CLI / 预检命令紧随 cli_probe 注册，5 个 workflow_* 紧随 preflight_check；
    // V1.2：plugin_list + 9 个中立 remote_* 紧随 workflow_delete；4 个 device_* + 2 个 local_share_* 紧随 remote_iso_gc，
    // node_status 起的命令再后移 6 位
    expect(COMMANDS.slice(22, 31)).toEqual(POLICY_CLI_COMMANDS);
    expect(COMMANDS.slice(31, 36)).toEqual(WORKFLOW_COMMANDS);
    expect(COMMANDS.slice(36, 46)).toEqual(REMOTE_PLUGIN_COMMANDS);
    expect(COMMANDS.slice(46, 52)).toEqual(DEVICE_COMMANDS);
    expect(COMMANDS.slice(52, 54)).toEqual(['node_status', 'bridge_task_cancel']);
    expect(COMMANDS.slice(54, 64)).toEqual(M2_COMMANDS);
    expect(EVENTS).toEqual(eventNames);
    expect(Object.values(IPC_EVENT)).toEqual(eventNames);
    expect(ERROR_CODES).toEqual(errorNames);
    expect(Object.values(BINDINGS_MIRROR_CHECK).every(Boolean)).toBe(true);
  });
});

describe('V1.2：plugin_list 与中立 remote_* 命令', () => {
  it('默认舞台：远端插件已加载；remote_* 按 transportId 复用 bridge 状态机，未知 / 本机传输被拒绝', async () => {
    const backend = mockBackend();
    const plugins = await backend.invoke('plugin_list', undefined);
    expect(plugins.map(({ id, state, transports }) => ({ id, state, transports }))).toEqual([
      { id: 'mac-bridge', state: 'loaded', transports: ['mac-bridge'] },
    ]);
    const projectId = backend.state.projects[0].bridgeProjectId!;
    const neutral = await backend.invoke('remote_route_preview', { transportId: 'mac-bridge', req: { projectId } });
    expect(neutral).toEqual(await backend.invoke('bridge_route_preview', { projectId }));
    await expect(backend.invoke('remote_iso_gc', { transportId: 'local', req: { dryRun: true } }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(backend.invoke('remote_iso_gc', { transportId: 'linux-ssh', req: { dryRun: true } }))
      .rejects.toMatchObject({ code: 'BRIDGE_UNAVAILABLE' });
    expect((await backend.invoke('remote_iso_gc', { transportId: 'mac-bridge', req: { dryRun: true } })).scannedProjects)
      .toBe(backend.state.projects.length);
  });

  it('?stage=no-plugins：插件全部未安装，remote_* 以 BRIDGE_UNAVAILABLE 拒绝（可重试），本机命令不受影响', async () => {
    const backend = createMockBackend({ search: '?stage=no-plugins', latencyScale: 0 });
    created.push(backend);
    const plugins = await backend.invoke('plugin_list', undefined);
    expect(plugins.length).toBeGreaterThan(0);
    expect(plugins.every(({ state }) => state === 'not-installed')).toBe(true);
    await expect(backend.invoke('remote_task_inspect', { transportId: 'mac-bridge', req: { taskId: 'task-1' } }))
      .rejects.toMatchObject({ code: 'BRIDGE_UNAVAILABLE', retryable: true });
    expect((await backend.invoke('cli_status', undefined)).length).toBeGreaterThan(0);
  });
});

describe('V1.2：跨端算力设备（device_*）与本机算力共享（local_share_*）', () => {
  it('device_list：内置本机设备在首位（执行器取自本机就绪的 CLI）+ 示例 SSH 远端；初始 node_status 不变', async () => {
    const backend = mockBackend();
    const nodesBefore = (await backend.invoke('node_status', undefined)).map(({ id }) => id);
    const devices = await backend.invoke('device_list', undefined);
    expect(devices[0]).toMatchObject({ id: 'local', transportKind: 'local', endpoint: { kind: 'local' }, enabled: true });
    expect(devices[0].executors.map(({ driverId }) => driverId)).not.toContain('mac-bridge');
    expect(devices.slice(1).map(({ transportKind }) => transportKind)).toEqual(['ssh']);
    expect(nodesBefore).not.toContain(devices[1].id);
  });

  it('device_add_ssh：校验 target / 端口；按目标模拟探测 CLI；skipProbe 不探测；新设备同步到 node_status', async () => {
    const backend = mockBackend();
    const pushed: NodeStatus[][] = [];
    await backend.listen('node:status', (raw) => pushed.push((raw as { data: NodeStatus[] }).data));
    await expect(backend.invoke('device_add_ssh', { target: '   ' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(backend.invoke('device_add_ssh', { target: 'dev@box; rm -rf' })).rejects.toMatchObject({ code: 'UNSAFE_ARGUMENT' });
    await expect(backend.invoke('device_add_ssh', { target: 'dev@box', port: 70000 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(backend.invoke('device_add_ssh', { target: 'dev@offline-box' }))
      .rejects.toMatchObject({ code: 'NODE_UNAVAILABLE', retryable: true });

    const mac = await backend.invoke('device_add_ssh', { target: 'dev@mbp-14.local', mode: 'direct', displayName: '笔记本' });
    expect(mac).toMatchObject({
      transportKind: 'ssh', os: 'macos', displayName: '笔记本',
      endpoint: { kind: 'ssh', target: 'dev@mbp-14.local', port: null, mode: 'direct' },
    });
    expect(mac.executors.map(({ driverId }) => driverId)).toEqual(['claude', 'codex']);
    expect(mac.executors[0].models.length).toBeGreaterThan(0);
    const linux = await backend.invoke('device_add_ssh', { target: 'gpu-01', port: 2222, skipProbe: true });
    expect(linux).toMatchObject({ os: 'linux', executors: [], lastSeenAt: null, endpoint: { port: 2222, mode: 'asnode' } });
    await expect(backend.invoke('device_add_ssh', { target: 'gpu-01', port: 2222 }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const nodes = await backend.invoke('node_status', undefined);
    expect(nodes.find(({ id }) => id === mac.id)).toMatchObject({ runner: 'ssh', online: true, agents: ['claude', 'codex'] });
    expect(nodes.find(({ id }) => id === linux.id)).toMatchObject({ runner: 'ssh', online: null, agents: [] });
    await Promise.resolve();
    expect(pushed.at(-1)?.some(({ id }) => id === linux.id)).toBe(true);
  });

  it('device_pair_lan：地址 / 6 位配对码 / 指纹校验，000000 按鉴权失败拒绝；成功后加入局域网设备', async () => {
    const backend = mockBackend();
    const ok = { address: '192.168.1.88:49210', pairCode: '482915' };
    await expect(backend.invoke('device_pair_lan', { ...ok, address: '192.168.1.88' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(backend.invoke('device_pair_lan', { ...ok, pairCode: '12a456' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(backend.invoke('device_pair_lan', { ...ok, pairCode: '12345' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(backend.invoke('device_pair_lan', { ...ok, pairCode: '000000' })).rejects.toMatchObject({ code: 'BRIDGE_AUTH_FAILED' });
    await expect(backend.invoke('device_pair_lan', { ...ok, fingerprint: 'xyz' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const device = await backend.invoke('device_pair_lan', { ...ok, fingerprint: 'AB'.repeat(32) });
    expect(device).toMatchObject({
      transportKind: 'lan', endpoint: { kind: 'lan', address: ok.address }, pubkey: 'ab'.repeat(32), enabled: true,
    });
    expect(device.executors.length).toBeGreaterThan(0);
    expect((await backend.invoke('device_list', undefined)).map(({ id }) => id)).toContain(device.id);
    await expect(backend.invoke('device_pair_lan', ok)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('device_remove：本机设备不可移除；未知 ID → NOT_FOUND；移除后同时从 node_status 撤下', async () => {
    const backend = mockBackend();
    await expect(backend.invoke('device_remove', { id: 'local' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(backend.invoke('device_remove', { id: 'nope' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const added = await backend.invoke('device_add_ssh', { target: 'dev@linux-box' });
    expect((await backend.invoke('node_status', undefined)).some(({ id }) => id === added.id)).toBe(true);
    await backend.invoke('device_remove', { id: added.id });
    expect((await backend.invoke('device_list', undefined)).some(({ id }) => id === added.id)).toBe(false);
    expect((await backend.invoke('node_status', undefined)).some(({ id }) => id === added.id)).toBe(false);
    const demo = (await backend.invoke('device_list', undefined))[1];
    await backend.invoke('device_remove', { id: demo.id });
    expect((await backend.invoke('device_list', undefined)).map(({ id }) => id)).toEqual(['local']);
  });

  it('local_share_toggle：开启生成地址 / 6 位配对码 / 64 位指纹；重复开启保持不变；关闭清空', async () => {
    const backend = mockBackend();
    expect(await backend.invoke('local_share_status', undefined)).toEqual({
      enabled: false, address: null, fingerprint: null, pairCode: null, pairedControllers: 0,
    });
    const on = await backend.invoke('local_share_toggle', { enabled: true });
    expect(on).toMatchObject({ enabled: true, address: '192.168.1.42:49210', pairedControllers: 0 });
    expect(on.pairCode).toMatch(/^\d{6}$/);
    expect(on.pairCode).not.toBe('000000');
    expect(on.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(await backend.invoke('local_share_toggle', { enabled: true })).toEqual(on);
    expect(await backend.invoke('local_share_status', undefined)).toEqual(on);
    const off = await backend.invoke('local_share_toggle', { enabled: false });
    expect(off).toEqual({ enabled: false, address: null, fingerprint: null, pairCode: null, pairedControllers: 0 });
    const custom = await backend.invoke('local_share_toggle', { enabled: true, address: '0.0.0.0:50001' });
    expect(custom.address).toBe('0.0.0.0:50001');
    await expect(backend.invoke('local_share_toggle', { enabled: true, address: 'bad address' }))
      .resolves.toEqual(custom);
    await backend.invoke('local_share_toggle', { enabled: false });
    await expect(backend.invoke('local_share_toggle', { enabled: true, address: 'bad address' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('分页 limit 必填（bindings 对齐）', () => {
  it('project_files：缺省 / 0 / 超上限 / 非整数 → INVALID_ARGUMENT；合法 limit 正常分页', async () => {
    const backend = mockBackend();
    const invalid: unknown[] = [undefined, 0, LIMITS.projectFilesPageMax + 1, 1.5];
    for (const limit of invalid) {
      await expect(
        backend.invoke('project_files', { projectId: P1, limit } as ProjectFilesReq),
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    await expect(
      backend.invoke('project_files', { projectId: P1 } as ProjectFilesReq),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const page = await backend.invoke('project_files', { projectId: P1, limit: 2 });
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBe('2');
    const all = await backend.invoke('project_files', {
      projectId: P1,
      limit: LIMITS.projectFilesPageMax,
    });
    expect(all.nextCursor).toBeNull();
    expect(all.items.map((entry) => entry.relPath)).toContain(ICON);
  });

  it('transcript_page：缺省 / 0 / 超上限 → INVALID_ARGUMENT；合法 limit 按页返回', async () => {
    const backend = mockBackend();
    const invalid: unknown[] = [undefined, 0, LIMITS.transcriptPageMax + 1];
    for (const limit of invalid) {
      await expect(
        backend.invoke('transcript_page', { spanId: 'sp-mock-1', limit } as TranscriptPageReq),
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }

    // sp-mock-1：已完成的中控 span，原始流 = meta + init + message 共 3 行
    const first = await backend.invoke('transcript_page', { spanId: 'sp-mock-1', limit: 1 });
    expect(first.lines).toHaveLength(1);
    expect(first.lastSeq).toBe(0);
    expect(first.eof).toBe(false);
    const rest = await backend.invoke('transcript_page', {
      spanId: 'sp-mock-1',
      afterSeq: 0,
      limit: LIMITS.transcriptPageMax,
    });
    expect(rest.lines[0].seq).toBe(1);
    expect(rest.eof).toBe(true);
  });
});

describe('artifact_read 预览上限（文本 2 MiB / 图片 8 MiB / min(n, 上限)）', () => {
  it('maxPreviewBytes = 0、负数或非整数 → INVALID_ARGUMENT', async () => {
    const backend = mockBackend();
    for (const n of [0, -1, 1.5]) {
      await expect(
        backend.invoke('artifact_read', { projectId: P1, relPath: 'README.md', maxPreviewBytes: n }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
  });

  it('文本：省略 n 返回全文；显式 n 截断且不留半个多字节字符；sha256 恒为全文件哈希', async () => {
    const backend = mockBackend();
    const full = await backend.invoke('artifact_read', { projectId: P1, relPath: 'README.md' });
    expect(full).toMatchObject({ kind: 'text', encoding: 'utf8', truncated: false });

    // 开头 22 字节为 ASCII 标题行 + 两个换行，其后是 3 字节的「开」：截在 24 字节处只剩半个字符，应被去掉
    const cut = await backend.invoke('artifact_read', {
      projectId: P1,
      relPath: 'README.md',
      maxPreviewBytes: 24,
    });
    expect(cut).toMatchObject({ truncated: true, content: '# arrangement-studio\n\n' });
    expect(cut.bytes).toBe(full.bytes);
    expect(cut.sha256).toBe(full.sha256);
  });

  it('文本上限 2 MiB：省略 n 或 n 大于上限都只返回 2 MiB', async () => {
    const backend = mockBackend();
    addFile(backend, {
      relPath: 'big.txt',
      mime: 'text/plain',
      kind: 'text',
      text: 'a'.repeat(3 * MiB),
      modifiedAt: 0,
    });
    const requests = [
      { projectId: P1, relPath: 'big.txt' },
      { projectId: P1, relPath: 'big.txt', maxPreviewBytes: 5 * MiB },
    ] satisfies ArtifactReadReq[];
    for (const req of requests) {
      const res = await backend.invoke('artifact_read', req);
      expect(res.bytes).toBe(3 * MiB);
      expect(res.truncated).toBe(true);
      expect(res.content).toHaveLength(LIMITS.artifactTextPreviewMaxBytes);
    }
  }, 20_000);

  it('图片：不超过 min(n, 8 MiB) 整图 base64；超过则 content = null、truncated = true', async () => {
    const backend = mockBackend();
    const icon = await backend.invoke('artifact_read', { projectId: P1, relPath: ICON });
    expect(icon).toMatchObject({ kind: 'image', encoding: 'base64', truncated: false });
    expect(icon.content).not.toBeNull();

    const small = await backend.invoke('artifact_read', {
      projectId: P1,
      relPath: ICON,
      maxPreviewBytes: 16,
    });
    expect(small).toMatchObject({ kind: 'image', encoding: null, content: null, truncated: true });
    expect(small.sha256).toBe(icon.sha256);

    const clamped = await backend.invoke('artifact_read', {
      projectId: P1,
      relPath: ICON,
      maxPreviewBytes: 64 * MiB,
    });
    expect(clamped.content).toBe(icon.content);
  });

  it('图片上限 8 MiB：超过上限时即使 n 更大也不返回内容', async () => {
    const backend = mockBackend();
    const size = LIMITS.artifactImagePreviewMaxBytes + 1;
    addFile(backend, {
      relPath: 'huge.png',
      mime: 'image/png',
      kind: 'image',
      text: 'a'.repeat(size),
      modifiedAt: 0,
    });
    const res = await backend.invoke('artifact_read', {
      projectId: P1,
      relPath: 'huge.png',
      maxPreviewBytes: 16 * MiB,
    });
    expect(res).toMatchObject({
      kind: 'image',
      bytes: size,
      encoding: null,
      content: null,
      truncated: true,
    });
  }, 20_000);

  it('binary：永不返回内容，也不标记截断', async () => {
    const res = await mockBackend().invoke('artifact_read', {
      projectId: P1,
      relPath: 'assets/fixture.bin',
    });
    expect(res).toMatchObject({ kind: 'binary', encoding: null, content: null, truncated: false });
  });
});

describe('FA-01 回归：fixture 样本 SVG', () => {
  it('只用 SVG 具名颜色（不含十六进制颜色），仍可作为图片预览解码', async () => {
    const res = await mockBackend().invoke('artifact_read', { projectId: P1, relPath: ICON });
    const svg = atob(res.content ?? '');
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).not.toContain('#');
    expect(svg).toContain('fill="orangered"');
  });
});
