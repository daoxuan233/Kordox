/**
 * 运行洞察侧栏（抽屉面板 · 独立懒块；模块加载时 registerDrawerPanel 注册，不新建路由）。
 *
 * 自上而下：等待并续跑（停泊时；结果返回后保留显示直到用户关闭）→ 预算 v2 仪表 → run_events 时间线（顶部切流
 * 提示条）→ trace 开关与检查 → 本地 Eval 报告。trace 检查面板与 Eval 报告视图再各自以 React.lazy 拆成独立懒块，
 * 只在用户展开时加载。
 *
 * span 来源：运行属于聊天区当前会话时用聊天区的 latestSpans；否则（看板 / 历史打开）经 `session_detail` 按需读取该
 * 会话的 span 并缓存在运行洞察 store（不触碰聊天区 store），使隔离等级与节点来源标签如实显示。
 */

import { lazy, Suspense, useEffect, useId, useState, type ReactNode } from 'react';
import type { OrchestrationRunView, SpanView } from '../../ipc/types';
import { formatTurnTime } from '../chat/spanMeta';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { useChatStore } from '../../state/chat';
import { useCliStatusStore } from '../../state/cliStatus';
import { registerDrawerPanel, type DrawerPanelProps } from '../../state/drawerRegistry';
import { useOrchestrationStore } from '../../state/orchestration';
import { RUN_INSIGHTS_PANEL, ensureRunSpans, loadRunEvents, useRunInsightsStore } from '../../state/runInsights';
import { waitResumeDecision } from '../../state/runInsightsModel';
import { BudgetMeter } from './BudgetMeter';
import { RunTimeline } from './RunTimeline';
import { ORCH_STATE_LABEL } from './timelineFormat';
import { TraceToggle } from './TraceToggle';
import { WaitAndResume } from './WaitAndResume';
import './runInsights.css';

const TraceInspectPanel = lazy(() => import('./TraceInspectPanel'));
const EvalReportView = lazy(() => import('./EvalReportView'));

const NO_DECISIONS: OrchestrationRunView['decisions'] = [];
const NO_SPANS: Readonly<Record<string, SpanView>> = {};

const STATE_TONE: Readonly<Record<OrchestrationRunView['state'], string>> = {
  planning: 'run',
  assign_tasks: 'run',
  execution: 'run',
  awaiting_decision: 'warn',
  reporting: 'run',
  completed: 'ok',
  failed: 'err',
  cancelled: '',
};

function Section({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) {
  const headingId = useId();
  return (
    <section className="ri-section" aria-labelledby={headingId} data-testid={testId}>
      <div className="ri-section-head">
        <h4 id={headingId}>{title}</h4>
      </div>
      {children}
    </section>
  );
}

export function RunInsightsDrawer(_props: DrawerPanelProps) {
  const runId = useRunInsightsStore((state) => state.focusRunId);
  const feed = useRunInsightsStore((state) => (runId === null ? undefined : state.feeds[runId]));
  const run = useOrchestrationStore((state) => (runId === null ? undefined : state.runs[runId]));
  const chatSessionId = useChatStore((state) => state.sessionId);
  const latestSpans = useChatStore((state) => state.latestSpans);
  // 运行不属于聊天区当前会话（看板 / 历史打开）：改用按需读取并缓存的该会话 span，不触碰聊天区 store
  const foreignSession = run && run.sessionId !== chatSessionId ? run.sessionId : null;
  const foreignSpans = useRunInsightsStore((state) => (foreignSession === null ? undefined : state.sessionSpans[foreignSession]?.spans));
  const spans = foreignSession === null ? latestSpans : (foreignSpans ?? NO_SPANS);
  const nodes = useCliStatusStore((state) => state.nodes);
  const held = useRunInsightsStore((state) => (runId === null ? undefined : state.resumes[runId]));
  const [traceRun, setTraceRun] = useState<string | null>(null);
  const [showEval, setShowEval] = useState(false);

  useEffect(() => {
    if (runId === null) return;
    const orchestration = useOrchestrationStore.getState();
    if (!orchestration.runs[runId]) void orchestration.loadRun(runId).catch(() => undefined);
    if (!useRunInsightsStore.getState().feeds[runId]?.loaded) void loadRunEvents(runId);
  }, [runId]);

  useEffect(() => {
    if (run && foreignSession !== null) ensureRunSpans(run);
  }, [run, foreignSession]);

  if (runId === null) {
    return (
      <div className="ri-panel" data-testid="ri-panel">
        <p className="ri-muted">尚未选择运行：从决策卡或看板组卡打开运行洞察。</p>
      </div>
    );
  }

  const resumeTarget = run ? waitResumeDecision(run) : null;
  // 续跑结果保留：目标随返回快照不再停泊（已续跑 / 重开待决卡）时仍挂载以显示结果，直到用户关闭或出现新的停泊目标
  const heldDecision = !resumeTarget && held && run ? run.decisions.find((decision) => decision.id === held.decisionId) : undefined;
  const resumeDecision = resumeTarget ?? heldDecision ?? null;
  const showTrace = traceRun === runId;
  return (
    <div className="ri-panel" data-testid="ri-panel" data-run={runId}>
      <header className="ri-head">
        <h3>运行洞察</h3>
        <div className="ri-head-meta">
          {run ? (
            <>
              <span className={`pill-badge ${STATE_TONE[run.state]}`.trim()}>{ORCH_STATE_LABEL[run.state]}</span>
              <span>创建于 {formatTurnTime(run.createdAt)}</span>
            </>
          ) : (
            <span className="ri-muted">正在读取运行快照…</span>
          )}
        </div>
      </header>

      {run && resumeDecision && (
        <WaitAndResume key={resumeDecision.id} run={run} decision={resumeDecision} eligible={resumeTarget !== null} />
      )}

      <Section title="预算" testId="ri-section-budget">
        <BudgetMeter summary={run?.budgetV2} decisions={run?.decisions ?? NO_DECISIONS} />
      </Section>

      <Section title="事件时间线" testId="ri-section-timeline">
        <RunTimeline runId={runId} run={run} feed={feed} spans={spans} nodes={nodes} />
      </Section>

      <Section title="运行轨迹（trace）" testId="ri-section-trace">
        {run ? <TraceToggle projectId={run.projectId} /> : <p className="ri-muted">运行快照就绪后可设置本项目的录制开关。</p>}
        <div className="ri-actions">
          <button
            type="button"
            className="btn-subtle btn-sm"
            disabled={!run}
            aria-expanded={showTrace}
            data-testid="ri-trace-inspect"
            onClick={() => setTraceRun(showTrace ? null : runId)}
          >
            {showTrace ? '收起 trace 检查' : '检查本次运行的 trace'}
          </button>
        </div>
        {showTrace && run && (
          <ErrorBoundary name="trace 检查">
            <Suspense fallback={<p className="ri-muted">正在加载 trace 检查…</p>}>
              <TraceInspectPanel projectId={run.projectId} runId={runId} />
            </Suspense>
          </ErrorBoundary>
        )}
      </Section>

      <Section title="本地 Eval 报告" testId="ri-section-eval">
        <div className="ri-actions">
          <button
            type="button"
            className="btn-subtle btn-sm"
            aria-expanded={showEval}
            data-testid="ri-eval-open"
            onClick={() => setShowEval((value) => !value)}
          >
            {showEval ? '收起报告' : '查看 A / B 对照'}
          </button>
        </div>
        {showEval && (
          <ErrorBoundary name="Eval 报告">
            <Suspense fallback={<p className="ri-muted">正在加载 Eval 报告…</p>}>
              <EvalReportView />
            </Suspense>
          </ErrorBoundary>
        )}
      </Section>
    </div>
  );
}

registerDrawerPanel(RUN_INSIGHTS_PANEL, RunInsightsDrawer);

export default RunInsightsDrawer;
