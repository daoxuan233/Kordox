/**
 * `rollout-trace` 按项目录制开关（缺省关闭、按项目、仅本地）。
 *
 * - 读写只经一对原始参数命令：`trace_record_enabled_get(projectId)`（只读）与 `trace_record_enabled_set(projectId, enabled)`；
 * - 读取完成前与读取失败时按「关闭」显示；写入失败回滚开关状态并 Toast 提示；
 * - 项目作用域：每次写入都带上发起时的 projectId 与请求序号。切换项目在**渲染期同步**推进作用域（B 一渲染，A 的在途
 *   读写即作废，不等被动 effect 清理——提交与被动 effect 之间到达的 A 结果同样被丢弃），卸载由布局 effect 清理在提交阶段同步作废（早于被动 effect）；旧项目的
 *   成功、失败回滚、「保存中」复位与失败 Toast 都不会落到新项目上（作废的写入静默结束）；
 * - 挂在运行洞察侧栏（无独立项目设置页，不新建路由）。
 */

import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ipc } from '../../ipc/client';
import { toAppError } from '../../ipc/errors';
import { toast } from '../../state/toast';
import './runInsights.css';

export const TRACE_TOGGLE_LABEL = '录制本项目的运行轨迹（rollout trace）';
export const TRACE_TOGGLE_NOTE = '仅本地保存、永不上传；关闭后不再写盘。默认关闭。';
export const TRACE_TOGGLE_ERROR_TITLE = '运行轨迹录制开关未能保存';

type ReadStatus = 'loading' | 'ready' | 'error';

/** 当前作用域（同一可变对象）：项目、请求序号、是否仍挂载，以及在途写入的序号。 */
interface TraceScope {
  projectId: string;
  seq: number;
  mounted: boolean;
  savingSeq: number | null;
}

export function TraceToggle({ projectId }: { projectId: string }) {
  const noteId = useId();
  const [enabled, setEnabled] = useState(false);
  const [status, setStatus] = useState<ReadStatus>('loading');
  /** 在途写入的请求序号：只在它仍是作用域当前序号时算「保存中」（切换项目 / 卸载推进序号后自然失效，不会卡住）。 */
  const [savingSeq, setSavingSeq] = useState<number | null>(null);
  /** 已按其复位显示状态的项目：渲染期比较，切换项目时立即复位为「读取中、关闭」，不沿用上一个项目的开关值。 */
  const [shownProjectId, setShownProjectId] = useState(projectId);
  const scope = useRef<TraceScope>({ projectId, seq: 0, mounted: false, savingSeq: null });

  // 渲染期同步切换作用域（幂等：StrictMode 双渲染只推进一次）。旧项目的在途读写从这一刻起一律作废。
  const active = scope.current;
  if (active.projectId !== projectId) {
    active.projectId = projectId;
    active.seq += 1;
    active.savingSeq = null;
  }
  if (shownProjectId !== projectId) {
    setShownProjectId(projectId);
    setEnabled(false);
    setStatus('loading');
    setSavingSeq(null);
  }
  const saving = savingSeq !== null && savingSeq === active.seq;

  // 挂载 / 卸载用布局 effect：卸载清理在提交阶段同步执行（早于被动 effect 与其后的微任务），
  // 实例被替换 / 卸载后立即到达的旧写入结果也已作废，不会在「提交 → 被动清理」窗口里漏发全局 Toast。
  useLayoutEffect(() => {
    const current = scope.current;
    current.mounted = true;
    return () => {
      // 卸载：作废在途写入（成功、回滚、复位与 Toast 都静默丢弃）
      current.mounted = false;
      current.seq += 1;
      current.savingSeq = null;
    };
  }, []);

  useEffect(() => {
    let live = true;
    const current = scope.current;
    const isCurrentRead = () => live && current.mounted && current.projectId === projectId;
    Promise.resolve()
      .then(() => ipc.traceRecordEnabledGet(projectId))
      .then(
        (value) => {
          if (!isCurrentRead()) return;
          setEnabled(value === true);
          setStatus('ready');
        },
        () => {
          if (isCurrentRead()) setStatus('error');
        },
      );
    return () => {
      live = false;
    };
  }, [projectId]);

  const change = async (next: boolean): Promise<void> => {
    const current = scope.current;
    const owner = projectId;
    // 只受理当前作用域（仍挂载、项目未切换）且没有在途写入时的操作
    if (!current.mounted || current.projectId !== owner || current.savingSeq === current.seq) return;
    const previous = enabled;
    current.seq += 1;
    const seq = current.seq;
    current.savingSeq = seq;
    /** 发起时的作用域仍有效：仍挂载、项目未切换（渲染期同步更新）、且没有更新的写入或卸载推进序号。 */
    const isCurrentScope = () => current.mounted && current.projectId === owner && current.seq === seq;
    setSavingSeq(seq);
    setEnabled(next);
    try {
      const saved = await ipc.traceRecordEnabledSet(owner, next);
      if (isCurrentScope()) setEnabled(typeof saved === 'boolean' ? saved : next);
    } catch (error) {
      // 已切换项目或已卸载：旧作用域的失败既不回滚、也不发全局 Toast（不打扰当前项目；回到该项目会重新读取实际状态）
      if (isCurrentScope()) {
        const appError = toAppError(error);
        setEnabled(previous);
        toast.error(TRACE_TOGGLE_ERROR_TITLE, { code: appError.code, message: '已恢复为之前的状态，请稍后重试。' });
      }
    } finally {
      if (isCurrentScope()) {
        current.savingSeq = null;
        setSavingSeq(null);
      }
    }
  };

  return (
    <div className="ri-toggle-wrap" data-testid="ri-trace-toggle" data-state={enabled ? 'on' : 'off'}>
      <label className="ri-toggle">
        <input
          type="checkbox"
          role="switch"
          checked={enabled}
          aria-checked={enabled}
          aria-describedby={noteId}
          disabled={status === 'loading' || saving}
          onChange={(event) => void change(event.target.checked)}
        />
        {TRACE_TOGGLE_LABEL}
        <span className={`pill-badge ${enabled ? 'ok' : ''}`.trim()}>{enabled ? '开启' : '关闭'}</span>
      </label>
      <p className="ri-muted" id={noteId}>
        {TRACE_TOGGLE_NOTE}
        {status === 'loading' && ' 正在读取当前状态…'}
        {status === 'error' && ' 未能读取当前状态，按关闭显示。'}
      </p>
    </div>
  );
}
