// 演示夹具：扫码配对。SAS 取 crates/arr-ccp/vectors/sas.json 的样例握手哈希（屏上以 crypto/sas.ts 实时重算），
// 配对完成、尚未注册 Passkey 的设备见 demo-hello.ts 的 DEMO_HELLO（webauthnRegistered = false → 本设备最高 T1）。

import type { PairingDemo } from '../src/app/view';

export const DEMO_PAIRING = {
  handshakeHashHex: '0101010101010101010101010101010101010101010101010101010101010101',
  expectedSas: '708706',
} satisfies PairingDemo;
