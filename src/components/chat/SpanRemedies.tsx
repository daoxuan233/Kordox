/**
 * Agent 轮的错误卡与处置入口（FE-04 · 定稿 §9.3 / C-14）。
 *
 * - 错误展示统一复用 common/ErrorCard（错误码 + 文案 + 原文 + 复制诊断）；对话内**不提供重新运行**
 *   （重新发送属于 FE-05 Composer），REMOTE_RESULT_UNKNOWN 与远端外部审批（CONFIRMATION_REQUIRED · remote_redispatch）
 *   更不会出现任何重试入口。
 * - 文案保持传输中立：不写死任何具体传输插件或其管理端名称，统一称「远端传输 / 远端项目 / 在远端核对」，
 *   与 errorCatalog（「先在远端核对」）及 DecisionCard（「我已核对远端旧任务」）一致。
 * - 处置入口：
 *   · REMOTE_UNAVAILABLE / REMOTE_AUTH_FAILED →「一键复检远端传输」= cli_probe({ live: false, executables: [transport] })
 *     （transport = transportOf(span.runner)；被动探针，不消耗额度）
 *   · 远端项目未关联 →「关联远端项目 ID」内联表单（project_update.remoteProjectId）
 *   · REMOTE_RESULT_UNKNOWN   → 回读结果 +「前往远端核对」（复制核对信息）；**不提供重试 create**
 *   · 远端 span 的 CONFIRMATION_REQUIRED（remote_redispatch，需在远端批准）→ 只显示说明；
 *     **绝不提供补传 --confirm 的按钮**
 *   · PLACEMENT_RULE_DENIED → 放置规则说明
 *   · remoteState = unknown（超时 / 重启后）→「取消远端任务」，二次确认后调用中立命令 remote_job_cancel
 *     （transportId = span.runner；V1.2 起统一经中立的 remote_* 命令，不再调用旧版迁移期取消命令）
 * - 放置确认（M1-F04-A）：补救动作中会触发 cli_probe 的「一键复检」与四个发送入口走同一冻结重发路径——首发冻结请求并
 *   登记项目 / 会话 / 运行；放置规则要求确认时用统一的 PlacementConfirmPanel（独立 chunk，React.lazy 按需加载，不进入口
 *   JS）展示，确认后只用冻结请求附服务端 confirm 重发；确认失效时只有用户点击「重新提交」才会再发送一次。
 */

import { Suspense, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Ban, ClipboardCheck, Link2, Lock, RefreshCw, Server, ShieldAlert } from 'lucide-react';
import { Icon } from '../Icon';
import { ipc } from '../../ipc/client';
import { EXTERNAL_APPROVAL_REASON, REMOTE_AUTH_RECOVERY, toAppError, type AppError } from '../../ipc/errors';
import { REMOTE_PROJECT_ID_RE, type CliProbeReq, type CliProbeResult, type Project, type SpanView } from '../../ipc/types';
import { readPlacementScope, watchPlacementScope } from '../../state/orchestration';
import { isPlacementOpen, placementOwner, sendWithPlacement, type PlacementConfirmState } from '../../state/preflight';
import { useWorkspaceStore } from '../../state/projects';
import { transportOf } from '../../state/remoteTransport';
import { toast } from '../../state/toast';
import { useUiStore } from '../../state/ui';
import { ErrorCard } from '../common/ErrorCard';
import { PlacementConfirmPanel } from '../composer/placementConfirmLazy';
import { canCancelRemote, formatTurnTime, roleLabel } from './spanMeta';
import { useCopyFeedback } from './useCopyFeedback';

/** 失败发生后多久之内的错误卡以 role="alert" 播报（历史错误静态展示，避免加载会话时连续播报）。 */
const RECENT_FAILURE_MS = 15_000;

/**
 * 远端 span 以 CONFIRMATION_REQUIRED 失败 = 远端要求人工批准（remote_redispatch，无本机摘要）。
 * span 只持久化错误码与原文，这里补上原因，使 ErrorCard 走外部审批文案并屏蔽重试（C-14）。
 */
function isRemoteApprovalSpan(span: Pick<SpanView, 'errorCode' | 'runner'>): boolean {
  return span.errorCode === 'CONFIRMATION_REQUIRED' && span.runner !== 'local';
}

function spanError(span: SpanView) {
  return toAppError({
    code: span.errorCode,
    message: span.errorMessage ?? '',
    retryable: false,
    detail: {
      ...(isRemoteApprovalSpan(span) ? { reason: EXTERNAL_APPROVAL_REASON } : {}),
      spanId: span.id,
      role: span.role,
      alias: span.modelAlias,
      node: span.execNode,
      runner: span.runner,
      exitCode: span.exitCode,
      remoteJobId: span.remoteJobId,
      remoteState: span.remoteState,
    },
  });
}

/* ── REMOTE_UNAVAILABLE / REMOTE_AUTH_FAILED：一键复检远端传输 ── */

export function RemoteRecheck({ runner }: { runner: string }) {
  const [state, setState] = useState<'idle' | 'busy' | 'ok' | 'fail'>('idle');
  const [detail, setDetail] = useState<string | null>(null);
  const [placement, setPlacement] = useState<PlacementConfirmState | null>(null);
  const placementRef = useRef<PlacementConfirmState | null>(null);
  // 本组件的确认槽位所有权：卸载即 revoke，之后在途的首发 / 携票重发响应既不发布也不再监听作用域
  const [slot] = useState(placementOwner);
  // span.runner 即远端传输 ID；探针只针对该 span 实际使用的传输
  const transport = transportOf(runner);

  useEffect(
    () => () => {
      placementRef.current?.dismiss(); // 未在途时立即释放作用域订阅
      slot.revoke();
    },
    [slot],
  );

  const publish = (next: PlacementConfirmState | null): void => {
    placementRef.current = next;
    setPlacement(next);
  };
  const finish = (results: readonly CliProbeResult[] | null | undefined): void => {
    const probe = Array.isArray(results) ? results.find((r) => r.executable === transport) : undefined;
    if (probe?.ok) {
      setState('ok');
      setDetail(probe.detail ?? probe.version ?? null);
      toast.success('远端传输复检通过', { message: probe.detail ?? '传输层可用，可重新发送。' });
    } else {
      setState('fail');
      setDetail(probe?.errorCode === 'REMOTE_AUTH_FAILED' ? REMOTE_AUTH_RECOVERY
        : probe?.detail ?? probe?.errorCode ?? '未返回该远端传输的探针结果');
      toast.warn('远端传输仍不可用', { message: probe?.detail ?? undefined, code: probe?.errorCode ?? undefined });
    }
  };
  const fail = (appError: AppError): void => {
    setState('fail');
    setDetail(appError.is('REMOTE_AUTH_FAILED') ? REMOTE_AUTH_RECOVERY : `${appError.code} · ${appError.message}`);
  };

  const run = async (): Promise<void> => {
    if (placementRef.current?.busy) return;
    placementRef.current?.dismiss(); // 重新复检取代挂起的确认
    setState('busy');
    setDetail(null);
    // 与发送入口同一冻结重发路径：放置规则要求确认时由确认面板展示，确认后只用冻结请求附服务端 confirm 重发
    const first = await sendWithPlacement<CliProbeReq, CliProbeResult[]>(
      { live: false, executables: [transport] },
      {
        send: (req) => ipc.cliProbe(req),
        scope: readPlacementScope,
        watch: watchPlacementScope,
        owner: slot,
        publish,
        onSent: finish,
        onFailed: fail,
      },
    );
    if (first.kind === 'sent') finish(first.value);
    else if (first.kind === 'failed') fail(first.error);
    else setState('idle'); // 放置规则要求确认：状态行改由挂起的确认说明（放弃确认即回到初始说明）
  };

  const status =
    state === 'ok'
      ? `复检通过${detail ? ` · ${detail}` : ''}`
      : state === 'fail'
        ? `复检未通过 · ${detail ?? ''}`
        : placement
          ? placement.stale
            ? '确认已失效，可重新发起复检'
            : '放置规则要求先确认，确认后才会复检'
          : '被动探针，不创建远端任务、不消耗额度';
  return (
    <>
      <div className="remedy">
        <button
          type="button"
          className="btn-solid btn-sm"
          // 确认在途（busy）必然处于待处理态，isPlacementOpen 已覆盖
          disabled={state === 'busy' || isPlacementOpen(placement)}
          onClick={() => void run()}
        >
          <Icon icon={RefreshCw} size="xs" />
          {state === 'busy' ? '复检中…' : '一键复检远端传输'}
        </button>
        <span className="remedy-status" role="status" aria-live="polite">
          {status}
        </span>
      </div>
      {placement !== null && (
        <Suspense fallback={null}>
          <PlacementConfirmPanel state={placement} action="复检远端传输" target={transport} />
        </Suspense>
      )}
    </>
  );
}

/* ── 远端项目未关联：关联远端项目 ID（project_update.remoteProjectId） ── */

export function LinkRemoteProject({ project }: { project: Project | null }) {
  const inputId = useId();
  const [value, setValue] = useState(project?.remoteProjectId ?? '');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  if (!project) {
    return <p className="remedy-note">会话所属项目不存在或已移除，无法关联远端项目。</p>;
  }
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const trimmed = value.trim();
    if (!REMOTE_PROJECT_ID_RE.test(trimmed)) {
      setMessage('格式不正确：只允许字母、数字与 . _ : -，长度 1–128。');
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await useWorkspaceStore.getState().linkRemoteProject(project.id, trimmed);
      setMessage(`已关联远端项目「${trimmed}」，可重新发送。`);
      toast.success('已关联远端项目', { message: `${project.name} → ${trimmed}` });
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
        关联远端项目 ID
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
        {message ?? `项目「${project.name}」目前${project.remoteProjectId ? `关联为 ${project.remoteProjectId}` : '未关联'}`}
      </span>
    </form>
  );
}

/* ── REMOTE_RESULT_UNKNOWN：回读结果 + 前往远端核对（不提供重试 create） ── */

export function ReadbackPanel({ span, project }: { span: SpanView; project: Project | null }) {
  const [copyState, copy] = useCopyFeedback();
  const checklist = [
    '【Kordox · 远端结果不明 · 请先在远端核对】',
    `远端项目 ID：${project?.remoteProjectId ?? '未关联'}`,
    `远端传输 / 节点：${span.runner} · ${span.execNode}`,
    `本机 span：${span.id}`,
    `提交时间：${new Date(span.queuedAt).toISOString()}`,
    `回读 remoteJobId：${span.remoteJobId ?? '未定位'}`,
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
          <dt>remoteJobId</dt>
          <dd>{span.remoteJobId ?? <span className="unrecorded">回读未定位到任务</span>}</dd>
        </div>
        <div>
          <dt>远端项目 ID</dt>
          <dd>{project?.remoteProjectId ?? <span className="unrecorded">未关联</span>}</dd>
        </div>
        <div>
          <dt>提交时间</dt>
          <dd>{formatTurnTime(span.queuedAt)}</dd>
        </div>
      </dl>
      <div className="remedy-row">
        <button type="button" className="btn-subtle btn-sm" onClick={() => void copy(checklist)}>
          <Icon icon={ClipboardCheck} size="xs" />
          {copyState === 'done' ? '核对信息已复制' : '前往远端核对'}
        </button>
        <span className="remedy-note">为避免重复执行，这里不提供重试 create（C-14）；请先在远端核对。</span>
      </div>
    </div>
  );
}

/* ── remoteState = unknown：取消远端任务（二次确认） ── */

export function CancelRemoteJob({ span }: { span: SpanView }) {
  const [phase, setPhase] = useState<'idle' | 'confirm' | 'busy' | 'done' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  const confirmId = useId();
  const doCancel = async (): Promise<void> => {
    setPhase('busy');
    setError(null);
    try {
      await ipc.remoteJobCancel({ transportId: transportOf(span.runner), req: { spanId: span.id } });
      setPhase('done');
      toast.info('已请求取消远端任务', { message: `taskId ${span.remoteJobId ?? ''}` });
    } catch (err) {
      const appError = toAppError(err);
      setError(`${appError.code} · ${appError.message}`);
      setPhase('error');
    }
  };

  if (phase === 'done') {
    return (
      <p className="remedy-note" role="status">
        已请求取消远端任务 <code>{span.remoteJobId}</code>；remoteState 将随后更新。
      </p>
    );
  }

  return (
    <div className="remedy remedy-cancel" data-phase={phase}>
      {phase === 'confirm' || phase === 'busy' ? (
        <div className="confirm-box" role="group" aria-labelledby={confirmId}>
          <p id={confirmId} className="confirm-text">
            <Icon icon={ShieldAlert} size="xs" />
            确认取消远端任务 <code>{span.remoteJobId}</code>？将通知远端设备 {span.execNode} 终止该任务；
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
      {(code === 'REMOTE_UNAVAILABLE' || code === 'REMOTE_AUTH_FAILED') && <RemoteRecheck runner={span.runner} />}
      {code === 'REMOTE_RESULT_UNKNOWN' && <ReadbackPanel span={span} project={project} />}
      {isRemoteApprovalSpan(span) && (
        <p className="remedy-note is-boxed" data-testid="confirm-required-note">
          <Icon icon={ShieldAlert} size="xs" />
          需要人工确认。请先在远端核对远端任务；评审与重试是独立操作，Kordox 不会自动提交。
        </p>
      )}
      {code === 'PLACEMENT_RULE_DENIED' && (
        <div className="remedy remedy-lock">
          <Icon icon={Lock} size="xs" />
          <span>
            <strong className="lock-target">安全策略</strong>不允许在所选设备上运行该目标。
          </span>
          <button type="button" className="btn-subtle btn-sm" onClick={() => openModal('nodes')}>
            <Icon icon={Server} size="xs" />
            查看设备与模型
          </button>
        </div>
      )}
      {showCancel && <CancelRemoteJob span={span} />}
    </div>
  );
}
