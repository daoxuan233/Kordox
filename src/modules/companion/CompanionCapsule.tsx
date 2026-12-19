/**
 * companion · 顶栏「手机」胶囊（'topbar.capsule'，懒块预算 companionCapsule ≤ 3,000 B gzip）。
 *
 * - L0（网关关闭且无设备）→ 不渲染、不输出 data-companion-capsule；L1「手机 · 离线」（灰）；L2「手机 · LAN / Tailnet /
 *   中继」+ 待处理计数。L1 / L2 根元素带 data-companion-capsule="visible"（仅作可见性断言与测试选择器，不承载状态）。
 * - 持有防休眠时悬停提示原因（并提醒合盖仍会睡眠）；数据全部来自服务端状态（UI-5），本组件不推断档位或路径。
 * - 点击进入「工作看板 · 等你」：经宿主 ctx 提供的 openWaiting 回调请求（扩展不自行操作路由或写宿主 store）；
 *   宿主未提供该回调时计数只作展示。
 * - 不引用模块样式表（RQ-4 第 1 条）：只用既有 .dot 类与设计 token 内联样式；状态只经 ./status 读取与订阅
 *   （不引用 ./api，胶囊懒块不携带写路径），类型为纯类型引用。
 */

import { useEffect, useState } from 'react';
import type { SlotExtensionProps, TopbarCapsuleContext } from '../../kernel/slotContexts';
import type { CompanionPath, CompanionStatus } from './api';
import { companionStatus, subscribeCompanionStatus } from './status';

export const PATH_LABEL: Readonly<Record<CompanionPath, string>> = { lan: 'LAN', tailnet: 'Tailnet', relay: '中继' };

export type CapsuleLevel = 'L0' | 'L1' | 'L2';

/** 降噪分级：网关关闭且无设备 = L0；有在线会话且有当前路径 = L2；其余 = L1（离线）。 */
export function capsuleLevel(status: CompanionStatus | null): CapsuleLevel {
  if (status === null || (!status.gatewayEnabled && status.devices === 0)) return 'L0';
  return status.gatewayEnabled && status.sessions > 0 && status.activePath !== null ? 'L2' : 'L1';
}

/** 胶囊 ctx 的可选扩展字段：宿主提供时，点击胶囊打开「工作看板 · 等你」。 */
type CapsuleContext = TopbarCapsuleContext & { readonly openWaiting?: () => void };

export default function CompanionCapsule({ ctx }: SlotExtensionProps<'topbar.capsule'>) {
  const [status, setStatus] = useState<CompanionStatus | null>(null);

  useEffect(() => {
    let alive = true;
    const off = subscribeCompanionStatus((next) => {
      if (alive) setStatus(next);
    });
    companionStatus().then(
      (next) => {
        if (alive) setStatus(next);
      },
      () => {
        if (alive) setStatus(null);
      },
    );
    return () => {
      alive = false;
      off();
    };
  }, []);

  const level = capsuleLevel(status);
  if (status === null || level === 'L0') return null;

  const path = level === 'L2' ? status.activePath : null;
  const label = path ? `手机 · ${PATH_LABEL[path]}` : '手机 · 离线';
  const pending = path ? status.pending : 0;
  const tip = status.keepAwake.held
    ? `防休眠中：${status.keepAwake.reason ?? '保持手机网关在线'}。合盖仍会睡眠。`
    : path
      ? '手机已连接'
      : '手机未连接';
  const openWaiting = (ctx as CapsuleContext).openWaiting;
  const text = (
    <>
      <span className={`dot ${path ? 'ok' : 'idle'}`} aria-hidden="true" />
      <span>{label}</span>
      {pending > 0 && (
        <span data-companion-pending={pending} style={{ fontWeight: 600, color: 'var(--signal)' }}>
          {pending}
        </span>
      )}
    </>
  );
  const style = {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    height: 26,
    padding: '0 10px',
    border: '1px solid var(--border-default)',
    borderRadius: 999,
    background: 'var(--bg-surface)',
    color: path ? 'var(--text-primary)' : 'var(--text-muted)',
    font: 'inherit',
    fontSize: 12,
    whiteSpace: 'nowrap',
  } as const;
  const summary = `${label}${pending > 0 ? `，${pending} 项待处理` : ''}。${tip}`;

  return openWaiting && pending > 0 ? (
    <button
      type="button"
      data-companion-capsule="visible"
      data-level={level}
      title={tip}
      aria-label={`${summary}点击打开工作看板「等你」`}
      style={{ ...style, cursor: 'pointer' }}
      onClick={openWaiting}
    >
      {text}
    </button>
  ) : (
    <span data-companion-capsule="visible" data-level={level} role="status" title={tip} aria-label={summary} style={style}>
      {text}
    </span>
  );
}
