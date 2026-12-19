// 演示夹具：配对完成且已注册 Passkey 的会话（今天 / 下发 / 设置 / 诊断叠层使用）。
// 线数据一律 satisfies bindings 导出类型；路径、RTT 等非线状态 satisfies src/app/view.ts 的视图类型。
// 只用 demo-* 名称、example 保留域名与 RFC 5737 文档网段。

import type { CompanionHelloResult } from '../src/ccp/bindings/CompanionHelloResult';
import type { ConnectionView } from '../src/app/view';

export const DEMO_SESSION = {
  sessionId: '44444444444444444444444444444444',
  serverTime: 1765250000000,
  maxSeq: 482,
  gap: false,
  device: {
    displayName: 'demo-phone-1',
    tierMax: 't3_guarded',
    scopes: ['demo-api', 'demo-web', 'demo-cli'],
    allowTaskDispatch: true,
    maxTaskBudgetTokens: 200000,
    grants: ['direct_write'],
    webauthnRegistered: true,
    requireWebauthnT2: true,
  },
  features: { relay: false, k1: false, k2: false },
  limits: { maxFrameBytes: 65535 },
} satisfies CompanionHelloResult;

export const DEMO_CONNECTION = {
  path: 'lan',
  rttMs: 18,
  seq: 482,
  serverOffsetMs: -120,
  hostLabel: 'demo-host',
} satisfies ConnectionView;

/** 推送载荷样例：只含计数（渲染为「Kordox：N 项待你处理」）。 */
export const DEMO_PUSH_SAMPLE = '{"n":3}' satisfies string;
