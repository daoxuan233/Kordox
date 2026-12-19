/**
 * 实测连通二次确认（FE-07 · CP §8.3「live 探针需二次确认并提示消耗配额」· 定稿 §9.1「远端 live 探针需二次确认」；
 * V1.1 M0：文案由「Live 探活」改为「实测连通（消耗额度）」，与「免费体检」对应；V1.2 M0-F04：远端文案中立化）。
 *
 * - 无论「仅本机」还是「含远端设备」，点击实测按钮后先展开本面板；只有点击「确认实测连通」才会调用
 *   cli_probe({ live: true, executables })。取消 / Esc 不发起任何调用。
 * - 文案明示会真实调用模型并消耗额度，建议先用免费体检；逐项列出将被探测的 executables 与不在范围的
 *   本机工具（被安全策略的放置规则禁止在本机运行，或后端已禁用：不探测、不调用）。
 * - 无障碍：role="alertdialog"（嵌在 NodesModal 内的非模态确认区），打开时焦点落在「取消」（安全缺省）；
 *   Esc 只取消本面板（preventDefault，NodesModal 与全局快捷键据此不再关闭模态）。
 */

import { useEffect, useId, useRef, type KeyboardEvent } from 'react';
import { Lock, TriangleAlert, Zap } from 'lucide-react';
import { Icon } from '../Icon';
import type { LiveProbeScope } from '../../state/probe';

/** 二次确认的固定提示语（单测断言此文案）。 */
export const LIVE_PROBE_WARNING = '实测连通会真实调用模型，消耗模型或远端设备额度；建议先用免费体检';

/**
 * 整批探测的额外消耗提示（NEW-M02）：放置规则要求确认时整批请求被拦截，但同批免确认的工具可能已先被调用一次；确认后重发
 * 整批会再次调用它们（与 PlacementConfirmPanel 的 PLACEMENT_LIVE_BATCH_NOTE 同文）。
 */
export const LIVE_PROBE_MIXED_NOTE =
  '当同一批次混合免确认工具与受策略限制工具时，同批免确认工具在拦截前可能已被调用一次；确认重发整批会再次执行这些工具并额外消耗额度。';

export interface LiveProbeConfirmProps {
  scope: LiveProbeScope;
  /** 将被探测的 executables（已按放置规则过滤）。 */
  executables: readonly string[];
  /** 本机被禁止或禁用、不在范围内的工具。 */
  excluded: readonly string[];
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export const SCOPE_TITLE: Readonly<Record<LiveProbeScope, string>> = {
  local: '仅本机',
  remote: '含远端设备',
};

const SCOPE_DETAIL: Readonly<Record<LiveProbeScope, string>> = {
  local: '本机工具会用一条极短的提示真实调用一次模型（消耗模型额度）；不会触达远端设备。',
  remote:
    '除本机工具外，还会经已配置的远端通道在远端设备上创建一次真实的测试任务（消耗远端设备额度，首次响应较慢）；免费体检只检查工具与节点列表。',
};

export const CONFIRM_LABEL: Readonly<Record<LiveProbeScope, string>> = {
  local: '确认实测连通（消耗模型额度）',
  remote: '确认实测连通（消耗远端额度）',
};

/** 不在范围的本机工具说明（单测断言此文案）。 */
export const EXCLUDED_NOTE = '本机由安全策略禁止或已禁用，不会调用';

export function LiveProbeConfirm({ scope, executables, excluded, busy, onConfirm, onCancel }: LiveProbeConfirmProps) {
  const titleId = useId();
  const descId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, [scope]);

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    onCancel();
  };

  return (
    <section
      className={`np-confirm scope-${scope}`}
      role="alertdialog"
      aria-modal="false"
      aria-labelledby={titleId}
      aria-describedby={descId}
      data-scope={scope}
      onKeyDown={handleKeyDown}
    >
      <div className="np-confirm-head">
        <Icon icon={TriangleAlert} size="sm" />
        <h3 id={titleId}>确认实测连通 · {SCOPE_TITLE[scope]}</h3>
      </div>
      <div id={descId} className="np-confirm-body">
        <p className="np-confirm-warn">{LIVE_PROBE_WARNING}</p>
        <p className="np-confirm-detail">{SCOPE_DETAIL[scope]}</p>
        <p className="np-confirm-detail" data-testid="live-probe-mixed">
          {LIVE_PROBE_MIXED_NOTE}
        </p>
      </div>
      <div className="np-confirm-scope">
        <span>将检测：</span>
        {executables.length > 0 ? (
          <span className="np-chips" role="list" aria-label="将探测的 executables">
            {executables.map((id) => (
              <code key={id} className="np-chip" role="listitem">
                {id}
              </code>
            ))}
          </span>
        ) : (
          <span className="np-muted">没有可检测的工具（状态读取中或均不可用）</span>
        )}
      </div>
      {excluded.length > 0 && (
        <p className="np-confirm-excluded">
          <Icon icon={Lock} size="xs" />
          <span>
            不在范围：本机 {excluded.join('、')}（{EXCLUDED_NOTE}）
          </span>
        </p>
      )}
      <div className="np-confirm-actions">
        <button ref={cancelRef} type="button" className="btn-subtle btn-sm" onClick={onCancel}>
          取消
        </button>
        <button
          type="button"
          className="btn-danger btn-sm"
          onClick={onConfirm}
          disabled={busy || executables.length === 0}
        >
          <Icon icon={Zap} size="xs" />
          {CONFIRM_LABEL[scope]}
        </button>
      </div>
    </section>
  );
}
