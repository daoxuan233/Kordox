// 用例级场景装配：一次性 test_gateway + 浏览器上下文 + 真实配对（可选 Passkey 一步）。

import { expect } from '@playwright/test';
import type { PwaClient, World } from './fixtures';
import type { TestGateway } from './gateway';
import { pairDevice, type PairOutcome, type PasskeyStep } from './pwa';

export interface Paired extends PairOutcome {
  readonly gateway: TestGateway;
  readonly pwa: PwaClient;
  readonly projectId: string;
}

export async function paired(
  world: World,
  label: string,
  passkey: PasskeyStep = 'skip',
  options: { readonly reload?: boolean; readonly before?: (gateway: TestGateway) => Promise<void> } = {},
): Promise<Paired> {
  const gateway = await world.startGateway({ label });
  if (options.before) await options.before(gateway);
  const pwa = await world.openPwa();
  const outcome = await pairDevice(pwa.page, world.origin, gateway, pwa.harness, passkey, options.reload ?? true);
  return { gateway, pwa, projectId: (await gateway.status()).projectId, ...outcome };
}

/**
 * 需要已注册 Passkey 的用例（M2-B08·FIX-3 B-1）：XXpsk3 配对经电脑确认、加密回传 deviceId 之后，新起的 IK 会话在
 * 单次窗口内完成首次 device.webauthn_register——真实界面以 CDP 虚拟认证器注册 ES256 Passkey（不跳过、不 mock）；
 * 注册失败即附手机端提示失败。注册成功后再核对网关设备行已落库 webauthnRegisteredAt。
 */
export async function requirePasskey(world: World, label: string): Promise<Paired> {
  const result = await paired(world, label, 'register');
  expect(result.passkey?.registered, `device.webauthn_register over the real gateway; the phone showed: ${result.passkey?.message ?? '(nothing)'}`).toBe(
    true,
  );
  const device = (await result.gateway.audit()).companion_devices.find((row) => row.id === result.deviceId);
  expect(device?.webauthnRegisteredAt, 'the passkey registration is committed on the gateway device row').toEqual(expect.any(Number));
  return result;
}
