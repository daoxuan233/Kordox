/**
 * Agent 轮的错误卡与处置入口（FE-04 · 定稿 §9.3 / C-14）。
 *
 * - 错误展示统一复用 common/ErrorCard（错误码 + 文案 + 原文 + 复制诊断）；对话内**不提供重新运行**
 *   （重新发送属于 FE-05 Composer），BRIDGE_RESULT_UNKNOWN / BRIDGE_CONFIRM_REQUIRED 更不会出现任何重试入口。
 * - 处置入口：
 *   · BRIDGE_UNAVAILABLE      →「一键复检」= cli_probe({ live: false, executables: ['mac-bridge'] })（被动探针，不消耗额度）
 *   · BRIDGE_PROJECT_UNMAPPED →「关联 sync-console 项目 ID」内联表单（project_update.bridgeProjectId）
 *   · BRIDGE_RESULT_UNKNOWN   → 回读结果 +「到 sync-console 核对」（复制核对信息）；**不提供重试 create**
 *   · BRIDGE_CONFIRM_REQUIRED → 只显示说明；**绝不提供补传 --confirm 的按钮**
 *   · LOCAL_ANTHROPIC_FORBIDDEN → U-01 锁定说明，指向 Claude@mac-1
 *   · remoteState = unknown（超时 / 重启后）→「取消远端任务」，二次确认后调用中立命令 remote_task_cancel
 *     （transportId = span.runner；V1.2 起不再直接调用 bridge_task_cancel 迁移命令）
 */

import { useId, useState, type FormEvent } from 'react';
import { Ban, ClipboardCheck, Link2, Lock, RefreshCw, Server, ShieldAlert } from 'lucide-react';
import { Icon } from '../Icon';
import { ipc } from '../../ipc/client';
import { BRIDGE_AUTH_RECOVERY, toAppError } from '../../ipc/errors';
import { BRIDGE_PROJECT_ID_RE, type Project, type SpanView } from '../../ipc/types';
import { useWorkspaceStore } from '../../state/projects';
import { transportOf } from '../../state/remoteTransport';
import { toast } from '../../state/toast';
import { useUiStore } from '../../state/ui';
import { ErrorCard } from '../common/ErrorCard';
import { canCancelRemote, formatTurnTime, roleLabel } from './spanMeta';
import { useCopyFeedback } from './useCopyFeedback';

/** 失败发生后多久之内的错误卡以 role="alert" 播报（历史错误静态展示，避免加载会话时连续播报）。 */
const RECENT_FAILURE_MS = 15_000;

function spanError(span: SpanView) {
  return toAppError({
    code: span.errorCode,
    message: span.errorMessage ?? '',
    retryable: false,
    detail: {
      spanId: span.id,
      role: span.role,
      alias: span.modelAlias,
      node: span.execNode,
      runner: span.runner,
      exitCode: span.exitCode,
      remoteTaskId: span.remoteTaskId,
      remoteState: span.remoteState,
    },
  });
}

/* ── BRIDGE_UNAVAILABLE：一键复检 ── */

export function BridgeRecheck() {
  const [state, setState] = useState<'idle' | 'busy' | 'ok' | 'fail'>('idle');
  const [detail, setDetail] = useState<string | null>(null);
  const run = async (): Promise<void> => {
    setState('busy');
    setDetail(null);
    try {
      const results = await ipc.cliProbe({ live: false, executables: ['mac-bridge'] });
      const bridge = results.find((r) => r.executable === 'mac-bridge');
      if (bridge?.ok) {
        setState('ok');
        setDetail(bridge.detail ?? bridge.version ?? null);
        toast.success('mac-bridge 复检通过', { message: bridge.detail ?? '传输层可用，可重新发送。' });
      } else {
        setState('fail');
        setDetail(bridge?.errorCode === 'BRIDGE_AUTH_FAILED' ? BRIDGE_AUTH_RECOVERY
          : bridge?.detail ?? bridge?.errorCode ?? '未返回 mac-bridge 的探针结果');
        toast.warn('mac-bridge 仍不可用', { message: bridge?.detail ?? undefined, code: bridge?.errorCode ?? undefined });
      }
    } catch (error) {
      const appError = toAppError(error);
      setState('fail');
      setDetail(appError.is('BRIDGE_AUTH_FAILED') ? BRIDGE_AUTH_RECOVERY : `${appError.code} · ${appError.message}`);
    }
  };
  return (
    <div className="remedy">
      <button type="button" className="btn-solid btn-sm" disabled={state === 'busy'} onClick={() => void run()}>
        <Icon icon={RefreshCw} size="xs" />
        {state === 'busy' ? '复检中…' : '一键复检 mac-bridge'}
      </button>
      <span className="remedy-status" role="status" aria-live="polite">
        {state === 'ok' ? `复检通过${detail ? ` · ${detail}` : ''}` : state === 'fail' ? `复检未通过 · ${detail ?? ''}` : '被动探针（doctor），不创建远端任务、不消耗额度'}
      </span>
    </div>
  );
}

/* ── BRIDGE_PROJECT_UNMAPPED：关联 sync-console 项目 ID ── */

export function LinkBridgeProject({ project }: { project: Project | null }) {
  const inputId = useId();
  const [value, setValue] = useState(project?.bridgeProjectId ?? '');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  if (!project) {
    return <p className="remedy-note">会话所属项目不存在或已移除，无法关联 sync-console 项目。</p>;
  }
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const trimmed = value.trim();
    if (!BRIDGE_PROJECT_ID_RE.test(trimmed)) {
      setMessage('格式不正确：只允许字母、数字与 . _ : -，长度 1–128。');
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await useWorkspaceStore.getState().linkBridgeProject(project.id, trimmed);
      setMessage(`已关联 sync-console 项目「${trimmed}」，可重新发送。`);
      toast.success('已关联 sync-console 项目', { message: `${project.name} → ${trimmed}` });
    } catch (error) {
      const appError = toAppError(error);
      setMessage(`关联失败：${appError.code} · ${appError.message}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="remedy remedy-form" onSubmit={(event) => void submit(event)}>
      <label htmlFor={inputId} className="remedy-label">
        <Icon icon={Link2} size="xs" />
        关联 sync-console 项目 ID
      </label>
      <input
        id={inputId}
        className="remedy-input"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        placeholder="例如 arr-m1"
        spellCheck={false}
        autoComplete="off"
        maxLength={128}
      />
      <button type="submit" className="btn-solid btn-sm" disabled={busy || value.trim() === ''}>
        {busy ? '保存中…' : '保存关联'}
      </button>
      <span className="remedy-status" role="status" aria-live="polite">
        {message ?? `项目「${project.name}」目前${project.bridgeProjectId ? `关联为 ${project.bridgeProjectId}` : '未关联'}`}
      </span>
    </form>
  );
}

/* ── BRIDGE_RESULT_UNKNOWN：回读结果 + 到 sync-console 核对（不提供重试 create） ── */

export function ReadbackPanel({ span, project }: { span: SpanView; project: Project | null }) {
  const [copyState, copy] = useCopyFeedback();
  const checklist = [
    '【Kordox · 远端结果不明 · 请在扩展通道核对】',
    `sync-console 项目：${project?.bridgeProjectId ?? '未关联'}`,
    `本机 span：${span.id}`,
    `提交时间：${new Date(span.queuedAt).toISOString()}`,
    `回读 remoteTaskId：${span.remoteTaskId ?? '未定位'}`,
    `回读 remoteState：${span.remoteState ?? '未记录'}`,
    '确认远端未创建任务后，再手动重新发送（应用不会自动重放 tasks create）。',
  ].join('\n');
  return (
    <div className="remedy remedy-readback">
      <dl className="readback">
        <div>
          <dt>回读状态</dt>
          <dd>{span.remoteState ?? <span className="unrecorded">未记录</span>}</dd>
        </div>
        <div>
          <dt>remoteTaskId</dt>
          <dd>{span.remoteTaskId ?? <span className="unrecorded">回读未定位到任务</span>}</dd>
        </div>
        <div>
          <dt>sync-console 项目</dt>
          <dd>{project?.bridgeProjectId ?? <span className="unrecorded">未关联</span>}</dd>
        </div>
        <div>
          <dt>提交时间</dt>
          <dd>{formatTurnTime(span.queuedAt)}</dd>
        </div>
      </dl>
      <div className="remedy-row">
        <button type="button" className="btn-subtle btn-sm" onClick={() => void copy(checklist)}>
          <Icon icon={ClipboardCheck} size="xs" />
          {copyState === 'done' ? '核对信息已复制' : '到 sync-console 核对'}
        </button>
        <span className="remedy-note">为避免重复执行，这里不提供重试 create（C-14）；请先在 sync-console 核对。</span>
      </div>
    </div>
  );
}

/* ── remoteState = unknown：取消远端任务（二次确认） ── */

export function CancelRemoteTask({ span }: { span: SpanView }) {
  const [phase, setPhase] = useState<'idle' | 'confirm' | 'busy' | 'done' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const confirmId = useId();
  const doCancel = async (): Promise<void> => {
    setPhase('busy');
    setError(null);
    try {
      await ipc.remoteTaskCancel({ transportId: transportOf(span.runner), req: { spanId: span.id } });
      setPhase('done');
      toast.info('已请求取消远端任务', { message: `taskId ${span.remoteTaskId ?? ''}` });
    } catch (err) {
      const appError = toAppError(err);
      setError(`${appError.code} · ${appError.message}`);
      setPhase('error');
    }
  };

  if (phase === 'done') {
    return (
      <p className="remedy-note" role="status">
        已请求取消远端任务 <code>{span.remoteTaskId}</code>；remoteState 将随后更新。
      </p>
    );
  }

  return (
    <div className="remedy remedy-cancel" data-phase={phase}>
      {phase === 'confirm' || phase === 'busy' ? (
        <div className="confirm-box" role="group" aria-labelledby={confirmId}>
          <p id={confirmId} className="confirm-text">
            <Icon icon={ShieldAlert} size="xs" />
            确认取消远端任务 <code>{span.remoteTaskId}</code>？将通知远端设备 {span.execNode} 终止该任务；
            已归档的原始行保持不变，此操作不可撤销。
          </p>
          <div className="remedy-row">
            <button type="button" className="btn-danger btn-sm" disabled={phase === 'busy'} onClick={() => void doCancel()}>
              <Icon icon={Ban} size="xs" />
              {phase === 'busy' ? '取消中…' : '确认取消远端任务'}
            </button>
            <button type="button" className="btn-subtle btn-sm" disabled={phase === 'busy'} onClick={() => setPhase('idle')}>
              保留任务
            </button>
          </div>
        </div>
      ) : (
        <div className="remedy-row">
          <button type="button" className="btn-danger btn-sm" onClick={() => setPhase('confirm')}>
            <Icon icon={Ban} size="xs" />
            取消远端任务
          </button>
          <span className="remedy-note">
            remoteState = {span.remoteState}：本机已停止等待，远端任务不会被自动取消。
          </span>
        </div>
      )}
      {phase === 'error' && error && (
        <span className="remedy-status is-error" role="alert">
          取消失败：{error}
        </span>
      )}
    </div>
  );
}

/* ── 汇总 ── */

export interface SpanRemediesProps {
  span: SpanView;
  project: Project | null;
}

export function SpanRemedies({ span, project }: SpanRemediesProps) {
  const openModal = useUiStore((state) => state.openModal);
  const showCancel = canCancelRemote(span);
  if (span.errorCode === null && !showCancel) return null;
  const error = span.errorCode !== null ? spanError(span) : null;
  const code = error?.code ?? null;
  const recent = span.endedAt !== null && Date.now() - span.endedAt < RECENT_FAILURE_MS;

  return (
    <div className="span-remedies">
      {error && (
        <ErrorCard
          error={error}
          where={`对话 · ${roleLabel(span.role)} · ${span.execNode}`}
          compact
          live={recent}
          onOpenNodes={() => openModal('nodes')}
        />
      )}
      {(code === 'BRIDGE_UNAVAILABLE' || code === 'BRIDGE_AUTH_FAILED') && <BridgeRecheck />}
      {code === 'BRIDGE_PROJECT_UNMAPPED' && <LinkBridgeProject project={project} />}
      {code === 'BRIDGE_RESULT_UNKNOWN' && <ReadbackPanel span={span} project={project} />}
      {code === 'BRIDGE_CONFIRM_REQUIRED' && (
        <p className="remedy-note is-boxed" data-testid="confirm-required-note">
          <Icon icon={ShieldAlert} size="xs" />
          需要人工确认。请先核对远端任务；评审与重试是独立操作，Arrangement 不会自动提交。
        </p>
      )}
      {code === 'LOCAL_ANTHROPIC_FORBIDDEN' && (
        <div className="remedy remedy-lock">
          <Icon icon={Lock} size="xs" />
          <span>
            策略锁定：Claude 只经 <strong className="lock-target">mac-bridge（mac-1 / mac-2）</strong> 远端运行，本机永不拉起
            claude。
          </span>
          <button type="button" className="btn-subtle btn-sm" onClick={() => openModal('nodes')}>
            <Icon icon={Server} size="xs" />
            查看远端 Claude
          </button>
        </div>
      )}
      {showCancel && <CancelRemoteTask span={span} />}
    </div>
  );
}
