/**
 * Composer 输入区（FE-05 · CP §8.3 / §8.4 · 定稿 §9.1 FE-05 · prototype D-01 悬浮岛；M2-FE-03 · m2-plan §3.3）。
 *
 *   ┌ composer-island ───────────────────────────────────────────────┐
 *   │ [@文件 弹层（绝对定位在输入区上方）]                              │
 *   │ 上下文芯片（@引用 · 点击右侧预览 · × 移除）                        │
 *   │ 自适应增高 textarea（上限 TEXTAREA_MAX_PX，超出内部滚动）          │
 *   │ 中控实时评估条（编排：300 ms 防抖 orch_triage_preview）           │
 *   │ 提示行（超限拦截 / 发送失败 / 目标不可用 / 24 KiB 提示 / 运行中）   │
 *   │ 编排工具栏：发送 [编排|中控直答] 执行 [沙箱试跑|仅规划] 路由 [自动|手动] [对抗审查 n/3] │
 *   │ 底栏：文件 · 字节计量 ……… 目标指示（D-07）/ 调试直连 · 发送 | 停止 │
 *   └────────────────────────────────────────────────────────────────┘
 *
 * 键盘（FA-07 / FA-08）：keydown 先判断 `e.nativeEvent.isComposing || e.keyCode === 229`（以及
 * compositionstart~end 之间），输入法组字期间任何按键都交给 IME，绝不发送、不选中弹层项。之后：
 *   - `@` 弹层打开：↑/↓ 移动，Enter / Tab 引用当前项，Esc 关闭弹层（preventDefault，不连带关闭抽屉）；
 *   - Enter（含 Ctrl/⌘+Enter）发送，Shift+Enter 换行；Ctrl/⌘+B 不拦截，交给全局快捷键收起侧栏。
 * 发送前前端估算 UTF-8 字节，超过 maxPromptBytes 直接拦截（不调用 run_start / orch_start）；当前会话有运行中的 span
 * 时主按钮切换为「停止」（run_cancel，防连击；远端 span 先二次确认）；有活跃编排 run 时「停止」= orch_cancel（整体取消，
 * 二次确认）。无选中会话时禁发并给出「新建会话」引导。
 *
 * M2（§3.3 · Q-M2-09 = A）：默认「编排」= useOrchestrationStore.start（orch_start，携带 sessionId / prompt / refs /
 * execution / mode / pins / review 快照）；「中控直答」保持 M1：run_start{role: controller}，debugDirectTarget = true
 * 时仍是 M1 的调试直连选择器（D-07）。后端设置不含 M2 字段（M1 形状）时编排不可用，行为与 M1 完全一致。
 * D4 审查读写 src/state/review.ts（与画布门禁同源）。不使用 dangerouslySetInnerHTML；颜色只来自 tokens（FA-01）。
 */

import {
  Suspense,
  lazy,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { Info, MessageSquarePlus, PanelLeftOpen, TriangleAlert, X } from 'lucide-react';
import { Icon } from '../Icon';
import { toAppError, type AppError } from '../../ipc/errors';
import { confirmationCopy } from '../common/confirmationCopy';
import { isActiveSpanState, type FileEntry, type PreflightReport } from '../../ipc/types';
import { useAliasesStore } from '../../state/aliases';
import { useChatStore } from '../../state/chat';
import { isRemoteNode, useCliStatusStore } from '../../state/cliStatus';
import {
  ARG_PROMPT_MAX_BYTES,
  MAX_REFS,
  REFS_ONLY_PROMPT,
  TEXTAREA_MAX_PX,
  classifyComposerKey,
  collectSessionSpans,
  composePromptBytes,
  directTargets,
  draftPromptBytes,
  effectiveTargetId,
  evaluateTarget,
  findActiveSpan,
  findAtToken,
  formatKiB,
  formatPromptBytes,
  insertAtTrigger,
  localNodeFromSnapshot,
  promptLimitLevel,
  removeAtToken,
  resolveOutgoingPrompt,
  targetOption,
  useComposerDraft,
  useComposerStore,
} from '../../state/composer';
import { openNodesTab } from '../../state/nodesNav';
import { useOrchestrationStore, writeIsolationFor } from '../../state/orchestration';
import { useLocalPlacementResolver } from '../../state/policy';
import {
  directPreflightRequest,
  isPlacementOpen,
  orchestrationPreflightRequest,
  preflightAvailable,
  runPreflight,
} from '../../state/preflight';
import { useActiveProject, useActiveSession, useWorkspaceStore } from '../../state/projects';
import { useReviewStore } from '../../state/review';
import { useShell } from '../../state/shell';
import { toast } from '../../state/toast';
import { useUiStore } from '../../state/ui';
import { workflowIdForRequest } from '../../state/workflows';
import { aliasLabel, roleLabel } from '../chat/spanMeta';
import { AtFilePopup, atOptionId } from './AtFilePopup';
import { ComposerFooter, type ComposerAction } from './ComposerFooter';
import { ContextChips } from './ContextChips';
import { OrchestrationBar } from './OrchestrationBar';
import { useOrchComposerStore } from './orchComposerStore';
import {
  EXECUTION_LABEL,
  effectiveExecution,
  effectiveSendMode,
  orchStateLabel,
  routePinsKey,
  sandboxWriteStatus,
  supportsOrchestration,
} from './orchestrationModel';
// M1-F04-A：放置规则确认面板（统一 ConfirmGate）独立 chunk，经共享 React.lazy 入口只在收到放置挑战时加载
import { PlacementConfirmPanel } from './placementConfirmLazy';
import { TargetSelector } from './TargetSelector';
import { TriagePreviewBar } from './TriagePreviewBar';
import { useAtFileSearch } from './useAtFileSearch';
import { useTriagePreview } from './useTriagePreview';

/** V1.1：发送前预检的单点修复浮层只在预检未通过时按需加载（不计入入口 JS，FA-13）。 */
const PreflightBanner = lazy(() => import('./PreflightBanner').then((mod) => ({ default: mod.PreflightBanner })));

interface PreflightBlock {
  sessionId: string;
  report: PreflightReport;
}

export interface ComposerProps {
  /** 后端是否就绪（未就绪时输入区只读并提示连接中）。 */
  ready?: boolean;
}

type NoticeTone = 'info' | 'warn' | 'err';

interface Notice {
  key: string;
  tone: NoticeTone;
  /** 需要立即播报（超限拦截 / 发送失败）。 */
  alert?: boolean;
  body: ReactNode;
}

interface OrchFailure {
  sessionId: string;
  error: AppError;
}

const NOTICE_ICON = { info: Info, warn: TriangleAlert, err: TriangleAlert } as const;

/** orch_cancel 的 reason（与 run_cancel 一致）。 */
const ORCH_CANCEL_REASON = 'user';

export function Composer({ ready = true }: ComposerProps) {
  const session = useActiveSession();
  const project = useActiveProject();
  const projects = useWorkspaceStore((state) => state.projects);
  const workspaceStatus = useWorkspaceStore((state) => state.status);
  const creatingAny = useWorkspaceStore((state) => Object.keys(state.creating).length > 0);
  const createSession = useWorkspaceStore((state) => state.createSession);
  const sidebarCollapsed = useUiStore((state) => state.sidebarCollapsed);
  const setSidebarCollapsed = useUiStore((state) => state.setSidebarCollapsed);
  const setView = useUiStore((state) => state.setView);
  const { boot } = useShell();
  // D-07：只有设置明确打开 debugDirectTarget 才显示调试直连选择器
  const debug = boot.phase === 'ready' && boot.settings?.debugDirectTarget === true;
  const settings = boot.phase === 'ready' ? boot.settings : null;

  /* ── M2：发送方式 / 执行方式 / 路由模式（组件级偏好 store） ── */
  const orchSupported = supportsOrchestration(settings);
  const sendChoice = useOrchComposerStore((state) => state.sendMode);
  const executionChoice = useOrchComposerStore((state) => state.execution);
  const routeMode = useOrchComposerStore((state) => state.routeMode);
  const routePins = useOrchComposerStore((state) => state.routePins);
  const routeSaving = useOrchComposerStore((state) => state.routeSaving);
  const setSendMode = useOrchComposerStore((state) => state.setSendMode);
  const setExecution = useOrchComposerStore((state) => state.setExecution);
  const setRouteMode = useOrchComposerStore((state) => state.setRouteMode);
  const hydrateRoute = useOrchComposerStore((state) => state.hydrateRoute);
  const sendMode = effectiveSendMode(sendChoice, orchSupported);
  const orchestrate = sendMode === 'orchestrate';
  // 调试直连只属于「中控直答」：编排模式下目标恒为中控单出口
  const directDebug = debug && !orchestrate;

  useEffect(() => {
    hydrateRoute(settings);
  }, [settings, hydrateRoute]);

  // codex sandbox-write 实测状态（别名快照，与算力池 / 模型映射页同源）
  const aliasSnapshot = useAliasesStore((state) => state.snapshot);
  useEffect(() => {
    if (ready && (orchSupported || directDebug)) void useAliasesStore.getState().load();
  }, [ready, orchSupported, directDebug]);
  const sandbox = useMemo(() => sandboxWriteStatus(aliasSnapshot), [aliasSnapshot]);
  const execution = effectiveExecution(executionChoice, sandbox.live);

  const sessionId = session?.id ?? null;
  const projectId = project?.id ?? null;
  const draft = useComposerDraft(sessionId);
  const selectedTarget = useComposerStore((state) => state.target);
  const profiles = useComposerStore((state) => state.profiles);
  const maxPromptBytes = useComposerStore((state) => state.maxPromptBytes);
  const sending = useComposerStore((state) => sessionId !== null && state.sending[sessionId] === true);
  const pending = useComposerStore((state) => (sessionId === null ? undefined : state.pending[sessionId]));
  const sendError = useComposerStore((state) => (sessionId === null ? undefined : state.errors[sessionId]));
  const cancelling = useComposerStore((state) => state.cancelling);
  const setText = useComposerStore((state) => state.setText);
  const addRef = useComposerStore((state) => state.addRef);
  const removeRef = useComposerStore((state) => state.removeRef);
  const clearDraft = useComposerStore((state) => state.clearDraft);
  const setTarget = useComposerStore((state) => state.setTarget);
  const dismissError = useComposerStore((state) => state.dismissError);
  const send = useComposerStore((state) => state.send);
  const cancel = useComposerStore((state) => state.cancel);
  const settlePending = useComposerStore((state) => state.settlePending);
  const settleCancel = useComposerStore((state) => state.settleCancel);
  const loadAliasDefaults = useComposerStore((state) => state.loadAliasDefaults);

  const targetId = effectiveTargetId(selectedTarget, directDebug);
  const option = targetOption(targetId);
  const profile = profiles[option.role];

  // 别名默认值（目标胶囊展示 + maxPromptBytes）：后端就绪后读取一次，失败回落 §7.2 默认值
  useEffect(() => {
    if (ready) void loadAliasDefaults();
  }, [ready, loadAliasDefaults]);

  /* ── 编排发送（orch_start）的在途 / 失败 / 取消状态 ── */
  const [orchSending, setOrchSending] = useState<string | null>(null);
  const orchSendingRef = useRef(false);
  const [orchFailure, setOrchFailure] = useState<OrchFailure | null>(null);
  const [orchCancelling, setOrchCancelling] = useState<string | null>(null);
  const orchRun = useOrchestrationStore((state) => state.activeRunForSession(sessionId));
  const orchRunId = orchRun?.id ?? null;
  const orchError = orchFailure !== null && orchFailure.sessionId === sessionId ? orchFailure.error : null;

  /* ── V1.1：发送前静默预检（通过 = 零打扰；未通过 = 输入框上方的单点修复浮层） ── */
  const [preflightBlock, setPreflightBlock] = useState<PreflightBlock | null>(null);
  const [prechecking, setPrechecking] = useState(false);
  const precheckRef = useRef(false);
  const activePreflight = preflightBlock !== null && preflightBlock.sessionId === sessionId ? preflightBlock.report : null;

  /* ── M1-F04-A：放置规则确认（直答 run_start / 编排 orch_start 各一个挂载位，只展示当前会话发起的） ── */
  const directPlacement = useComposerStore((state) => state.placement);
  const orchPlacement = useOrchestrationStore((state) => state.placement);
  const placement = [orchPlacement, directPlacement].find((slot) => slot?.sessionId === sessionId) ?? null;
  // 等待确认期间锁定输入：确认后只重发冻结副本，避免误以为编辑会生效
  const placementOpen = isPlacementOpen(placement?.state);

  const busy = sending || prechecking || (sessionId !== null && orchSending === sessionId) || placementOpen;

  /* ── 运行中 span（快照 + run:span rev 缓存 + run_start 乐观结果） ── */
  const chatSessionId = useChatStore((state) => state.sessionId);
  const turns = useChatStore((state) => state.turns);
  const latestSpans = useChatStore((state) => state.latestSpans);
  const spans = useMemo(
    () =>
      sessionId === null ? [] : collectSessionSpans(chatSessionId === sessionId ? turns : [], latestSpans, sessionId),
    [sessionId, chatSessionId, turns, latestSpans],
  );
  const activeSpan = findActiveSpan(spans);
  const pendingSpan = pending ? (spans.find((span) => span.id === pending.spanId) ?? null) : null;
  const runningSpanId = activeSpan?.id ?? (pending !== undefined && pendingSpan === null ? pending.spanId : null);
  const remoteRun = activeSpan ? isRemoteNode(activeSpan) : option.remote;
  const stopBusy = runningSpanId !== null && cancelling[runningSpanId] === true;
  const orchStopBusy = orchRunId !== null && orchCancelling === orchRunId;
  const [confirmStop, setConfirmStop] = useState(false);

  useEffect(() => {
    if (sessionId !== null && pending && pendingSpan && !isActiveSpanState(pendingSpan.state)) settlePending(sessionId);
  }, [sessionId, pending, pendingSpan, settlePending]);

  useEffect(() => {
    for (const spanId of Object.keys(cancelling)) {
      const span = spans.find((item) => item.id === spanId);
      if (span && !isActiveSpanState(span.state)) settleCancel(spanId);
    }
  }, [cancelling, spans, settleCancel]);

  useEffect(() => {
    setConfirmStop(false);
  }, [runningSpanId, orchRunId]);

  /* ── 目标可用性（与侧栏 CLI 胶囊同源） ── */
  const cli = useCliStatusStore((state) => state.cli);
  const nodes = useCliStatusStore((state) => state.nodes);
  const cliError = useCliStatusStore((state) => state.cliError);
  const nodesError = useCliStatusStore((state) => state.nodesError);
  const remoteFallbackAuto = aliasSnapshot?.remoteFallbackAuto;
  // 各工具能否在本机运行由安全策略逐工具判定（策略未就绪时为 null，不允许时本机目标不出现）
  const localAccess = useLocalPlacementResolver();
  const localNode = useMemo(() => localNodeFromSnapshot(aliasSnapshot), [aliasSnapshot]);
  const targetOptions = useMemo(() => directTargets(localAccess), [localAccess]);
  const targetCtx = useMemo(
    () => ({ cli, nodes, cliError, nodesError, project, remoteFallbackAuto, localAccess, localNode }),
    [cli, nodes, cliError, nodesError, project, remoteFallbackAuto, localAccess, localNode],
  );
  // 远端目标优先使用该角色默认节点（若它在远端且可承载该工具），否则由状态判定挑选可用远端节点
  const statuses = useMemo(
    () =>
      targetOptions.map((item) =>
        evaluateTarget(item.id, { ...targetCtx, preferredRemoteNode: profiles[item.role].node }),
      ),
    [targetOptions, targetCtx, profiles],
  );
  // 已选目标不在当前选项中（如策略收紧后的本机目标）：仍按其真实可用性判定，避免绕过
  const currentStatus =
    statuses.find((status) => status.id === targetId) ??
    evaluateTarget(targetId, { ...targetCtx, preferredRemoteNode: profile.node });
  const blockedReason = currentStatus?.disabled
    ? `${option.label} 当前不可用：${currentStatus.reason ?? '原因未记录'}`
    : null;

  /* ── 字节与阈值 ── */
  const bytes = draftPromptBytes(draft.text, draft.refs);
  const viaAgy = !option.remote && profile.executable === 'agy';
  const level = promptLimitLevel(bytes, maxPromptBytes, viaAgy);
  const canEdit = ready && sessionId !== null;
  const running = runningSpanId !== null || orchRunId !== null;
  const canSend = canEdit && bytes > 0 && level !== 'over' && blockedReason === null && !busy && !running;

  /* ── 中控实时评估（编排：300 ms 防抖 orch_triage_preview） ── */
  const outgoingPrompt = resolveOutgoingPrompt(draft.text, draft.refs);
  const triage = useTriagePreview({
    enabled: orchestrate && canEdit && level !== 'over',
    sessionId,
    prompt: outgoingPrompt,
    refs: draft.refs,
    routeKey: `${routeMode}|${routePinsKey(routePins)}`,
    paused: routeSaving,
  });

  /* ── `@文件` 弹层 ── */
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);
  const caretRestoreRef = useRef<number | null>(null);
  const [caret, setCaret] = useState(0);
  const [focused, setFocused] = useState(false);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [flash, setFlash] = useState(0);
  const popupId = useId();
  const noticeId = useId();

  const token = canEdit && focused ? findAtToken(draft.text, caret) : null;
  const popupOpen = token !== null && token.start !== dismissedAt;
  const atQuery = popupOpen && token ? token.query : null;
  const search = useAtFileSearch(projectId, atQuery);
  const itemCount = search.items.length;
  const safeIndex = itemCount === 0 ? 0 : Math.min(activeIndex, itemCount - 1);
  const tokenStart = token?.start ?? null;

  useEffect(() => {
    if (tokenStart === null) setDismissedAt(null);
  }, [tokenStart]);

  useEffect(() => {
    setActiveIndex(0);
  }, [atQuery, search.items]);

  // 切换会话：收起弹层与确认框
  useEffect(() => {
    setDismissedAt(null);
    setConfirmStop(false);
    setFlash(0);
  }, [sessionId]);

  /* ── 自适应增高 ── */
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const full = el.scrollHeight;
    if (full <= 0) {
      el.style.removeProperty('height'); // 无布局环境（jsdom）：交给 CSS 的 min-height
      return;
    }
    el.style.height = `${Math.min(full, TEXTAREA_MAX_PX)}px`;
    el.style.overflowY = full > TEXTAREA_MAX_PX ? 'auto' : 'hidden';
  }, [draft.text, canEdit]);

  // 程序化改写正文（选中文件 / 插入 @）后恢复光标
  useLayoutEffect(() => {
    const el = textareaRef.current;
    const next = caretRestoreRef.current;
    if (!el || next === null) return;
    caretRestoreRef.current = null;
    el.setSelectionRange(next, next);
  });

  const moveCaret = (next: number): void => {
    caretRestoreRef.current = next;
    setCaret(next);
  };

  const syncCaret = (el: HTMLTextAreaElement): void => {
    setCaret(el.selectionStart ?? el.value.length);
  };

  /* ── 行为 ── */

  const pickFile = (entry: FileEntry): void => {
    if (sessionId === null || token === null) return;
    const added = addRef(sessionId, entry.relPath);
    if (!added) {
      if (draft.refs.length >= MAX_REFS) {
        toast.warn('引用数量已达上限', { message: `单轮最多 ${MAX_REFS} 个 @引用。` });
      } else {
        toast.info('该文件已在引用列表中', { message: entry.relPath });
      }
    }
    const next = removeAtToken(draft.text, token);
    setText(sessionId, next.text);
    moveCaret(next.caret);
    setDismissedAt(null);
  };

  const insertAt = (): void => {
    const el = textareaRef.current;
    if (!el || sessionId === null || !canEdit) return;
    const next = insertAtTrigger(draft.text, el.selectionStart ?? draft.text.length);
    setText(sessionId, next.text);
    moveCaret(next.caret);
    setDismissedAt(null);
    el.focus();
  };

  /** 编排发送：orch_start（review 取 src/state/review.ts 的当前值作为启动快照，Q-M2-03）。 */
  const submitOrchestration = async (sid: string): Promise<void> => {
    if (orchSendingRef.current) return; // 防连击
    const prompt = resolveOutgoingPrompt(draft.text, draft.refs);
    if (prompt === null) return;
    // V-13：超过 maxPromptBytes 前端直接拦截，不触发 orch_start
    if (composePromptBytes(prompt, draft.refs) > maxPromptBytes) {
      setFlash((n) => n + 1);
      return;
    }
    const refs = [...draft.refs];
    // V1.1：选中自定义编排模板时显式携带 workflowId；内置官方流程省略（请求与旧版一致）
    const workflowId = workflowIdForRequest();
    orchSendingRef.current = true;
    setOrchSending(sid);
    setOrchFailure(null);
    const sentDraft: object | undefined = useComposerStore.getState().drafts[sid];
    /** 启动成功的收尾；followUp = 用户确认放置规则后的重发（草稿仍是本次发送的内容才清空）。 */
    const afterStart = (followUp: boolean): void => {
      if (!followUp || useComposerStore.getState().drafts[sid] === sentDraft) clearDraft(sid);
      setCaret(0);
      textareaRef.current?.focus();
      // 乐观联动：orch:run / run:span 会驱动刷新；事件迟到时主动静默刷新一次会话快照
      const chat = useChatStore.getState();
      if (chat.sessionId === sid && chat.status === 'ready') void chat.refresh();
    };
    try {
      const started = await useOrchestrationStore.getState().start(
        {
          sessionId: sid,
          prompt,
          refs,
          execution,
          mode: routeMode,
          pins: routePins,
          review: { ...useReviewStore.getState().review },
          ...(workflowId ? { workflowId } : {}),
        },
        {
          onSent: () => afterStart(true),
          onFailed: (error) => setOrchFailure({ sessionId: sid, error }),
        },
      );
      // null = 放置规则要求确认：草稿保留，等待用户在 ConfirmGate 中确认
      if (started !== null) afterStart(false);
    } catch (error) {
      setOrchFailure({ sessionId: sid, error: toAppError(error) });
    } finally {
      orchSendingRef.current = false;
      setOrchSending(null);
    }
  };

  /** 本次点击是否真的会发出请求（内容为空 / 超限 / 目标不可用 / 在途时交给原有流程处理，不做预检）。 */
  const willSend = (): boolean => {
    const prompt = resolveOutgoingPrompt(draft.text, draft.refs);
    if (prompt === null || composePromptBytes(prompt, draft.refs) > maxPromptBytes) return false;
    return orchestrate ? !orchSendingRef.current : blockedReason === null && !sending;
  };

  /**
   * V1.1：发送前静默预检。返回 true = 继续发送（全部通过，或当前后端不提供预检）；
   * false = 已中止（预检未通过时在输入框上方显示修复浮层，或另一次预检仍在进行）。
   */
  const passPreflight = async (sid: string): Promise<boolean> => {
    if (projectId === null || !preflightAvailable()) return true;
    if (precheckRef.current) return false;
    precheckRef.current = true;
    setPrechecking(true);
    try {
      // 写隔离按实际生效值预检（与 orch_start 一致）：直写 → write_lock；自定义模板 → 交由服务端取模板设置；内置流程 → 全局设置
      const workflowId = workflowIdForRequest();
      const req = orchestrate
        ? orchestrationPreflightRequest(projectId, execution, writeIsolationFor(workflowId, execution), workflowId)
        : directPreflightRequest(projectId, {
            driverId: profile.executable,
            // 远端目标：设备 ID = 实际选中的远端节点 ID；本机目标不带设备 ID
            deviceId: option.remote ? (currentStatus.remoteNode ?? profile.node) : null,
          });
      const outcome = await runPreflight(req);
      if (outcome.status === 'blocked') {
        setPreflightBlock({ sessionId: sid, report: outcome.report });
        return false;
      }
      setPreflightBlock(null);
      return true;
    } finally {
      precheckRef.current = false;
      setPrechecking(false);
    }
  };

  /**
   * 发送。skipPreflight = 预检浮层上的「确认并继续」：不再预检，直接以冻结副本首发取得服务端放置挑战，
   * 由 PlacementConfirmPanel（统一 ConfirmGate）展示；策略已无需确认时直接发出。
   */
  const submit = async (skipPreflight = false): Promise<void> => {
    if (sessionId === null || !canEdit || placementOpen) return;
    if (running) {
      setFlash((n) => n + 1); // 运行中：提示先停止或等待本轮结束
      return;
    }
    if (!skipPreflight && willSend() && !(await passPreflight(sessionId))) return;
    if (orchestrate) {
      await submitOrchestration(sessionId);
      return;
    }
    const outcome = await send({
      sessionId,
      target: targetId,
      remoteNode: currentStatus.remoteNode,
      localNode: option.remote ? null : localNode,
      blockedReason,
      maxPromptBytes,
    });
    if (outcome.status === 'blocked') setFlash((n) => n + 1);
    if (outcome.status === 'sent') {
      setCaret(0);
      textareaRef.current?.focus();
    }
  };

  const cancelOrchestration = async (): Promise<void> => {
    if (orchRunId === null || orchCancelling === orchRunId) return;
    const runId = orchRunId;
    setOrchCancelling(runId);
    try {
      await useOrchestrationStore.getState().cancel({ runId, reason: ORCH_CANCEL_REASON });
    } catch (error) {
      const appError = toAppError(error);
      toast.error('停止编排失败', { message: appError.message, code: appError.code });
    } finally {
      setOrchCancelling((current) => (current === runId ? null : current));
    }
  };

  const stopNow = (): void => {
    setConfirmStop(false);
    if (orchRunId !== null) {
      void cancelOrchestration();
      return;
    }
    if (runningSpanId === null) return;
    void cancel(runningSpanId);
  };

  const onStop = (): void => {
    if (orchRunId !== null) {
      if (!orchStopBusy) setConfirmStop(true); // 编排整体取消：必须在确认框中显式确认
      return;
    }
    if (runningSpanId === null || stopBusy) return;
    if (remoteRun) {
      setConfirmStop(true); // 远端：必须在确认框中显式确认（连点不会绕过）
      return;
    }
    stopNow();
  };

  const onChange = (event: ChangeEvent<HTMLTextAreaElement>): void => {
    if (sessionId === null) return;
    setText(sessionId, event.target.value);
    syncCaret(event.target);
  };

  const onSelect = (event: SyntheticEvent<HTMLTextAreaElement>): void => {
    syncCaret(event.currentTarget);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // FA-07 / FA-08：中文输入法组字时按回车只是上屏候选词，绝不误发
    if (event.nativeEvent.isComposing || event.keyCode === 229 || composingRef.current) return;

    if (popupOpen && token) {
      switch (event.key) {
        case 'ArrowDown':
          if (itemCount > 0) {
            event.preventDefault();
            setActiveIndex((safeIndex + 1) % itemCount);
          }
          return;
        case 'ArrowUp':
          if (itemCount > 0) {
            event.preventDefault();
            setActiveIndex((safeIndex - 1 + itemCount) % itemCount);
          }
          return;
        case 'Enter':
        case 'Tab':
          if (event.shiftKey) break; // Shift+Enter 换行 / Shift+Tab 移出焦点
          if (itemCount > 0) {
            event.preventDefault();
            pickFile(search.items[safeIndex]);
            return;
          }
          if (event.key === 'Enter') {
            event.preventDefault(); // 无可选项：Enter 只收起弹层，不发送
            setDismissedAt(token.start);
            return;
          }
          break;
        case 'Escape':
          event.preventDefault(); // 不让全局 Esc 顺带关闭抽屉
          setDismissedAt(token.start);
          return;
        default:
          break;
      }
    }

    if (event.key === 'Escape' && confirmStop) {
      event.preventDefault();
      setConfirmStop(false);
      return;
    }

    const action = classifyComposerKey({
      key: event.key,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      isComposing: event.nativeEvent.isComposing,
      keyCode: event.keyCode,
    });
    if (action === 'send') {
      event.preventDefault();
      void submit();
    }
    // newline：Shift+Enter 交给浏览器默认换行；其余按键（含 Ctrl/⌘+B）不拦截
  };

  /* ── 提示行 ── */
  const runLabel = activeSpan
    ? `${roleLabel(activeSpan.role)} · ${aliasLabel(activeSpan.modelAlias)}`
    : `${option.label} · ${aliasLabel(profile.alias)}`;
  const notices: Notice[] = [];
  if (canEdit && level === 'over') {
    notices.push({
      key: 'over',
      tone: 'err',
      alert: true,
      body: (
        <span>
          超出单轮上限：当前 <strong>{formatPromptBytes(bytes)}</strong>，最多 {formatKiB(maxPromptBytes)}（按 UTF-8
          计，含 @引用 清单）。已拦截发送：请精简正文，或把大段内容存为项目文件后用 @文件 引用。
        </span>
      ),
    });
  }
  if (sendError && sessionId !== null) {
    notices.push({
      key: 'send-error',
      tone: 'err',
      alert: true,
      body: (
        <>
          <span>
            发送失败 · <code>{sendError.code}</code> {sendError.message}
          </span>
          <button
            type="button"
            className="cmp-notice-x"
            aria-label="关闭发送失败提示"
            onClick={() => dismissError(sessionId)}
          >
            <Icon icon={X} size="xs" />
          </button>
        </>
      ),
    });
  }
  if (orchError && sessionId !== null) {
    notices.push({
      key: 'orch-error',
      tone: 'err',
      alert: true,
      body: (
        <>
          <span>
            编排发送失败 · <code>{orchError.code}</code> {confirmationCopy(orchError.message)}
          </span>
          <button
            type="button"
            className="cmp-notice-x"
            aria-label="关闭编排发送失败提示"
            onClick={() => setOrchFailure(null)}
          >
            <Icon icon={X} size="xs" />
          </button>
        </>
      ),
    });
  }
  if (canEdit && blockedReason) notices.push({ key: 'target', tone: 'warn', body: <span>{blockedReason}</span> });
  if (canEdit && level === 'near') {
    notices.push({
      key: 'near',
      tone: 'warn',
      body: (
        <span>
          接近单轮上限：当前 {formatPromptBytes(bytes)} / {formatKiB(maxPromptBytes)}。
        </span>
      ),
    });
  }
  if (canEdit && (level === 'arg-over' || level === 'arg-near')) {
    notices.push({
      key: 'arg',
      tone: 'info',
      body: (
        <span>
          {level === 'arg-over' ? '提示：已超过' : '提示：接近'} agy 参数投递的有效上限 {formatKiB(ARG_PROMPT_MAX_BYTES)}
          （当前 {formatPromptBytes(bytes)}）。默认投递方式不受此限；如果发送时提示消息过大，可以把大段内容存为项目文件后用
          @文件 引用。
        </span>
      ),
    });
  }
  if (canEdit && orchRun !== null && !confirmStop) {
    notices.push({
      key: 'orch-running',
      tone: orchStopBusy || orchRun.state === 'awaiting_decision' ? 'warn' : 'info',
      body: orchStopBusy ? (
        <span>已发送停止编排请求（orch_cancel），等待全部活跃步骤退出；已收割的沙箱产出保留…</span>
      ) : orchRun.state === 'awaiting_decision' ? (
        <span>编排等你拍板：请在对话中的决策卡上选择；新需求请在本轮结束后发送，也可点击「停止」整体取消。</span>
      ) : (
        <span>
          编排运行中（{orchStateLabel(orchRun.state)}）：新需求请在本轮结束后发送；可点击「停止」整体取消（orch_cancel）。
        </span>
      ),
    });
  } else if (canEdit && runningSpanId !== null && !confirmStop) {
    notices.push({
      key: 'running',
      tone: stopBusy ? 'warn' : 'info',
      body: stopBusy ? (
        <span>已发送停止请求，等待进程树退出（通常 1 秒内进入「已中断」，已归档的原始流保持不变）…</span>
      ) : (
        <span>
          本轮仍在运行（{runLabel}）：可点击右侧「停止」中断；新消息请在本轮结束后发送。
        </span>
      ),
    });
  }
  if (canEdit && option.remote && currentStatus?.note) {
    notices.push({ key: 'note', tone: 'info', body: <span>{currentStatus.note}</span> });
  }

  const placeholder = !ready
    ? '正在连接桌面后端…'
    : sessionId === null
      ? '选择或新建会话后，向中控下达需求（Enter 发送 · Shift+Enter 换行 · @文件 引用）'
      : draft.refs.length > 0
        ? `补充说明（留空则发送：${REFS_ONLY_PROMPT}）`
        : orchestrate
          ? '向中控下达需求（编排）：Enter 发送 · Shift+Enter 换行 · 输入 @ 引用项目文件'
          : directDebug && targetId !== 'controller'
            ? `调试直连 ${option.label}：Enter 发送 · Shift+Enter 换行 · 输入 @ 引用项目文件`
            : '向中控下达需求：Enter 发送 · Shift+Enter 换行 · 输入 @ 引用项目文件';

  const sendTitle = !canEdit
    ? '先选择或新建会话'
    : level === 'over'
      ? '超过单轮上限，已拦截发送'
      : blockedReason !== null
        ? blockedReason
        : bytes === 0
          ? '输入内容或 @引用 后发送'
          : busy
            ? '发送中…'
            : orchestrate
              ? `编排协作发送（Enter · ${EXECUTION_LABEL[execution]} · 路由${routeMode === 'auto' ? '自动' : '手动'}）`
              : `发送到 ${option.label}（Enter）`;

  const action: ComposerAction =
    orchRunId !== null
      ? {
          kind: 'stop',
          busy: orchStopBusy,
          remote: false,
          title: '停止编排：整体取消正在进行的全部步骤（需确认；已产出的沙箱结果会保留）',
          onClick: onStop,
        }
      : runningSpanId !== null
        ? {
            kind: 'stop',
            busy: stopBusy,
            remote: remoteRun,
            title: remoteRun ? '停止远端运行（需确认）' : '停止运行',
            onClick: onStop,
          }
        : { kind: 'send', disabled: !canSend, busy, title: sendTitle, onClick: () => void submit() };

  const firstProject = projects[0] ?? null;
  const composerState = !ready
    ? 'disconnected'
    : sessionId === null
      ? 'no-session'
      : busy
        ? 'sending'
        : running
          ? 'running'
          : level === 'over'
            ? 'over'
            : 'idle';
  const islandClass = [
    'composer-island',
    'is-live',
    canEdit ? '' : 'is-disabled',
    level === 'over' && canEdit ? 'is-over' : '',
    flash === 0 ? '' : flash % 2 === 1 ? 'flash-a' : 'flash-b',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className="composer-dock"
      data-testid="composer"
      data-composer-state={composerState}
      data-target={targetId}
      data-send-mode={sendMode}
    >
      <div className={islandClass}>
        {popupOpen && (
          <AtFilePopup
            id={popupId}
            search={search}
            activeIndex={safeIndex}
            hasProject={projectId !== null}
            onPick={pickFile}
            onHover={setActiveIndex}
          />
        )}

        {placement !== null && (
          <Suspense fallback={null}>
            <PlacementConfirmPanel
              state={placement.state}
              action={placement === orchPlacement ? '启动编排' : '发送消息'}
              target={session?.title ?? placement.sessionId}
            />
          </Suspense>
        )}

        {activePreflight !== null && canEdit && (
          <Suspense
            fallback={
              <p className="cmp-preflight-loading" role="status">
                发送前检查未通过，正在整理修复建议…
              </p>
            }
          >
            <PreflightBanner
              report={activePreflight}
              mode={orchestrate ? 'orchestrate' : 'direct'}
              projectId={projectId}
              busy={busy}
              onRecheck={() => void submit()}
              onDismiss={() => setPreflightBlock(null)}
              onConfirmPlacement={() => {
                setPreflightBlock(null);
                void submit(true);
              }}
            />
          </Suspense>
        )}

        <ContextChips
          projectId={projectId}
          refs={draft.refs}
          locked={busy}
          onRemove={(path) => {
            if (sessionId !== null) removeRef(sessionId, path);
          }}
        />

        <textarea
          ref={textareaRef}
          className="composer-textarea"
          rows={2}
          value={canEdit ? draft.text : ''}
          disabled={!canEdit}
          readOnly={busy}
          placeholder={placeholder}
          aria-label="消息输入"
          aria-describedby={notices.length > 0 ? noticeId : undefined}
          aria-autocomplete="list"
          aria-controls={popupOpen ? popupId : undefined}
          aria-activedescendant={popupOpen && itemCount > 0 ? atOptionId(popupId, safeIndex) : undefined}
          spellCheck={false}
          onChange={onChange}
          onSelect={onSelect}
          onKeyDown={onKeyDown}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            syncCaret(event.currentTarget);
          }}
        />

        {orchestrate && canEdit && <TriagePreviewBar state={triage} />}

        {ready && sessionId === null && (
          <div className="cmp-guide" data-testid="composer-guide">
            <Icon icon={MessageSquarePlus} size="sm" />
            <span className="cmp-guide-text">
              {firstProject
                ? '未选中会话：从左侧选择一个会话，或直接新建。'
                : workspaceStatus === 'ready'
                  ? '尚未登记项目：先在左侧项目栏登记本机代码仓库。'
                  : '正在读取项目…'}
            </span>
            {firstProject && (
              <button
                type="button"
                className="btn-solid btn-sm"
                disabled={creatingAny}
                onClick={() => void createSession(firstProject.id)}
              >
                {creatingAny ? '新建中…' : `新建会话 · ${firstProject.name}`}
              </button>
            )}
            {sidebarCollapsed && (
              <button type="button" className="btn-subtle btn-sm" onClick={() => setSidebarCollapsed(false)}>
                <Icon icon={PanelLeftOpen} size="xs" />
                显示项目栏
              </button>
            )}
          </div>
        )}

        {notices.length > 0 && (
          <div className="cmp-notices" id={noticeId} data-testid="composer-notices">
            {notices.map((notice) => (
              <div
                key={notice.key}
                className={`cmp-notice tone-${notice.tone}`}
                data-notice={notice.key}
                role={notice.alert ? 'alert' : 'status'}
              >
                <Icon icon={NOTICE_ICON[notice.tone]} size="xs" className="cmp-notice-ico" />
                {notice.body}
              </div>
            ))}
          </div>
        )}

        {confirmStop && orchRun !== null && (
          <div className="cmp-confirm" role="group" aria-label="确认停止编排" data-testid="composer-orch-stop-confirm">
            <p className="cmp-confirm-text">
              <Icon icon={TriangleAlert} size="xs" />
              停止将整体取消本次编排（{orchStateLabel(orchRun.state)}）：全部活跃步骤中断，远端节点
              任务只发送一次取消；已收割的沙箱产出保留。你的点击即视为人工确认，不会自动重试或改派。
            </p>
            <div className="cmp-confirm-actions">
              <button type="button" className="btn-danger btn-sm" onClick={stopNow}>
                确认停止编排
              </button>
              <button
                type="button"
                className="btn-subtle btn-sm"
                onClick={() => {
                  setConfirmStop(false);
                  textareaRef.current?.focus();
                }}
              >
                继续运行
              </button>
            </div>
          </div>
        )}

        {confirmStop && orchRun === null && runningSpanId !== null && (
          <div className="cmp-confirm" role="group" aria-label="确认停止远端运行" data-testid="composer-stop-confirm">
            <p className="cmp-confirm-text">
              <Icon icon={TriangleAlert} size="xs" />
              {activeSpan?.remoteJobId
                ? `停止将终止本机等待进程，并向 ${activeSpan.execNode} 发送一次远端取消（taskId ${activeSpan.remoteJobId}）；你的点击即视为人工确认，不会自动重试或改派。`
                : `远端任务编号尚未返回：停止只能终止本机等待进程，无法定位远端任务，之后请在 ${activeSpan?.execNode ?? '远端设备'} 上核对该任务。`}
            </p>
            <div className="cmp-confirm-actions">
              <button type="button" className="btn-danger btn-sm" onClick={stopNow}>
                确认停止
              </button>
              <button
                type="button"
                className="btn-subtle btn-sm"
                onClick={() => {
                  setConfirmStop(false);
                  textareaRef.current?.focus();
                }}
              >
                继续运行
              </button>
            </div>
          </div>
        )}

        <OrchestrationBar
          supported={orchSupported}
          sendMode={sendMode}
          onSendMode={setSendMode}
          execution={execution}
          sandbox={sandbox}
          onExecution={setExecution}
          routeMode={routeMode}
          routePins={routePins}
          routeSaving={routeSaving}
          onRouteMode={(mode) => void setRouteMode(mode)}
          projectId={projectId}
          sessionId={sessionId}
          locked={busy || !ready}
          onOpenCanvas={() => setView('canvas')}
        />

        <ComposerFooter
          canEdit={canEdit}
          atOpen={popupOpen}
          onInsertAt={insertAt}
          bytes={bytes}
          maxBytes={maxPromptBytes}
          level={level}
          action={action}
          target={
            <TargetSelector
              debug={directDebug}
              targetId={targetId}
              statuses={statuses}
              profiles={profiles}
              project={project}
              locked={busy}
              onSelect={setTarget}
              onDone={() => textareaRef.current?.focus()}
              options={targetOptions}
              localAccess={localAccess}
              onOpenPolicy={() => openNodesTab('policy')}
            />
          }
        />
      </div>
    </div>
  );
}
