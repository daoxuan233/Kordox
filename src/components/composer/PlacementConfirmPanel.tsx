/**
 * 放置确认面板（M1-F04-A · placement_confirm）：四个入口（快速直答 / 编排 / 实测连通 / 自定义工具探测）与补救动作共用。
 *
 * - 独立 chunk：Composer / SpanRemedies / CustomDriverWizard / 算力池 / 初始化向导统一经
 *   React.lazy(() => import('./PlacementConfirmPanel')) 按需加载，只在收到放置挑战需要呈现确认 UI 时才加载，不进入口 JS、
 *   也不随预检浮层（PreflightBanner）静态打包（AD-20）。
 * - 挑战 → ConfirmGate「确认并继续」（只用冻结副本附服务端 confirm 重发）；失效 →「确认已过期 / 确认内容已变化」+
 *   原挑战摘要（已失效）+「重新提交以获取最新确认」；收敛 → 明示已按最新策略执行。作用域切换后（stale）按钮禁用并说明原因。
 * - 结构化目标（M06）：服务端挑战携带的 targets 逐项以中文列出（本机 / 设备 · 工具 · 厂商 · 模型；不展示规则 ID 与摘要
 *   哈希；只有厂商不同的目标同样可区分）。携票重发换来新挑战时并列「本次需要确认 / 上一次确认」，失效且服务端回报当前目标
 *   时并列「确认时 / 服务端当前」，差异项逐项标注；服务端明确回报当前目标为空时，说明已全部移出本次范围并逐项标注。
 *   服务端短摘要（规则说明）直接显示在面板中，不再只放在悬停提示里；英文缺省说明换成中文。
 * - 实测连通的整批探测（liveBatch，NEW-M02）：同批混合免确认工具与受策略限制工具时，免确认工具在拦截前可能已被调用一次，
 *   确认重发整批会再次调用——面板内明示这一额外消耗。
 * - 颜色只来自 tokens（FA-01），图标经 Icon 封装。
 */

import type { ReactNode } from 'react';
import { CircleCheck } from 'lucide-react';
import { Icon } from '../Icon';
import { ConfirmGate } from '../common/ConfirmGate';
import { confirmationCopy } from '../common/confirmationCopy';
import type { PlacementConfirmState, PlacementTargetView } from '../../state/preflight';
import '../../styles/preflight.css';

export const PLACEMENT_INVALIDATED_TITLE = { expired: '确认已过期', changed: '确认内容已变化' } as const;
export const PLACEMENT_CONVERGED_TEXT = '当前策略已无需确认，已按最新策略执行。';
export const PLACEMENT_REISSUE_LABEL = '重新提交以获取最新确认';
export const PLACEMENT_REISSUE_NOTE = '若当前策略已无需确认，将按最新策略直接执行。';
export const PLACEMENT_STALE_NOTE = '项目、会话或运行已切换，本次确认已失效，不会再发出请求。请回到原处重新发起。';
/** 实测连通整批探测的额外消耗提示（与 LiveProbeConfirm 的 LIVE_PROBE_MIXED_NOTE 同文）。 */
export const PLACEMENT_LIVE_BATCH_NOTE =
  '当同一批次混合免确认工具与受策略限制工具时，同批免确认工具在拦截前可能已被调用一次；确认重发整批会再次执行这些工具并额外消耗额度。';

/** 目标列表的标题与差异标注。 */
export const PLACEMENT_TARGETS_COPY = {
  pending: '将在以下目标上执行',
  next: '本次需要确认的目标',
  last: '上一次确认的目标',
  confirmed: '确认时的目标',
  current: '服务端当前的目标',
  /** 服务端明确回报当前目标为空。 */
  currentNone: '服务端当前目标：已全部移出本次范围',
  added: '新增',
  removed: '已不在本次范围',
} as const;

/** 后端缺省说明（未填写规则说明时 / 隔离覆写确认）的中文对照；其余为用户填写的规则说明，原样显示。 */
const DEFAULT_SUMMARY: Readonly<Record<string, string>> = {
  'Confirm execution on the selected device': '需要在所选设备上执行，请核对后确认。',
  'Confirm execution on the selected placements': '需要在所选的多个设备上执行，请逐项核对后确认。',
  'Allow direct writes to the project without isolation? The shadow snapshot covers tracked and unignored files only.':
    '本次运行将不经隔离工作区直接写入项目目录；写入前的影子快照只覆盖已纳入版本管理且未被忽略的文件。',
  'Allow direct writes to the project without isolation and enable repository Git hooks? The shadow snapshot covers tracked and unignored files only.':
    '本次运行将不经隔离工作区直接写入项目目录，并启用仓库自带的 Git 钩子；影子快照只覆盖已纳入版本管理且未被忽略的文件。',
  'Allow repository Git hooks to run during execution?': '执行期间将运行仓库自带的 Git 钩子脚本。',
};

/** 隔离覆写确认（仓库 Git 钩子）借用的服务端原因与通用文案不同，这里给出准确的操作说明。 */
const REPO_HOOKS_COPY = { title: '允许仓库 Git 钩子', detail: '执行期间将运行仓库自带的 Git 钩子脚本，确认只对本次运行生效。' } as const;

/** 服务端短摘要的可见文案：缺省说明换成中文，用户填写的规则说明原样（隐藏命令行确认参数）；无摘要返回 null。 */
function placementSummaryText(summary: string | null): string | null {
  if (!summary) return null;
  return DEFAULT_SUMMARY[summary] ?? `规则说明：${confirmationCopy(summary)}`;
}

/** 单个目标的中文描述：「本机 · codex · 厂商 openai · 模型 gpt-5-codex」/「设备 mac-mini · claude」。 */
function placementTargetLabel(target: PlacementTargetView): string {
  const where = target.local ? '本机' : target.deviceId ? `设备 ${target.deviceId}` : '远端设备';
  const provider = target.provider ? ` · 厂商 ${target.provider}` : '';
  const model = target.model ? ` · 模型 ${target.model}` : '';
  return confirmationCopy(`${where} · ${target.executable}${provider}${model}`);
}

/** 目标的对照键：位置 · 设备 · 厂商 · 工具 · 模型（只有厂商变化时同样视为不同目标）。 */
const targetKey = (target: PlacementTargetView): string =>
  [target.local, target.deviceId, target.provider, target.executable, target.model].join('|');

function TargetList({
  title,
  targets,
  others,
  mark,
  testId,
}: {
  title: string;
  targets: readonly PlacementTargetView[];
  /** 对照组：不在其中的项标注 mark（缺省不标注）。 */
  others?: readonly PlacementTargetView[];
  mark?: string;
  testId: string;
}) {
  if (targets.length === 0) return null;
  const known = others ? new Set(others.map(targetKey)) : null;
  return (
    <div className="placement-targets" data-testid={testId}>
      <span className="placement-targets-title">{title}</span>
      <ul>
        {targets.map((target, index) => (
          <li key={index}>
            {placementTargetLabel(target)}
            {known && !known.has(targetKey(target)) && <span className="placement-target-diff">（{mark}）</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface PlacementConfirmPanelProps {
  state: PlacementConfirmState;
  /** 操作名（如「发送消息」「启动编排」「实测连通」）。 */
  action: string;
  /** 操作对象（会话、工具名等）。 */
  target: string;
  /** 实测连通的整批探测（cli_probe live）：显示同批免确认工具可能被重复调用的额外消耗提示。 */
  liveBatch?: boolean;
}

export function PlacementConfirmPanel({ state, action, target, liveBatch = false }: PlacementConfirmPanelProps) {
  const { phase } = state;
  if (phase.kind === 'converged') {
    return (
      <div className="cmp-placement-done" role="status" data-testid="placement-converged">
        <Icon icon={CircleCheck} size="xs" />
        <span>{PLACEMENT_CONVERGED_TEXT}</span>
        <button type="button" className="btn-subtle btn-sm" onClick={state.dismiss}>
          知道了
        </button>
      </div>
    );
  }
  const shown = phase.kind === 'invalidated' ? phase.previous : phase.challenge;
  const invalidated =
    phase.kind === 'invalidated'
      ? phase.expired
        ? PLACEMENT_INVALIDATED_TITLE.expired
        : PLACEMENT_INVALIDATED_TITLE.changed
      : null;
  const summary = placementSummaryText(shown.summary);
  const copy = PLACEMENT_TARGETS_COPY;
  let targets: ReactNode;
  if (phase.kind === 'invalidated') {
    // current 存在（含服务端明确回报的空数组）即并列对照；未下发时只列确认时的目标
    targets = phase.current ? (
      <>
        <TargetList title={copy.confirmed} targets={phase.previous.targets} others={phase.current} mark={copy.removed} testId="placement-targets-confirmed" />
        {phase.current.length > 0 ? (
          <TargetList title={copy.current} targets={phase.current} others={phase.previous.targets} mark={copy.added} testId="placement-targets-current" />
        ) : (
          <p className="confirm-gate-note" data-testid="placement-targets-current-none">
            {copy.currentNone}
          </p>
        )}
      </>
    ) : (
      <TargetList title={copy.confirmed} targets={phase.previous.targets} testId="placement-targets-confirmed" />
    );
  } else {
    targets = phase.previous ? (
      <>
        <TargetList title={copy.next} targets={phase.challenge.targets} others={phase.previous.targets} mark={copy.added} testId="placement-targets" />
        <TargetList title={copy.last} targets={phase.previous.targets} others={phase.challenge.targets} mark={copy.removed} testId="placement-targets-last" />
      </>
    ) : (
      <TargetList title={copy.pending} targets={phase.challenge.targets} testId="placement-targets" />
    );
  }
  return (
    <ConfirmGate
      key={invalidated ? `void:${shown.gate.digest}` : shown.gate.digest}
      className="placement-confirm"
      action={action}
      target={target}
      impact={
        invalidated
          ? '服务端已不再接受之前的确认。是否重新提交由你决定，不会自动发出任何请求。'
          : '确认后将以发起时的同一份请求继续执行，期间的编辑不会混入。'
      }
      challenge={shown}
      reasonCopy={shown.scope === 'isolation' && shown.gate.reason === 'verify_trust' ? REPO_HOOKS_COPY : undefined}
      invalidated={invalidated}
      busy={state.busy}
      confirmDisabled={state.stale}
      confirmLabel={invalidated ? PLACEMENT_REISSUE_LABEL : '确认并继续'}
      cancelLabel="放弃"
      onCancel={state.dismiss}
      onConfirm={invalidated ? state.reissue : state.confirm}
    >
      {summary && (
        <p className="confirm-gate-note" data-testid="placement-summary">
          {summary}
        </p>
      )}
      {targets}
      {liveBatch && (
        <p className="confirm-gate-note" data-testid="placement-live-batch">
          {PLACEMENT_LIVE_BATCH_NOTE}
        </p>
      )}
      {invalidated && (
        <p className="confirm-gate-note" data-testid="placement-reissue-note">
          {PLACEMENT_REISSUE_NOTE}
        </p>
      )}
      {state.stale && (
        <p className="confirm-gate-note" role="note" data-testid="placement-stale">
          {PLACEMENT_STALE_NOTE}
        </p>
      )}
    </ConfirmGate>
  );
}

export default PlacementConfirmPanel;
