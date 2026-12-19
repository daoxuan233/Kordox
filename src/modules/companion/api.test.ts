/**
 * M2-F01 · Companion IPC 适配（api.ts）单测：真实命令的请求参数、线型 → 视图推导（lanAvailable / tailnetAvailable /
 * relayConnected / keepAwakeReason / sessionCount / pendingCount / pairing）、在线会话推导当前路径与设备、
 * `companion:status` 订阅扇出与乱序丢弃、错误处理（AppError 透传、中止配对容忍已作废）、requireWebauthnT2 恒为 true。
 * src/ipc/client 与 src/ipc/events 经 vi.mock 替换；夹具只用 demo-phone-<n> 与 pwa-preview.example.com。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompanionSessionInfo, CompanionStatus as WireStatus } from '../../ipc/types';

type Api = typeof import('./api');
type Errors = typeof import('../../ipc/errors');

const hub = vi.hoisted(() => ({
  events: [] as string[],
  handler: null as null | ((data: unknown) => void),
  detached: 0,
}));

const ipc = vi.hoisted(() => ({
  companionStatus: vi.fn(),
  companionSessionsList: vi.fn(),
  companionGatewaySet: vi.fn(),
  companionSettingsSet: vi.fn(),
  companionPairBegin: vi.fn(),
  companionPairConfirm: vi.fn(),
  companionDeviceUpdate: vi.fn(),
  companionRevoke: vi.fn(),
  mergeRollback: vi.fn(),
}));

vi.mock('../../ipc/client', () => ({ ipc }));
vi.mock('../../ipc/events', () => ({
  subscribe: (event: string, handler: (data: unknown) => void) => {
    hub.events.push(event);
    hub.handler = handler;
    return () => {
      hub.detached += 1;
      hub.handler = null;
    };
  },
}));

let api: Api;
let errors: Errors;

function wire(patch: Partial<WireStatus> = {}): WireStatus {
  return {
    gatewayEnabled: true,
    tailnetWssEnabled: true,
    keepAwakePinned: false,
    listenPort: 9060,
    relayEnabled: false,
    relayKind: null,
    relayUrl: null,
    relayConsentedAt: null,
    vapidPublicKey: null,
    lanAvailable: true,
    tailnetAvailable: true,
    relayConnected: false,
    keepAwakeReason: null,
    sessionCount: 0,
    pendingCount: 0,
    pairing: null,
    pairedDeviceCount: 0,
    ...patch,
  };
}

function session(patch: Partial<CompanionSessionInfo> = {}): CompanionSessionInfo {
  return { id: 'session-1', deviceId: 'demo-phone-1', path: 'lan', createdAt: 1, lastRequestAt: 10, ...patch };
}

const SESSIONS: CompanionSessionInfo[] = [
  session(),
  session({ id: 'session-2', path: 'relay', lastRequestAt: 30 }),
  session({ id: 'session-3', deviceId: 'demo-phone-2', path: 'tailnet', lastRequestAt: 20 }),
];

/** 让挂起的微任务全部落定。 */
async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(async () => {
  for (const fn of Object.values(ipc)) fn.mockReset();
  ipc.companionStatus.mockResolvedValue(wire());
  ipc.companionSessionsList.mockResolvedValue([]);
  for (const fn of [ipc.companionGatewaySet, ipc.companionSettingsSet, ipc.companionPairConfirm, ipc.companionDeviceUpdate, ipc.companionRevoke, ipc.mergeRollback]) {
    fn.mockResolvedValue(undefined);
  }
  hub.events = [];
  hub.handler = null;
  hub.detached = 0;
  // 每个用例使用全新的模块状态（订阅表、广播序号）；AppError 与 api 取自同一轮模块图
  vi.resetModules();
  api = await import('./api');
  errors = await import('../../ipc/errors');
});

describe('api · companion_status 线型 → 视图', () => {
  it('路径可用性、防休眠原因、计数、设置与配对阶段逐项取自线型；无在线会话时不读会话列表', async () => {
    const vapid = `B${'A'.repeat(86)}`;
    ipc.companionStatus.mockResolvedValue(
      wire({
        tailnetAvailable: false,
        relayEnabled: true,
        relayKind: 'self_hosted',
        relayUrl: 'wss://pwa-preview.example.com/relay',
        relayConsentedAt: 5,
        relayConnected: true,
        keepAwakeReason: 'running_task',
        pendingCount: 4,
        vapidPublicKey: vapid,
        pairing: { pairingId: 'pair-1', expiresAt: Date.now() + 60_000, sas: null },
      }),
    );
    const view = await api.companionStatus();
    expect(ipc.companionStatus).toHaveBeenCalledWith();
    expect(ipc.companionSessionsList).not.toHaveBeenCalled();
    expect(view).toMatchObject({
      gatewayEnabled: true,
      paths: {
        lan: { available: true, address: null },
        tailnet: { available: false, address: null },
        relay: { available: true, address: 'wss://pwa-preview.example.com/relay' },
      },
      activePath: null,
      keepAwake: { held: true, reason: '有任务在运行' },
      sessions: 0,
      devices: 0,
      pending: 4,
      gatewayVersion: null,
      gatewayCommit: null,
      pairing: { pairingId: 'pair-1', state: 'pending', sas: null },
      settings: {
        gatewayEnabled: true,
        relayEnabled: true,
        relayKind: 'self_hosted',
        relayUrl: 'wss://pwa-preview.example.com/relay',
        relayConsentedAt: 5,
        tailnetWssEnabled: true,
        keepAwakePinned: false,
        vapidPublicKey: vapid,
      },
    });
  });

  it('配对阶段：有 SAS = handshaken、过期 = expired；未知中继类型按未选择处理；未持有防休眠', async () => {
    ipc.companionStatus.mockResolvedValueOnce(wire({ pairing: { pairingId: 'pair-1', expiresAt: Date.now() + 60_000, sas: '012345' } }));
    expect((await api.companionStatus()).pairing).toMatchObject({ state: 'handshaken', sas: '012345' });
    ipc.companionStatus.mockResolvedValueOnce(wire({ pairing: { pairingId: 'pair-1', expiresAt: Date.now() - 1, sas: '012345' } }));
    expect((await api.companionStatus()).pairing?.state).toBe('expired');
    ipc.companionStatus.mockResolvedValueOnce(wire({ relayKind: 'other', relayUrl: 'wss://pwa-preview.example.com/relay' }));
    const view = await api.companionStatus();
    expect(view.settings.relayKind).toBeNull();
    expect(view.paths.relay.address).toBeNull();
    expect(view.keepAwake).toEqual({ held: false, reason: null });
  });

  it('有在线会话：补读 companion_sessions_list，同一设备取最近会话推导当前路径；网关关闭时无当前路径', async () => {
    ipc.companionStatus.mockResolvedValue(wire({ sessionCount: 3, pairedDeviceCount: 3, keepAwakeReason: 'active_session' }));
    ipc.companionSessionsList.mockResolvedValue(SESSIONS);
    const view = await api.companionStatus();
    expect(ipc.companionSessionsList).toHaveBeenCalledWith();
    expect(view).toMatchObject({ activePath: 'relay', sessions: 3, devices: 3, keepAwake: { held: true, reason: '手机在线' } });

    ipc.companionStatus.mockResolvedValue(wire({ gatewayEnabled: false, sessionCount: 3 }));
    expect((await api.companionStatus()).activePath).toBeNull();
  });

  it('devices 直接取 pairedDeviceCount（含离线已配对设备），不以在线会话数推导', async () => {
    ipc.companionStatus.mockResolvedValueOnce(wire({ sessionCount: 1, pairedDeviceCount: 5 }));
    ipc.companionSessionsList.mockResolvedValue([session()]);
    expect((await api.companionStatus()).devices).toBe(5);

    ipc.companionSessionsList.mockClear();
    ipc.companionStatus.mockResolvedValueOnce(wire({ sessionCount: 0, pairedDeviceCount: 2 }));
    expect(await api.companionStatus()).toMatchObject({ sessions: 0, devices: 2, activePath: null });
    expect(ipc.companionSessionsList).not.toHaveBeenCalled();
  });

  it('companionDevicesList：在线会话 → 设备视图（授权为默认最小权限占位、policyKnown=false、requireWebauthnT2 恒为 true）', async () => {
    ipc.companionSessionsList.mockResolvedValue([...SESSIONS, session({ id: 'session-4', deviceId: 'demo-phone-3', path: 'usb', lastRequestAt: 1 })]);
    const devices = await api.companionDevicesList();
    expect(devices.map(({ deviceId, lastPath, lastSeenAt }) => ({ deviceId, lastPath, lastSeenAt }))).toEqual([
      { deviceId: 'demo-phone-1', lastPath: 'relay', lastSeenAt: 30 },
      { deviceId: 'demo-phone-2', lastPath: 'tailnet', lastSeenAt: 20 },
      { deviceId: 'demo-phone-3', lastPath: null, lastSeenAt: 1 },
    ]);
    expect(devices[0]).toMatchObject({
      ...api.DEFAULT_DEVICE_GRANTS,
      online: true,
      revokedAt: null,
      revokeReason: null,
      webauthnRegistered: false,
      requireWebauthnT2: true,
      policyKnown: false,
    });
    expect(devices[0].displayName).not.toContain('demo-phone');
  });
});

describe('api · companion:status 订阅', () => {
  it('多处订阅共用一条后端监听；推送经视图推导后广播；畸形负载丢弃；最后一个退订时解除监听（幂等）', async () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = api.subscribeCompanionStatus(a);
    const offB = api.subscribeCompanionStatus(b);
    expect(hub.events).toEqual(['companion:status']);

    hub.handler?.(wire({ pendingCount: 2, keepAwakeReason: 'pinned' }));
    await flush();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b.mock.calls[0][0]).toMatchObject({ pending: 2, keepAwake: { held: true, reason: '已设为常驻' } });
    expect(ipc.companionStatus).not.toHaveBeenCalled();

    hub.handler?.({ v: 1 });
    await flush();
    expect(a).toHaveBeenCalledTimes(1);

    offA();
    offA();
    expect(hub.detached).toBe(0);
    offB();
    expect(hub.detached).toBe(1);
    expect(api.subscribeCompanionStatus(a)).toBeTypeOf('function');
    expect(hub.events).toEqual(['companion:status', 'companion:status']);
  });

  it('乱序：较早发起、较晚完成的旧结果不覆盖已广播的新状态', async () => {
    const listener = vi.fn();
    api.subscribeCompanionStatus(listener);
    const slow = deferred<CompanionSessionInfo[]>();
    ipc.companionSessionsList.mockReturnValueOnce(slow.promise);
    hub.handler?.(wire({ sessionCount: 1, pendingCount: 1 }));
    hub.handler?.(wire({ sessionCount: 0, pendingCount: 9 }));
    await flush();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0]).toMatchObject({ pending: 9 });
    slow.resolve([session()]);
    await flush();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('api · 写操作请求参数与写后刷新', () => {
  it('companion_gateway_set{enabled}：写入后刷新并广播；刷新失败不影响已成功的写入', async () => {
    const listener = vi.fn();
    api.subscribeCompanionStatus(listener);
    ipc.companionStatus.mockResolvedValueOnce(wire({ gatewayEnabled: false, lanAvailable: false }));
    await api.companionGatewaySet({ enabled: false });
    expect(ipc.companionGatewaySet).toHaveBeenCalledWith({ enabled: false });
    expect(listener.mock.calls.at(-1)?.[0]).toMatchObject({ gatewayEnabled: false, paths: { lan: { available: false } } });

    ipc.companionStatus.mockRejectedValueOnce(new errors.AppError('DB_ERROR', 'disk'));
    await expect(api.companionGatewaySet({ enabled: true })).resolves.toBeUndefined();
    expect(ipc.companionGatewaySet).toHaveBeenLastCalledWith({ enabled: true });
  });

  it('companion_settings_set 整体替换：补丁缺省字段取服务端当前值（含 listenPort）；relayConsent 只在为 true 时上送', async () => {
    ipc.companionStatus.mockResolvedValue(
      wire({ relayKind: 'self_hosted', relayUrl: 'wss://pwa-preview.example.com/relay', relayConsentedAt: 5 }),
    );
    await api.companionSettingsSet({ keepAwakePinned: true });
    const sent = ipc.companionSettingsSet.mock.calls[0][0] as Record<string, unknown>;
    expect(sent).toEqual({
      tailnetWssEnabled: true,
      keepAwakePinned: true,
      listenPort: 9060,
      relayEnabled: false,
      relayKind: 'self_hosted',
      relayUrl: 'wss://pwa-preview.example.com/relay',
    });
    expect('relayConsent' in sent).toBe(false);

    await api.companionSettingsSet({ relayEnabled: true });
    expect(ipc.companionSettingsSet).toHaveBeenLastCalledWith(expect.objectContaining({ relayEnabled: true, relayKind: 'self_hosted' }));

    await api.companionSettingsSet({
      relayEnabled: true,
      relayKind: 'self_hosted',
      relayUrl: 'wss://pwa-preview.example.com/relay-2',
      relayConsent: true,
    });
    expect(ipc.companionSettingsSet).toHaveBeenLastCalledWith({
      tailnetWssEnabled: true,
      keepAwakePinned: false,
      listenPort: 9060,
      relayEnabled: true,
      relayKind: 'self_hosted',
      relayUrl: 'wss://pwa-preview.example.com/relay-2',
      relayConsent: true,
    });
  });

  it('官方中继缺少地址：不发起写入，以 INVALID_ARGUMENT 明示改用自托管中继', async () => {
    const attempt = api.companionSettingsSet({ relayEnabled: true, relayKind: 'official', relayUrl: null, relayConsent: true });
    await expect(attempt).rejects.toBeInstanceOf(errors.AppError);
    await expect(attempt).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('自托管中继') });
    expect(ipc.companionSettingsSet).not.toHaveBeenCalled();
  });

  it('配对：companion_pair_begin 结果原样返回；companion_pair_confirm 返回 void 时 deviceId 为 null，回传时透传', async () => {
    const begin = { pairingId: 'pair-1', qrPayload: '{"v":1}', expiresAt: 123 };
    ipc.companionPairBegin.mockResolvedValue(begin);
    await expect(api.companionPairStart()).resolves.toEqual(begin);
    expect(ipc.companionPairBegin).toHaveBeenCalledWith();
    expect(ipc.companionStatus).toHaveBeenCalledTimes(1);

    await expect(api.companionPairConfirm({ pairingId: 'pair-1', sasMatches: true })).resolves.toEqual({ deviceId: null });
    expect(ipc.companionPairConfirm).toHaveBeenCalledWith({ pairingId: 'pair-1', sasMatches: true });
    ipc.companionPairConfirm.mockResolvedValueOnce({ deviceId: 'demo-phone-9' });
    await expect(api.companionPairConfirm({ pairingId: 'pair-2', sasMatches: true })).resolves.toEqual({ deviceId: 'demo-phone-9' });
  });

  it('中止配对 = sasMatches:false；INVALID_ARGUMENT / REMOTE_UNAVAILABLE 视为已中止，其余错误照常抛出', async () => {
    ipc.companionPairConfirm.mockRejectedValueOnce(new errors.AppError('INVALID_ARGUMENT', 'Invalid companion pairing'));
    await expect(api.companionPairAbort('pair-1')).resolves.toBeUndefined();
    expect(ipc.companionPairConfirm).toHaveBeenCalledWith({ pairingId: 'pair-1', sasMatches: false });
    ipc.companionPairConfirm.mockRejectedValueOnce(new errors.AppError('REMOTE_UNAVAILABLE', 'Companion gateway is unavailable'));
    await expect(api.companionPairAbort('pair-1')).resolves.toBeUndefined();
    ipc.companionPairConfirm.mockRejectedValueOnce(new errors.AppError('DB_ERROR', 'disk'));
    await expect(api.companionPairAbort('pair-1')).rejects.toMatchObject({ code: 'DB_ERROR' });
  });

  it('companion_device_update：只上送授权字段，requireWebauthnT2 恒为 true（调用方无法关闭）；写后刷新并广播，写入失败不刷新', async () => {
    const listener = vi.fn();
    api.subscribeCompanionStatus(listener);
    await api.companionDeviceUpdate({
      deviceId: 'demo-phone-1',
      scopes: ['p-1'],
      tierMax: 't2',
      grants: ['command_approval', 'budget_override'],
      allowTaskDispatch: true,
      maxTaskBudgetTokens: 0,
      requireWebauthnT2: false,
      displayName: 'demo-phone-1',
    } as unknown as Parameters<Api['companionDeviceUpdate']>[0]);
    expect(ipc.companionDeviceUpdate).toHaveBeenCalledTimes(1);
    expect(ipc.companionDeviceUpdate.mock.calls[0][0]).toStrictEqual({
      deviceId: 'demo-phone-1',
      scopes: ['p-1'],
      tierMax: 't2',
      grants: ['command_approval', 'budget_override'],
      allowTaskDispatch: true,
      maxTaskBudgetTokens: 0,
      requireWebauthnT2: true,
    });
    expect(ipc.companionStatus).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);

    ipc.companionDeviceUpdate.mockRejectedValueOnce(new errors.AppError('DB_ERROR', 'disk'));
    await expect(api.companionDeviceUpdate({ deviceId: 'demo-phone-1', ...api.DEFAULT_DEVICE_GRANTS })).rejects.toMatchObject({
      code: 'DB_ERROR',
    });
    expect(ipc.companionStatus).toHaveBeenCalledTimes(1);
  });

  it('吊销：companion_revoke{deviceId} / {all:true}，写后刷新', async () => {
    await api.companionDeviceRevoke('demo-phone-1');
    expect(ipc.companionRevoke).toHaveBeenCalledWith({ deviceId: 'demo-phone-1' });
    await api.companionDevicesRevokeAll();
    expect(ipc.companionRevoke).toHaveBeenLastCalledWith({ all: true });
    expect(ipc.companionStatus).toHaveBeenCalledTimes(2);
  });

  it('IPC 失败以 AppError 原样抛出（不吞错）；merge_rollback 透传请求', async () => {
    ipc.companionGatewaySet.mockRejectedValueOnce(new errors.AppError('DEVICE_REVOKED', 'revoked'));
    await expect(api.companionGatewaySet({ enabled: true })).rejects.toMatchObject({ code: 'DEVICE_REVOKED' });
    ipc.companionStatus.mockRejectedValueOnce(new errors.AppError('CLIENT_IPC_UNAVAILABLE', 'no runtime'));
    await expect(api.companionStatus()).rejects.toMatchObject({ code: 'CLIENT_IPC_UNAVAILABLE' });
    ipc.companionRevoke.mockRejectedValueOnce(new errors.AppError('NOT_FOUND', 'missing'));
    await expect(api.companionDeviceRevoke('demo-phone-9')).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const req = { mergeId: 'merge-1', expectedPostMergeState: 'state-1', idempotencyKey: 'key-1' };
    await api.mergeRollback(req);
    expect(ipc.mergeRollback).toHaveBeenCalledWith(req);
  });
});
