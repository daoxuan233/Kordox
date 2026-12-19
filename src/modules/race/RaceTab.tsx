/**
 * race · 节点与模型对话框「竞速」页签（'nodes-modal.tab'）。
 *
 * - part = 'label'：页签标题；part = 'panel'：竞速面板。
 * - 手动发起：填写任务描述、2–4 个席位模型与预算后调用 race_start，展示各席位的隔离工作区。
 * - 定时竞速：见 RaceSchedules（编辑 / 复述摘要后同意 / 暂停恢复停用 / 触发记录 / 防休眠不可用警告）。
 * - 战绩与周汇总：见 RaceReports（技术报告关闭时没有任何复制 / 导出入口，不展示推广或品牌标识）。
 */

import './race.css';
import { useId, useState, type FormEvent } from 'react';
import { ipc } from '../../ipc/client';
import type { RaceStarted } from '../../ipc/types';
import type { SlotExtensionProps } from '../../kernel/slotContexts';
import { RaceReports } from './RaceReports';
import { RaceSchedules } from './RaceSchedules';
import { RaceSpecFields } from './RaceSpecFields';
import { buildSpec, emptySpecDraft, errorText, type SpecDraft } from './raceShared';

export const RACE_TAB_LABEL = '竞速';

export default function RaceTab({ ctx }: SlotExtensionProps<'nodes-modal.tab'>) {
  if (ctx.part === 'label') return <>{RACE_TAB_LABEL}</>;
  return <RacePanel projectId={ctx.projectId} />;
}

function RacePanel({ projectId }: { projectId: string }) {
  const [reportRunId, setReportRunId] = useState<string | null>(null);
  if (!projectId) {
    return (
      <div className="rc-tab" data-testid="race-tab">
        <p className="np-empty">请先选择项目，再发起或安排竞速。</p>
      </div>
    );
  }
  return (
    <div className="rc-tab" data-testid="race-tab">
      <RaceStartForm projectId={projectId} onStarted={(started) => setReportRunId(started.runId)} />
      <RaceSchedules projectId={projectId} onViewReport={setReportRunId} />
      <RaceReports projectId={projectId} requestedRunId={reportRunId} />
    </div>
  );
}

function RaceStartForm({ projectId, onStarted }: { projectId: string; onStarted: (started: RaceStarted) => void }) {
  const titleId = useId();
  const [draft, setDraft] = useState<SpecDraft>(emptySpecDraft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState<RaceStarted | null>(null);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const built = buildSpec(projectId, draft);
    if ('error' in built) {
      setError(built.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await ipc.raceStart({ spec: built.spec });
      setStarted(result);
      onStarted(result);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="np-section rc-start" aria-labelledby={titleId} data-testid="race-start">
      <div className="np-section-head">
        <h3 id={titleId}>手动发起竞速</h3>
      </div>
      <form onSubmit={(event) => void submit(event)} aria-label="手动发起竞速">
        <RaceSpecFields value={draft} disabled={busy} onChange={setDraft} />
        <div className="rc-actions">
          <button type="submit" className="btn-solid btn-sm" disabled={busy}>
            {busy ? '正在发起…' : '立即发起'}
          </button>
        </div>
      </form>
      {error && (
        <p className="remedy-note tone-warn" role="alert">
          {error}
        </p>
      )}
      {started && (
        <div className="rc-started" role="status" data-testid="race-started">
          <p>
            已发起竞速 <code>{started.runId}</code>，各席位在独立工作区中运行：
          </p>
          <ul className="m4-change-list">
            {started.seats.map((seat) => (
              <li key={seat.seatId}>
                {seat.seatId} · 工作区 <code>{seat.worktreeId}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
