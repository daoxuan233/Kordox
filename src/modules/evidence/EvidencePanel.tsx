/**
 * evidence · 合入审阅面板「证据报告」小节（'merge-review.panel'）。
 *
 * - 数据：先经 merge_queue_get 取当前合入目标的就绪批次（证据包在批次就绪时封存），再以 batchId 调用
 *   evidence_report_get。没有就绪批次 / 证据包尚未封存时只给出说明。
 * - 摘要（验证 / 对抗测试 / 审计记录 / 未关闭发现 / 契约变更 / 变异测试）在开关两种状态下都展示。
 * - 仅当 reportState === 'enabled'：展示技术报告正文与「复制 Markdown / 导出 .md」。
 * - 关闭态：只展示摘要；DOM 中没有复制 / 导出控件，也不挂任何右键菜单或快捷键处理（无旁路）。
 * - 不展示任何品牌徽标或推广文案。
 */

import './evidence.css';
import { useId, useLayoutEffect, useState } from 'react';
import { ipc } from '../../ipc/client';
import { toAppError } from '../../ipc/errors';
import type { EvidenceReportView } from '../../ipc/types';
import type { SlotExtensionProps } from '../../kernel/slotContexts';
import { digestPreview } from '../../components/common/confirmationCopy';
import { describeError } from '../../components/common/errorCatalog';
import { subscribeReportSetting } from './reportSetting';

type Summary = EvidenceReportView['summary'];

type PanelState =
  | { status: 'loading' }
  | { status: 'no-batch' }
  | { status: 'unsealed'; batchId: string }
  | { status: 'ready'; batchId: string; view: EvidenceReportView }
  | { status: 'error'; message: string };

function errorText(error: unknown): string {
  const { title, body } = describeError(toAppError(error));
  return body ? `${title}：${body}` : title;
}

function fileStem(batchId: string): string {
  return batchId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'batch';
}

export default function EvidencePanel({ ctx }: SlotExtensionProps<'merge-review.panel'>) {
  const { projectId, worktreeRef } = ctx;
  const titleId = useId();
  const [state, setState] = useState<PanelState>({ status: 'loading' });

  useLayoutEffect(() => {
    let generation = 0;
    let loading = false;
    const read = async (enabled = true): Promise<void> => {
      const mine = ++generation;
      if (!projectId) return setState({ status: 'no-batch' });
      loading = true;
      setState({ status: 'loading' });
      try {
        const queue = await ipc.mergeQueueGet({ projectId, ...(worktreeRef ? { targetWorktreeId: worktreeRef } : {}) });
        if (mine !== generation) return;
        const batchId = queue.readyBatch?.batchId;
        if (!batchId) return setState({ status: 'no-batch' });
        const { view } = await ipc.evidenceReportGet({ batchId });
        if (mine !== generation) return;
        if (!view) return setState({ status: 'unsealed', batchId });
        setState({ status: 'ready', batchId, view: enabled && view.reportState === 'enabled' ? view : summaryOnly(view) });
      } catch (error) {
        if (mine === generation) setState({ status: 'error', message: errorText(error) });
      } finally {
        if (mine === generation) loading = false;
      }
    };
    const unsubscribe = subscribeReportSetting((enabled) => {
      if (enabled || loading) return void read(enabled);
      ++generation;
      setState((current) => current.status === 'ready' ? { ...current, view: summaryOnly(current.view) } : current);
    });
    void read();
    return () => {
      ++generation;
      unsubscribe();
    };
  }, [projectId, worktreeRef]);

  const reportState = state.status === 'ready' ? state.view.reportState : undefined;

  return (
    <section className="np-section ev-panel" aria-labelledby={titleId} data-testid="evidence-panel" data-report-state={reportState}>
      <div className="np-section-head">
        <h3 id={titleId}>证据报告</h3>
      </div>
      {state.status === 'loading' && (
        <p className="np-status" role="status">
          正在读取证据报告…
        </p>
      )}
      {state.status === 'error' && (
        <p className="remedy-note tone-warn" role="alert">
          暂时无法读取证据报告：{state.message}
        </p>
      )}
      {state.status === 'no-batch' && <p className="np-empty">当前没有待应用的批次，证据报告会在批次就绪后生成。</p>}
      {state.status === 'unsealed' && <p className="np-empty">证据包尚未封存，请稍后再查看。</p>}
      {state.status === 'ready' && (
        <>
          <SummaryFacts summary={state.view.summary} />
          {state.view.reportState === 'enabled' ? (
            <TechnicalReport batchId={state.batchId} view={state.view} />
          ) : (
            <p className="np-hint" data-testid="evidence-report-off">
              技术报告未开启，这里只展示摘要；可在设置中开启「证据技术报告」。
            </p>
          )}
        </>
      )}
    </section>
  );
}

function summaryOnly(view: EvidenceReportView): EvidenceReportView {
  return { ...view, reportState: 'disabled', markdown: null, markdownTruncated: false };
}

function SummaryFacts({ summary }: { summary: Summary }) {
  return (
    <dl className="dd-facts ev-summary" data-testid="evidence-summary">
      <div>
        <dt>验证</dt>
        <dd>
          {summary.verifier.passed} / {summary.verifier.total} 项通过
        </dd>
      </div>
      <div>
        <dt>对抗测试</dt>
        <dd>{summary.adversarial ? `有效 ${summary.adversarial.valid} 项，通过 ${summary.adversarial.passed} 项` : '未启用'}</dd>
      </div>
      <div>
        <dt>审计记录</dt>
        <dd>{summary.ledger} 条</dd>
      </div>
      <div>
        <dt>未关闭发现</dt>
        <dd>{summary.openFindings} 项</dd>
      </div>
      <div>
        <dt>契约变更</dt>
        <dd>{summary.contractChanges === null ? '未统计' : `${summary.contractChanges} 处`}</dd>
      </div>
      <div>
        <dt>变异测试</dt>
        <dd>未启用</dd>
      </div>
    </dl>
  );
}

/** 技术报告（仅在 reportState === 'enabled' 时挂载；复制 / 导出入口只存在于此组件内）。 */
function TechnicalReport({ batchId, view }: { batchId: string; view: EvidenceReportView }) {
  const [note, setNote] = useState<string | null>(null);
  const markdown = view.markdown;

  const copy = async (): Promise<void> => {
    if (!markdown) return;
    try {
      if (typeof navigator.clipboard?.writeText !== 'function') throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(markdown);
      setNote('已复制 Markdown。');
    } catch {
      setNote('复制失败，请手动选择报告文本复制。');
    }
  };

  const exportFile = (): void => {
    if (!markdown) return;
    if (typeof URL.createObjectURL !== 'function') {
      setNote('当前环境不支持导出文件。');
      return;
    }
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `evidence-${fileStem(batchId)}.md`;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
    setNote('已导出 .md 文件。');
  };

  return (
    <div className="ev-report" data-testid="evidence-technical-report">
      <dl className="dd-facts">
        <div>
          <dt>证据包摘要</dt>
          <dd>
            <code title={view.bundleSha256}>{digestPreview(view.bundleSha256)}</code>
          </dd>
        </div>
        <div>
          <dt>集成提交</dt>
          <dd>
            <code title={view.integrationCommit}>{view.integrationCommit.slice(0, 12)}</code>
          </dd>
        </div>
      </dl>
      {markdown ? (
        <>
          <pre className="ev-markdown" aria-label="技术报告正文">
            {markdown}
          </pre>
          {view.markdownTruncated && <p className="np-hint">报告较长，这里只展示前一部分；导出的文件与此处内容一致。</p>}
          <div className="ev-actions">
            <button type="button" className="btn-subtle btn-sm" onClick={() => void copy()}>
              复制 Markdown
            </button>
            <button type="button" className="btn-subtle btn-sm" onClick={exportFile}>
              导出 .md
            </button>
          </div>
          {note && (
            <p className="np-status" role="status">
              {note}
            </p>
          )}
        </>
      ) : (
        <p className="np-empty">技术报告正文暂未生成。</p>
      )}
    </div>
  );
}
