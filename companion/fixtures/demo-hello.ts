// 演示夹具：companion.hello 结果（线数据一律 satisfies bindings 导出类型；只用 demo-* 与 example 保留名）。

import type { CompanionHelloResult } from '../src/ccp/bindings/CompanionHelloResult';
import type { PathCandidate } from '../src/ccp/bindings/PathCandidate';

export const DEMO_HELLO = {
  sessionId: '00112233445566778899aabbccddeeff',
  serverTime: 1765250000000,
  maxSeq: 42,
  gap: false,
  device: {
    displayName: 'demo-phone-1',
    tierMax: 't1',
    scopes: ['demo-api', 'demo-web', 'demo-cli'],
    allowTaskDispatch: true,
    maxTaskBudgetTokens: 200000,
    grants: [],
    webauthnRegistered: false,
    requireWebauthnT2: true,
  },
  features: { relay: false, k1: false, k2: false },
  limits: { maxFrameBytes: 65535 },
} satisfies CompanionHelloResult;

export const DEMO_PATHS = [
  { proto: 'webrtc-direct', url: 'webrtc-direct://192.0.2.10:47000' },
  { proto: 'wss', url: 'wss://demo-host.example-tailnet.ts.net:47001' },
  { proto: 'relay', url: 'wss://relay.example.com/v1/mailbox/AAAAAAAAAAAAAAAAAAAAAA' },
] satisfies PathCandidate[];
