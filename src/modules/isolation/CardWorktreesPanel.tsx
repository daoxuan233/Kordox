/**
 * isolation · 合入审阅补充面板（'merge-review.panel'）：该任务卡各次执行的卡级隔离工作区与收割引用（只读）。
 *
 * 数据：card_worktrees_list({ runId, taskCardId })。状态映射为自然中文，未收录的取值显示「其他状态」；提交摘要只显示
 * 短格式（悬停可见完整值）。不参与合入预览、确认与提交。
 */

import { useEffect, useState } from 'react';
import { ipc } from '../../ipc/client';
import type { CardWorktreeView } from '../../ipc/types';
import type { SlotExtensionProps } from '../../kernel/slotContexts';

export const WORKTREE_STATE_LABEL: Readonly<Record<string, string>> = {
  provisioning: '准备中',
  ready: '已就绪',
  executing: '执行中',
  harvesting: '收割中',
  harvested: '已收割',
  merged_to_run: '已并入本次运行',
  discarded: '已丢弃',
  failed: '失败',
};

function stateLabel(state: string): string {
  return Object.hasOwn(WORKTREE_STATE_LABEL, state) ? WORKTREE_STATE_LABEL[state] : '其他状态';
}

function shortSha(sha: string): string {
  return sha.length > 12 ? sha.slice(0, 12) : sha;
}

type Trees = { status: 'loading' } | { status: 'ready'; trees: CardWorktreeView[] } | { status: 'error' };

export default function CardWorktreesPanel({ ctx }: SlotExtensionProps<'merge-review.panel'>) {
  const { runId, taskCardId, cardKey } = ctx;
  const [state, setState] = useState<Trees>({ status: 'loading' });

  useEffect(() => {
    let alive = true;
    setState({ status: 'loading' });
    Promise.resolve()
      .then(() => ipc.cardWorktreesList({ runId, taskCardId }))
      .then(
        (trees) => {
          if (alive) setState({ status: 'ready', trees: Array.isArray(trees) ? trees : [] });
        },
        () => {
          if (alive) setState({ status: 'error' });
        },
      );
    return () => {
      alive = false;
    };
  }, [runId, taskCardId]);

  return (
    <section className="smr-worktrees" aria-label="卡级隔离工作区" data-testid="card-worktrees">
      <p className="remedy-note">
        <strong>卡级隔离工作区</strong>（任务卡 <code>{cardKey}</code> 各次执行的隔离副本与收割记录）
      </p>
      {state.status === 'loading' && (
        <p className="remedy-note" role="status">
          正在读取隔离工作区…
        </p>
      )}
      {state.status === 'error' && <p className="remedy-note">暂时无法读取隔离工作区记录，不影响本次合入审阅。</p>}
      {state.status === 'ready' &&
        (state.trees.length === 0 ? (
          <p className="remedy-note">该任务卡没有卡级隔离工作区记录。</p>
        ) : (
          <ul className="m4-change-list" aria-label="隔离工作区记录">
            {[...state.trees]
              .sort((a, b) => b.attempt - a.attempt)
              .map((tree) => (
                <li key={tree.id} data-worktree-state={tree.state}>
                  第 {tree.attempt} 次执行 · {stateLabel(tree.state)} · 工作区{' '}
                  {tree.relativePath ? <code>{tree.relativePath}</code> : '未记录'} · 基线{' '}
                  <code title={tree.baseSha}>{shortSha(tree.baseSha)}</code> · 收割{' '}
                  {tree.harvestSha ? <code title={tree.harvestSha}>{shortSha(tree.harvestSha)}</code> : '尚未收割'}
                </li>
              ))}
          </ul>
        ))}
    </section>
  );
}
