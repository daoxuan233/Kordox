// 运行期配置（M2-UD-01）：托管源 base 与 WebAuthn rpId 一律来自构建 / 运行配置，源码不含任何真实域名。
// - base：Vite 构建期由 KORDOX_COMPANION_BASE 决定，运行期经 import.meta.env.BASE_URL 读取；
// - rpId：VITE_COMPANION_RP_ID，缺省为当前页面的 location.hostname；
// - 官方中继默认关闭（M2-UD-06）；首次开启时由用户二选一「官方 / 自托管」。

export interface CompanionConfig {
  readonly base: string;
  readonly rpId: string;
  readonly buildInfoUrl: string;
  readonly relayEnabledByDefault: false;
}

export interface ConfigEnv {
  readonly BASE_URL?: string;
  readonly VITE_COMPANION_RP_ID?: string;
}

export function resolveConfig(env: ConfigEnv, hostname: string): CompanionConfig {
  const base = env.BASE_URL && env.BASE_URL.length > 0 ? env.BASE_URL : '/';
  const rpId = env.VITE_COMPANION_RP_ID?.trim() || hostname;
  if (!rpId) throw new Error('WebAuthn rpId is not configured');
  return {
    base,
    rpId,
    buildInfoUrl: `${base.endsWith('/') ? base : `${base}/`}build-info.json`,
    relayEnabledByDefault: false,
  };
}

export function currentConfig(): CompanionConfig {
  return resolveConfig(
    {
      BASE_URL: import.meta.env.BASE_URL,
      VITE_COMPANION_RP_ID: import.meta.env.VITE_COMPANION_RP_ID as string | undefined,
    },
    globalThis.location?.hostname ?? '',
  );
}
