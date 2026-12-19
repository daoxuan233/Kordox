/**
 * 合入回执（TaskFlowCard 的冷分支，AD-20）：只在「审阅并合入到项目」成功后由 TaskFlowCard 经 React.lazy 按需加载，
 * 不进入口 JS（此前内联在 TaskFlowCard 中）。文案常量 MERGE_RECEIPT_TEXT 仍由 TaskFlowCard 导出（单测与截图核对以此为准）。
 *
 * - 幂等重放（`replayed`）同样按成功呈现并加徽标；
 * - 强制越界合入的路径在总览与文件列表中逐项标注；
 * - 合入编号以短格式展示，完整值放在只读输入框中便于选中复制。
 */

import { ShieldAlert } from 'lucide-react';
import { Icon } from '../Icon';
import type { SandboxMergeRes } from '../../ipc/types';
import { MERGE_RECEIPT_TEXT, shortSha } from './TaskFlowCard';

export default function MergeReceipt({ receipt }: { receipt: SandboxMergeRes }) {
  const forced = new Set(receipt.forcedOutOfScope);
  const files = [...receipt.mergedFiles, ...receipt.forcedOutOfScope.filter((path) => !receipt.mergedFiles.includes(path))];
  return (
    <div
      className={`replay-receipt${receipt.replayed ? ' is-replayed' : ''}${forced.size > 0 ? ' has-forced' : ''}`}
      role="status"
      data-testid="merge-receipt"
      data-replayed={receipt.replayed ? 'true' : 'false'}
    >
      <strong>已合入 {receipt.mergedFiles.length} 个文件</strong>
      {receipt.replayed && (
        <span className="pill-badge ok" data-testid="merge-receipt-replayed">
          {MERGE_RECEIPT_TEXT.replayed}
        </span>
      )}
      {forced.size > 0 && (
        <span className="pill-badge warn" data-testid="merge-receipt-forced" title={receipt.forcedOutOfScope.join('\n')}>
          <Icon icon={ShieldAlert} size="xs" />
          {MERGE_RECEIPT_TEXT.forced} {forced.size}
        </span>
      )}
      <code>{receipt.targetPath}</code>
      <span className="tf-out-meta" data-testid="merge-receipt-id">
        合入编号 <code title={receipt.mergeId}>{shortSha(receipt.mergeId)}</code>
        {receipt.commitSha && (
          <>
            {' '}
            · 提交 <code title={receipt.commitSha}>{shortSha(receipt.commitSha)}</code>
          </>
        )}
      </span>
      <input
        className="remedy-input"
        readOnly
        value={receipt.mergeId}
        spellCheck={false}
        aria-label="完整合入编号（只读，可复制）"
        onFocus={(event) => event.currentTarget.select()}
      />
      <ul aria-label="已合入文件">
        {files.map((path) => (
          <li key={path} data-forced={forced.has(path) ? 'true' : undefined}>
            <code>{path}</code>
            {forced.has(path) && <span className="tf-out-flag">{MERGE_RECEIPT_TEXT.forced}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
