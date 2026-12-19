/**
 * M2-F02 · 工作看板「等你处理」区段的只读 IPC 包装（C-49；UI-2：宿主 IPC 包装落在自身懒块目录）。
 *
 * - 只被 WorkBoard（懒块）引用，不进入口包（fe-bundle-budget FA-13）；不新增 IPC，只类型化调用两个既有只读命令：
 *   `inbox_list{segment}`（与手机端 inbox.list 共用服务端收件箱投影）与 `companion_status`（网关状态 + pairedDeviceCount）。
 * - 返回形状逐字段校验：缺字段或非法值（计数不是非负安全整数等）一律抛出 CLIENT_PROTOCOL，调用方据此展示错误卡，
 *   绝不把缺失当 0。
 * - 模块在位只看运行期 enabledModules（由调用方读取），本文件不以静态命令表推断后端是否编译了手机远程模块。
 */

import { invokeCommand } from '../../ipc/client';
import { AppError } from '../../ipc/errors';
import type { CompanionStatus, InboxListResult } from '../../ipc/types';

export type InboxSegment = InboxListResult['cards'][number]['segment'];
export type InboxCard = InboxListResult['cards'][number];
export type InboxPage = InboxListResult;

/** 网关在位判定只需要的两项：网关是否开启、已配对且未吊销的设备数。 */
export interface CompanionPresence {
  readonly gatewayEnabled: boolean;
  readonly pairedDeviceCount: number;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function protocol(message: string): AppError {
  return new AppError('CLIENT_PROTOCOL', message);
}

/** `companion_status` 的在位字段（网关状态 + pairedDeviceCount）；字段缺失或非法时抛错，不按 0 处理。 */
export function readPresence(value: unknown): CompanionPresence {
  if (!isRecord(value) || typeof value.gatewayEnabled !== 'boolean' || !isCount(value.pairedDeviceCount)) {
    throw protocol('手机远程状态缺少网关状态或已配对设备数');
  }
  return { gatewayEnabled: value.gatewayEnabled, pairedDeviceCount: value.pairedDeviceCount };
}

function isCard(value: unknown): value is InboxCard {
  return (
    isRecord(value) &&
    typeof value.runId === 'string' &&
    value.runId !== '' &&
    typeof value.segment === 'string' &&
    isCount(value.queuedBehind) &&
    typeof value.externalApprovalOnly === 'boolean'
  );
}

/** `inbox_list` 结果：cards 逐项校验、nextCursor 为字符串或 null；不符即抛错。 */
export function readInbox(value: unknown): InboxListResult {
  if (!isRecord(value) || !Array.isArray(value.cards) || !value.cards.every(isCard)) {
    throw protocol('收件箱返回的事项形状不符合约定');
  }
  if (value.nextCursor !== null && typeof value.nextCursor !== 'string') throw protocol('收件箱分页游标不符合约定');
  return { cards: value.cards, nextCursor: value.nextCursor };
}

/** 只读：服务端收件箱投影（按分段）。 */
export async function listInbox(segment: InboxSegment): Promise<InboxListResult> {
  return readInbox(await invokeCommand('inbox_list', { segment }));
}

/** 只读：手机远程网关在位信息（`companion_status`）。 */
export async function companionPresence(): Promise<CompanionPresence> {
  const status: CompanionStatus = await invokeCommand('companion_status', undefined);
  return readPresence(status);
}
