/**
 * 远端 span 状态条（FE-04 · 定稿 §9.3）：阶段文案 + remoteJobId（一键复制）+ 远端原始状态。
 *
 *   queued                       →「排队」
 *   running 且 remoteJobId 为空 →「提交到 <节点>…」
 *   running 且已拿到 remoteJobId →「远端执行中 · <节点>」
 *   终态                         → 对应终态标签（已完成 / 失败 / 已中断），remoteState 原样显示（不做枚举约束）
 */

import { memo } from 'react';
import { Check, Copy, RadioTower } from 'lucide-react';
import { Icon } from '../Icon';
import { isActiveSpanState, type SpanView } from '../../ipc/types';
import { remotePhaseText, stateTone } from './spanMeta';
import { useCopyFeedback } from './useCopyFeedback';
import { RemoteJobPanel } from './RemoteJobPanel';

export const RemoteStatusBar = memo(function RemoteStatusBar({ span }: { span: SpanView }) {
  const phase = remotePhaseText(span);
  const active = isActiveSpanState(span.state);
  const [copyState, copy] = useCopyFeedback();
  const taskId = span.remoteJobId;

  return (
    <>
      <div className={`remote-bar tone-${stateTone(span.state)}`} data-remote-phase={phase}>
        <span className="rb-phase" role="status" aria-live="polite">
          <span className={`rb-dot${active ? ' is-live' : ''}`} aria-hidden="true" />
          <Icon icon={RadioTower} size="xs" />
          <span className="rb-phase-text">{phase}</span>
        </span>
        <span className="rb-field">
          <span className="rb-label">taskId</span>
          {taskId ? (
            <>
              <code className="rb-task" title={taskId}>
                {taskId}
              </code>
              <button
                type="button"
                className="mini-btn"
                onClick={() => void copy(taskId)}
                aria-label={copyState === 'done' ? 'taskId 已复制' : `复制 taskId ${taskId}`}
              >
                <Icon icon={copyState === 'done' ? Check : Copy} size="xs" />
                {copyState === 'done' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}
              </button>
            </>
          ) : (
            <span className="unrecorded">{active ? '等待远端返回' : '未记录'}</span>
          )}
        </span>
        <span className="rb-field">
          <span className="rb-label">remoteState</span>
          {span.remoteState ? (
            <code className={`rb-state${span.remoteState === 'unknown' ? ' is-unknown' : ''}`}>
              {span.remoteState}
            </code>
          ) : (
            <span className="unrecorded">未记录</span>
          )}
        </span>
      </div>
      {taskId && span.runner !== 'local' && <RemoteJobPanel key={taskId} taskId={taskId} transportId={span.runner} />}
    </>
  );
});
