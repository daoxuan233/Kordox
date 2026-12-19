/**
 * gates · 决策卡补充小节（'decision-card.section'）：该任务卡在服务端记录的验证轮次（验证失败决策）或收割发现项的
 * 处理状态（收割发现项决策）。只读：不参与决策卡的选项、前置安全规则与确认流程（逐项核对仍由决策详情负责）。
 *
 * 数据：card_verifications_list（按任务卡）；card_worktrees_list → 最近一次执行的卡级工作区 → harvest_findings_list。
 * 状态与分类一律映射为自然中文，未收录的取值显示为「其他状态」，不透出原始取值。
 */

import { useEffect, useState } from 'react';
import { ipc } from '../../ipc/client';
import type { CardVerificationView, HarvestFindingView } from '../../ipc/types';
import type { SlotExtensionProps } from '../../kernel/slotContexts';
import { CHECK_LABEL } from '../../components/chat/decisionPayload';

export const VERIFY_STATUS_LABEL: Readonly<Record<string, string>> = {
  running: '进行中',
  passed: '通过',
  failed: '未通过',
  timed_out: '超时',
  skipped: '已跳过',
  errored: '执行出错',
};

export const FINDING_CLASS_LABEL: Readonly<Record<string, string>> = {
  integrity: '完整性红线',
  risk: '风险项',
};

export const FINDING_RESOLUTION_LABEL: Readonly<Record<string, string>> = {
  open: '待核对',
  accepted: '已确认接受',
  auto_restored: '已自动还原',
  blocked: '已拦截',
};

const OTHER = '其他状态';

function label(table: Readonly<Record<string, string>>, value: string): string {
  return Object.hasOwn(table, value) ? table[value] : OTHER;
}

type Records =
  | { status: 'loading' }
  | { status: 'ready'; verifications: CardVerificationView[]; findings: HarvestFindingView[] }
  | { status: 'error' };

export default function DecisionRecords({ ctx }: SlotExtensionProps<'decision-card.section'>) {
  const { runId, taskCardId, decision } = ctx;
  const harvest = decision.kind === 'harvest_findings';
  const [records, setRecords] = useState<Records>({ status: 'loading' });

  useEffect(() => {
    if (taskCardId === null) return undefined;
    let alive = true;
    setRecords({ status: 'loading' });
    const load = async (): Promise<Omit<Extract<Records, { status: 'ready' }>, 'status'>> => {
      if (!harvest) {
        const verifications = await ipc.cardVerificationsList({ taskCardId, attempt: null, round: null });
        return { verifications: Array.isArray(verifications) ? verifications : [], findings: [] };
      }
      const trees = await ipc.cardWorktreesList({ runId, taskCardId });
      const latest = (Array.isArray(trees) ? [...trees] : []).sort((a, b) => b.attempt - a.attempt)[0];
      const findings = latest ? await ipc.harvestFindingsList({ cardWorktreeId: latest.id }) : [];
      return { verifications: [], findings: Array.isArray(findings) ? findings : [] };
    };
    Promise.resolve()
      .then(load)
      .then(
        (value) => {
          if (alive) setRecords({ status: 'ready', ...value });
        },
        () => {
          if (alive) setRecords({ status: 'error' });
        },
      );
    return () => {
      alive = false;
    };
  }, [runId, taskCardId, harvest, decision.rev]);

  const title = harvest ? '收割发现项处理记录' : '验证记录';
  return (
    <section className="gate-records" aria-label={title} data-testid="gate-records">
      <p className="remedy-note">
        <strong>{title}</strong>（服务端记录，只读）
      </p>
      {records.status === 'loading' && (
        <p className="remedy-note" role="status">
          正在读取服务端记录…
        </p>
      )}
      {records.status === 'error' && <p className="remedy-note">暂时无法读取服务端记录，不影响下方决策。</p>}
      {records.status === 'ready' && !harvest && (
        records.verifications.length === 0 ? (
          <p className="remedy-note">尚无验证记录。</p>
        ) : (
          <ol className="dd-list" aria-label="验证轮次">
            {[...records.verifications]
              .sort((a, b) => a.attempt - b.attempt || a.round - b.round || a.startedAt - b.startedAt)
              .map((item) => (
                <li key={item.id} data-verify-status={item.status}>
                  第 {item.attempt} 次执行 · 第 {item.round + 1} 轮验证 · <code>{item.checkId}</code> ·{' '}
                  {label(VERIFY_STATUS_LABEL, item.status)}
                  {item.exitCode !== null ? ` · 退出码 ${item.exitCode}` : ''}
                </li>
              ))}
          </ol>
        )
      )}
      {records.status === 'ready' && harvest && (
        records.findings.length === 0 ? (
          <p className="remedy-note">尚无收割发现项记录。</p>
        ) : (
          <ul className="dd-list" aria-label="收割发现项">
            {records.findings.map((item) => (
              <li key={item.id} data-finding-resolution={item.resolution}>
                {CHECK_LABEL.get(item.checkId) ?? '其他检查'} · {label(FINDING_CLASS_LABEL, item.class)} ·{' '}
                {item.path ? <code>{item.path}</code> : '未提供路径'}
                {item.line !== null ? `（第 ${item.line} 行）` : ''} · {label(FINDING_RESOLUTION_LABEL, item.resolution)}
              </li>
            ))}
          </ul>
        )
      )}
    </section>
  );
}
