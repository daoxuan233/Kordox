import type { CommandReq, FeatureSettings } from '../types';

const FEATURE_KEYS = ['evidence.report', 'routing.learning', 'memory.astGrep'] as const;
type FeatureKey = (typeof FEATURE_KEYS)[number];

function invalid(message: string): never {
  throw { code: 'INVALID_ARGUMENT', message, retryable: false };
}

export function rejectFeatureSettingsPatch(req: unknown): void {
  if (typeof req !== 'object' || req === null) return;
  for (const key of FEATURE_KEYS) {
    if (Object.hasOwn(req, key)) invalid(key + ': use feature_setting_set instead of settings_update');
  }
}

function isFeatureKey(key: string): key is FeatureKey {
  return FEATURE_KEYS.some((known) => known === key);
}

function hasUnknownFields(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).some((field) => !allowed.includes(field));
}

function isLocalAbsolute(path: unknown): path is string {
  if (typeof path !== 'string' || path.includes('\0') || /^[\\/]{2}/.test(path)) return false;
  const windows = typeof navigator !== 'undefined'
    && (navigator.platform.startsWith('Win') || /\bWindows\b/.test(navigator.userAgent));
  return windows ? /^[a-z]:[\\/]/i.test(path) : path.startsWith('/');
}

// Match semver::Version, including u64 core components and prerelease zero rules.
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function isSemver(version: unknown): version is string {
  if (typeof version !== 'string') return false;
  const parts = SEMVER.exec(version);
  return parts !== null && parts[0] === version
    && parts.slice(1, 4).every((n) => BigInt(n) < 2n ** 64n)
    && (parts[4]?.split('.').every((part) => !/^0\d+$/.test(part)) ?? true);
}

export function createFeatureSettingsMock() {
  let settings: FeatureSettings = {
    evidenceReport: { enabled: true },
    routingLearning: { suggest: true, auto: false, mode: 'suggest' },
    astGrep: { source: 'bundled' },
  };
  const get = (): FeatureSettings => ({
    evidenceReport: { ...settings.evidenceReport },
    routingLearning: { ...settings.routingLearning },
    astGrep: { ...settings.astGrep },
  });

  function set({ key, value }: CommandReq<'feature_setting_set'>): FeatureSettings {
    if (!isFeatureKey(key)) invalid('feature_setting_set: key is not a supported feature setting');
    const fieldError = (field: string): never => invalid(key + ': invalid ' + field);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return fieldError('value');
    const input = value as Record<string, unknown>;
    if (input.v !== 1) return fieldError('value.v');
    switch (key) {
      case 'evidence.report': {
        if (hasUnknownFields(input, ['v', 'enabled'])) return fieldError('value.*');
        if (typeof input.enabled !== 'boolean') return fieldError('value.enabled');
        settings = { ...settings, evidenceReport: { enabled: input.enabled } };
        break;
      }
      case 'routing.learning': {
        if (hasUnknownFields(input, ['v', 'suggest', 'auto'])) return fieldError('value.*');
        const { suggest, auto } = input;
        if (typeof suggest !== 'boolean') return fieldError('value.suggest');
        if (typeof auto !== 'boolean' || (auto && !suggest)) return fieldError('value.auto');
        settings = { ...settings, routingLearning: { suggest, auto, mode: auto ? 'auto' : suggest ? 'suggest' : 'off' } };
        break;
      }
      case 'memory.astGrep': {
        const { source, path, sha256, version, confirmedAt } = input;
        if (source === 'bundled') {
          if (hasUnknownFields(input, ['v', 'source'])) return fieldError('value.*');
          settings = { ...settings, astGrep: { source } };
          break;
        }
        if (source !== 'external') return fieldError('value.source');
        if (hasUnknownFields(input, ['v', 'source', 'path', 'sha256', 'version', 'confirmedAt'])) return fieldError('value.*');
        if (!isLocalAbsolute(path)) return fieldError('value.path');
        if (typeof sha256 !== 'string' || sha256.length !== 64 || /[^0-9a-f]/.test(sha256)) return fieldError('value.sha256');
        if (!isSemver(version)) return fieldError('value.version');
        if (typeof confirmedAt !== 'number' || !Number.isInteger(confirmedAt) || confirmedAt <= 0 || confirmedAt >= 2 ** 64) {
          return fieldError('value.confirmedAt');
        }
        settings = { ...settings, astGrep: { source, path, sha256, version, confirmedAt } };
        break;
      }
    }
    return get();
  }

  return { get, set };
}
