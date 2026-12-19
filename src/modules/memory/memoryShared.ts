/**
 * memory · 模块内共用的纯函数：错误文案、请求编号、版本号主次比较与状态文案。
 */

import { toAppError } from '../../ipc/errors';
import type { MemoryCandidateKind, MemoryItemView } from '../../ipc/types';
import { describeError } from '../../components/common/errorCatalog';

export function errorText(error: unknown): string {
  const { title, body } = describeError(toAppError(error));
  return body ? `${title}：${body}` : title;
}

/** 候选处理的请求编号（UUID；后端要求 16–128 个字符）。 */
export function newRequestId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return uuid;
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return Array.from(bytes, (byte, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + byte.toString(16).padStart(2, '0')).join('');
}

/** 版本号的「主.次」部分（如 0.51.4 → 0.51）；无法解析时为 null。 */
export function majorMinor(version: string): string | null {
  const match = /^v?(\d+)\.(\d+)(?:\.|$)/i.exec(version.trim());
  return match ? `${Number(match[1])}.${Number(match[2])}` : null;
}

export function formatTime(ms: number | null): string {
  if (ms === null) return '—';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

export const KIND_LABEL: Readonly<Record<MemoryCandidateKind, string>> = {
  regression_test: '回归测试',
  ast_grep_rule: '结构规则',
  soft_rule: '约定提示',
};

export const SYNC_LABEL: Readonly<Record<MemoryItemView['syncState'], string>> = {
  pending_sync: '待同步到工作树',
  synced: '已同步',
  conflict: '与工作树内容冲突',
};
