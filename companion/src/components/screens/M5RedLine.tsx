// 红线边界：只接受电脑端外部审批的事项物理不渲染任何操作按钮；
// 远端任务重试须先展开旧任务摘要并勾选核对，确认按钮才可用（签名时携带旧任务摘要的核对凭据）。
// live 模式（已配对）：所选事项为 externalApprovalOnly / pc_only 时同样零操作按钮；远端任务重试经统一签批流提交
// decision.resolve{…, ackPriorRemoteJob{remoteJobId, priorSummaryDigest}}（T3 经所见即所签以 Passkey 签名）；
// 旧任务摘要与核对凭据缺失时不渲染确认按钮；M3 只读兜底的事项（未识别类型 / 摘要异常 / 未知决策类型 / 弱隔离运行）
// 不交出任何决策字段，同样只显示原因、不渲染确认按钮。

import { DEMO_ACK_PRIOR_REMOTE_JOB, DEMO_GUARD_FORBIDDEN, DEMO_PRIOR_JOB } from '../../app/demo';
import {
  liveDetailOf,
  runConfirmable,
  useLiveDraft,
  useLiveMode,
  useSelectedItem,
  type LiveItem,
} from '../../app/live-ui';
import { go } from '../../app/router';
import { useStore } from '../../app/store';
import { boundaryStore, prepareSign, showToast } from '../../app/ui-state';
import { DESKTOP_ONLY_MESSAGE } from '../../ccp/errors';
import { shortHex } from '../ui/labels';
import { FlowBanner, NoSelection, useFlowBusy } from '../ui/LiveBits';
import { Screen } from '../ui/Screen';
import { ThemeLine } from '../ui/ThemeBadge';
import { TierBadge } from '../ui/TierBadge';

const EXTERNAL_ONLY = DEMO_GUARD_FORBIDDEN.reason === 'ExternalApprovalOnlyForbidden';

export function M5RedLine() {
  return useLiveMode() ? <LiveRedLine /> : <DemoRedLine />;
}

function DemoRedLine() {
  const expanded = useStore(boundaryStore, (state) => state.expanded);
  const acknowledged = useStore(boundaryStore, (state) => state.acknowledged);
  const ready = expanded && acknowledged;

  return (
    <Screen id="boundary" back="inbox">
      {EXTERNAL_ONLY && (
        <section class="card card-danger" aria-label="外部审批事项" data-external-approval="true">
          <div class="row">
            <h2 class="card-title">外部审批事项</h2>
            <TierBadge tier="t3" text="仅限电脑" />
          </div>
          <p>该事项只接受电脑端的外部审批，手机端不提供任何确认操作。</p>
          <p class="desk-note">{DESKTOP_ONLY_MESSAGE}</p>
        </section>
      )}

      <section class="card" aria-label="远端任务重试">
        <div class="row">
          <h2 class="card-title">远端任务重试</h2>
          <TierBadge tier="t3" />
        </div>
        <p class="muted">重试会在远端节点派发新的尝试。确认前请先展开并核对旧任务摘要。</p>
        <button
          type="button"
          class="btn btn-ghost"
          aria-expanded={expanded}
          aria-controls="prior-job"
          onClick={() => boundaryStore.update((state) => ({ ...state, expanded: !state.expanded }))}
        >
          {expanded ? '收起旧任务摘要' : '展开旧任务摘要'}
        </button>
        {expanded && (
          <dl class="kv" id="prior-job">
            <dt>旧任务</dt>
            <dd>{DEMO_PRIOR_JOB.title}</dd>
            <dt>执行节点</dt>
            <dd class="mono">{DEMO_PRIOR_JOB.node}</dd>
            <dt>当前状态</dt>
            <dd>{DEMO_PRIOR_JOB.state}</dd>
            <dt>最后一步</dt>
            <dd>{DEMO_PRIOR_JOB.lastStep}</dd>
            <dt>摘要指纹</dt>
            <dd class="mono">{shortHex(DEMO_ACK_PRIOR_REMOTE_JOB.priorSummaryDigest)}</dd>
          </dl>
        )}
        <label class="check">
          <input
            type="checkbox"
            checked={acknowledged}
            disabled={!expanded}
            onClick={(event) => {
              const checked = event.currentTarget.checked;
              boundaryStore.update((state) => ({ ...state, acknowledged: checked }));
            }}
          />
          <span>我已核对旧任务状态，同意派发新尝试</span>
        </label>
        {!expanded && <p class="muted small">请先展开旧任务摘要。</p>}
        <button
          type="button"
          class="btn btn-primary"
          disabled={!ready}
          onClick={() => {
            if (!ready) return;
            prepareSign('remote');
            go('sign');
          }}
        >
          确认重试并签名
        </button>
      </section>
    </Screen>
  );
}

// ── live ────────────────────────────────────────────────────────────────────────

/** 远端任务重试对应的冻结选项（DecisionChoiceKind）：只在电脑冻结的列表包含时才提交，绝不补造。 */
const RETRY_CHOICE = 'retry_step';

interface RetryDraft {
  readonly expanded: boolean;
  readonly acknowledged: boolean;
  readonly done: boolean;
}

const EMPTY_DRAFT: RetryDraft = { expanded: false, acknowledged: false, done: false };

function LiveRedLine() {
  const item = useSelectedItem();
  if (!item) {
    return (
      <Screen id="boundary" back="inbox">
        <NoSelection what="红线事项" />
      </Screen>
    );
  }
  return item.desktopOnly ? <LiveExternalOnly item={item} /> : <LiveRetry key={item.card.runId} item={item} />;
}

/** 只接受电脑端外部审批（或 pc_only）：物理不渲染任何操作按钮。 */
function LiveExternalOnly({ item }: { readonly item: LiveItem }) {
  return (
    <Screen id="boundary" back="inbox">
      <section class="card card-danger" aria-label="外部审批事项" data-external-approval="true" data-run={item.card.runId}>
        <div class="row">
          <h2 class="card-title">{item.summary.title}</h2>
          <TierBadge tier="t3" text="仅限电脑" />
        </div>
        {item.summary.detail && <p>{item.summary.detail}</p>}
        <p>该事项只接受电脑端的外部审批，手机端不提供任何确认操作。</p>
        <p class="desk-note">{DESKTOP_ONLY_MESSAGE}</p>
      </section>
    </Screen>
  );
}

function LiveRetry({ item }: { readonly item: LiveItem }) {
  const runId = item.card.runId;
  const [fresh, patch] = useLiveDraft(`boundary:${runId}`, EMPTY_DRAFT);
  const busy = useFlowBusy('boundary');
  const detail = liveDetailOf(item.event);
  const choice = detail.options.find((option) => option.id === RETRY_CHOICE)?.id ?? null;
  const job = detail.priorJob;
  const actionable =
    choice !== null &&
    detail.decisionId !== null &&
    detail.rev !== null &&
    detail.remoteJobId !== null &&
    detail.priorSummaryDigest !== null &&
    job !== null;
  const ready = actionable && fresh.expanded && fresh.acknowledged && !busy && !fresh.done;

  const submit = async (): Promise<void> => {
    if (!ready || choice === null || detail.decisionId === null || detail.rev === null) return;
    if (detail.remoteJobId === null || detail.priorSummaryDigest === null) return;
    const result = await runConfirmable(
      'decision.resolve',
      {
        runId,
        decisionId: detail.decisionId,
        expectedRev: detail.rev,
        choice,
        ackPriorRemoteJob: { remoteJobId: detail.remoteJobId, priorSummaryDigest: detail.priorSummaryDigest },
      },
      { title: '远端任务重试', returnTo: 'boundary', target: { runId, action: 'decision' } },
    );
    if (result !== null) {
      patch({ done: true });
      showToast('已签名派发新的尝试');
    }
  };

  return (
    <Screen id="boundary" back="inbox">
      <section class="card" aria-label="远端任务重试" data-run={runId}>
        <div class="row">
          <h2 class="card-title">{item.summary.title}</h2>
          <TierBadge tier="t3" />
        </div>
        <ThemeLine theme={item.theme} />
        <p class="muted">重试会在远端节点派发新的尝试。确认前请先展开并核对旧任务摘要。</p>
        {!actionable ? (
          <p class="desk-note" role="note">
            {item.theme.readOnlyReason ?? `旧任务摘要或核对凭据缺失，手机无法核对。${DESKTOP_ONLY_MESSAGE}`}
          </p>
        ) : (
          <>
            <button
              type="button"
              class="btn btn-ghost"
              aria-expanded={fresh.expanded}
              aria-controls="prior-job"
              onClick={() => patch({ expanded: !fresh.expanded })}
            >
              {fresh.expanded ? '收起旧任务摘要' : '展开旧任务摘要'}
            </button>
            {fresh.expanded && job && (
              <dl class="kv" id="prior-job">
                <dt>旧任务</dt>
                <dd>{job.title}</dd>
                <dt>执行节点</dt>
                <dd class="mono">{job.node}</dd>
                <dt>当前状态</dt>
                <dd>{job.state}</dd>
                <dt>最后一步</dt>
                <dd>{job.lastStep}</dd>
                <dt>摘要指纹</dt>
                <dd class="mono">{shortHex(detail.priorSummaryDigest ?? '')}</dd>
              </dl>
            )}
            <label class="check">
              <input
                type="checkbox"
                checked={fresh.acknowledged}
                disabled={!fresh.expanded || fresh.done}
                onClick={(event) => patch({ acknowledged: event.currentTarget.checked })}
              />
              <span>我已核对旧任务状态，同意派发新尝试</span>
            </label>
            {!fresh.expanded && <p class="muted small">请先展开旧任务摘要。</p>}
            <FlowBanner route="boundary" />
            {fresh.done ? (
              <p class="verdict-ok" role="status">
                已签名派发新的尝试。
              </p>
            ) : (
              <button
                type="button"
                class="btn btn-primary"
                disabled={!ready}
                onClick={() => {
                  void submit();
                }}
              >
                {busy ? '正在提交…' : '确认重试并签名'}
              </button>
            )}
          </>
        )}
      </section>
    </Screen>
  );
}
