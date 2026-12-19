/**
 * PolicyConfirmGate：安全策略变更的服务端两段确认（ApprovalGuard · MAJOR-1）。
 *
 * - 只在 `usePolicyStore.pendingConfirm` 非空时渲染：用 ConfirmGate 展示档位、原因、服务端摘要与摘要前缀，
 *   风险插槽逐条列出本次变更（预设、放置规则条数、凭据透传白名单增删）。
 * - 「确认保存」→ `confirmPending()`（带确认凭据重发）；「取消」→ `cancelPending()`：策略保持原样，
 *   发起保存的界面（设置页 / 首启向导第 3 步）随之恢复可操作，不会卡住。
 * - 卸载守卫：登记挂载中的宿主数；最后一个宿主卸载时自动放弃仍挂起的确认，避免下次打开时残留旧挑战。
 *   若此刻确认请求仍在途（cancelPending 不生效），则等请求落定后再判断：届时仍无宿主挂载、而服务端换发了新挑战
 *   （或首个保存请求才返回挑战）时自动清理 pendingConfirm，避免之后的 save() 因残留挂起而静默返回 null。
 */

import { useEffect } from 'react';
import type { PolicyPresetId, PolicyProfile, PolicyUpdateReq } from '../../ipc/types';
import { usePolicyStore } from '../../state/policy';
import { ConfirmGate } from './ConfirmGate';

export const POLICY_PRESET_LABEL: Readonly<Record<PolicyPresetId, string>> = {
  standard: '标准模式',
  strict: '严格隔离',
  custom: '自定义规则',
};

function diffNames(from: readonly string[], to: readonly string[]): string[] {
  return to.filter((name) => !from.includes(name));
}

/** 本次策略变更的逐条中文说明（相对当前策略）；没有可识别的差异时返回空数组。 */
export function describePolicyChange(req: PolicyUpdateReq, current: PolicyProfile | null): string[] {
  const lines: string[] = [];
  if (current === null || current.id !== req.id) {
    const from = current ? POLICY_PRESET_LABEL[current.id] : '未设置';
    lines.push(`预设：${from} → ${POLICY_PRESET_LABEL[req.id]}`);
  }
  const rulesBefore = current?.rules.placementRules.length ?? 0;
  const rulesAfter = req.rules ? req.rules.placementRules.length : rulesBefore;
  if (rulesAfter !== rulesBefore) lines.push(`放置规则：${rulesBefore} 条 → ${rulesAfter} 条`);
  const before = current?.passthroughAllowlist ?? {};
  const after = req.passthroughAllowlist ?? before;
  const drivers = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const driver of drivers) {
    const added = diffNames(before[driver] ?? [], after[driver] ?? []);
    const removed = diffNames(after[driver] ?? [], before[driver] ?? []);
    if (added.length > 0) lines.push(`${driver}：新增凭据透传 ${added.join('、')}`);
    if (removed.length > 0) lines.push(`${driver}：移除凭据透传 ${removed.join('、')}`);
  }
  return lines;
}

/** 当前挂载中的 PolicyConfirmGate 宿主数（设置页、首启向导第 3 步各自挂载一个）。 */
let mountedHosts = 0;
/** 最后一个宿主卸载时请求仍在途：等待其落定的 store 订阅（同一时刻至多一个）。 */
let orphanWatch: (() => void) | null = null;

function stopOrphanWatch(): void {
  const unsubscribe = orphanWatch;
  orphanWatch = null;
  unsubscribe?.();
}

/** 没有宿主挂载时放弃挂起的确认；请求在途时等它落定（saving → false）后再判断一次。 */
function releaseWhenOrphaned(): void {
  if (mountedHosts > 0) return;
  const state = usePolicyStore.getState();
  if (!state.saving) {
    state.cancelPending();
    return;
  }
  if (orphanWatch !== null) return;
  orphanWatch = usePolicyStore.subscribe((next) => {
    if (next.saving) return;
    stopOrphanWatch();
    // 期间若有新宿主挂载，由它展示服务端换发的新挑战；否则自动清理（Promise 落定为 null，不写 saveError）
    if (mountedHosts === 0) next.cancelPending();
  });
}

export interface PolicyConfirmGateProps {
  className?: string;
}

export function PolicyConfirmGate({ className }: PolicyConfirmGateProps) {
  const pending = usePolicyStore((state) => state.pendingConfirm);
  const saving = usePolicyStore((state) => state.saving);
  const profile = usePolicyStore((state) => state.profile);
  const confirmPending = usePolicyStore((state) => state.confirmPending);
  const cancelPending = usePolicyStore((state) => state.cancelPending);

  // 卸载守卫：登记宿主挂载；最后一个宿主卸载时放弃挂起的确认（确认请求在途则等其落定后补做清理）
  useEffect(() => {
    mountedHosts += 1;
    stopOrphanWatch();
    return () => {
      mountedHosts -= 1;
      releaseWhenOrphaned();
    };
  }, []);

  if (pending === null) return null;
  const changes = describePolicyChange(pending.req, profile);

  return (
    <ConfirmGate
      key={pending.challenge.gate.digest}
      className={className}
      action="保存安全策略"
      target={POLICY_PRESET_LABEL[pending.req.id]}
      impact="服务端要求确认此次安全策略变更；确认后从下一次运行起生效，并写入审计日志。"
      challenge={pending.challenge}
      risk={
        changes.length > 0 ? (
          <ul className="confirm-gate-changes" aria-label="本次变更">
            {changes.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : undefined
      }
      busy={saving}
      confirmLabel="确认保存"
      onCancel={cancelPending}
      onConfirm={async () => {
        await confirmPending();
      }}
    />
  );
}
