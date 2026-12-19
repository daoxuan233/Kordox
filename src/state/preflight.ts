/**
 * 发送 / 编排前的静默预检（V1.1 · docs/V1.1/architecture.html §06.2「运行期前置预检」）。
 *
 * - 零打扰：report.ready = true 时调用方直接继续 run_start / orch_start，不显示任何界面；
 *   ready = false 时中止本次发送，由 Composer 在输入框上方显示单点修复浮层（PreflightBanner，按需加载）。
 * - 预检调用本身失败（后端未就绪、旧版后端未注册该命令、测试替身未提供）→ 视为「无法预检」并继续发送：
 *   运行期的安全校验仍由后端在 run_start / orch_start 中兜底，预检只负责提前给出可修复的提示。
 * - 请求构造：快速直答带上实际目标（本机目标不带设备；远端 Mac 目标带设备 ID），执行方式按只读处理；
 *   编排不带目标，由后端按当前路由（角色默认值 + 锁定）推导，并携带执行方式与写隔离方式。
 * - 只经 src/ipc/client.ts 访问后端（G0）。
 * - 放置确认重发（AD-19 两段确认 · placement_confirm · M1-F04-A）：本文件只保留对外签名与轻量包装——sendWithPlacement
 *   在调用当下同步 structuredClone + 深冻结请求、登记项目 / 会话 / 运行与适配器世代并同步首发；只有首发收到
 *   CONFIRMATION_REQUIRED 时才经 loadPlacementFlow（import('./placementConfirmFlow')）按需加载重发状态机（挑战调度、
 *   CONFIRM_DIGEST_MISMATCH 处理）。放置判定核对（checkPlacementVerdict / verifyPlacement）与覆盖计数
 *   （state/placementOverrides）只在按需模块中，本文件不再导出（AD-20：不进入口 JS）；画布抽屉同样经 loadPlacementFlow
 *   按需加载，全应用只此一处动态导入。
 */

import { captureIpcBackendGuard, ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import type {
  ExecutionMode,
  PreflightCheck,
  PreflightIssue,
  PreflightReport,
  PreflightReq,
  WriteIsolationMode,
} from '../ipc/types';
import type { ConfirmChallenge } from '../components/common/confirmationCopy';

export const PREFLIGHT_CHECKS: readonly PreflightCheck[] = ['project', 'workflow', 'driver', 'policy', 'git', 'write_lock'];

export type PreflightOutcome =
  | { status: 'ready'; report: PreflightReport | null }
  | { status: 'blocked'; report: PreflightReport };

/** 当前后端适配是否提供预检命令（测试替身可能未提供）。 */
export function preflightAvailable(): boolean {
  return typeof (ipc as Partial<typeof ipc>).preflightCheck === 'function';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isPreflightReport(value: unknown): value is PreflightReport {
  return isRecord(value) && typeof value.ready === 'boolean' && Array.isArray(value.issues) && Array.isArray(value.targets);
}

/** 只保留形状正确的问题项（未知类别归入 driver，避免渲染层出现裸错误码）。 */
export function normalizeIssues(issues: readonly unknown[]): PreflightIssue[] {
  const out: PreflightIssue[] = [];
  for (const raw of issues) {
    if (!isRecord(raw) || !isRecord(raw.error) || typeof raw.error.code !== 'string') continue;
    const check = PREFLIGHT_CHECKS.includes(raw.check as PreflightCheck) ? (raw.check as PreflightCheck) : 'driver';
    out.push({
      check,
      driverId: typeof raw.driverId === 'string' ? raw.driverId : null,
      error: raw.error as PreflightIssue['error'],
    });
  }
  return out;
}

export interface DirectTargetInput {
  /** 目标的驱动（executable）ID，如 agy / codex / claude。 */
  driverId: string;
  /** 远端设备 ID（即所选远端节点的 ID）；本机目标为 null。 */
  deviceId: string | null;
}

/** 快速直答的预检请求：只读对话（不检查写锁 / Git 工作区），携带实际目标。 */
export function directPreflightRequest(projectId: string, target: DirectTargetInput): PreflightReq {
  return {
    projectId,
    targets: [{ driverId: target.driverId, modelId: null, deviceId: target.deviceId }],
    executionMode: 'plan_only',
  };
}

/** 编排的预检请求：目标由后端按当前路由推导；选中自定义编排模板时携带 workflowId（内置模板省略）。 */
export function orchestrationPreflightRequest(
  projectId: string,
  execution: ExecutionMode,
  writeIsolation: WriteIsolationMode | null | undefined,
  workflowId?: string,
): PreflightReq {
  const req: PreflightReq = { projectId, executionMode: execution, writeIsolation: writeIsolation ?? null };
  if (workflowId) req.workflowId = workflowId;
  return req;
}

/** 错误是否为放置规则确认类拒绝（CONFIRMATION_REQUIRED / CONFIRM_DIGEST_MISMATCH · reason = placement_confirm）。 */
export function isPlacementRejection(error: AppError): boolean {
  return error.is('CONFIRMATION_REQUIRED', 'CONFIRM_DIGEST_MISMATCH') && isRecord(error.detail) &&
    error.detail.reason === 'placement_confirm';
}

/**
 * 执行一次预检；调用层面的失败按「可以继续」处理（见文件头）。例外：预检整体以放置确认拒绝（preflight.rs ·
 * PlacementBatch::approve 顶层 `?`）绝不放行——转成一条放置规则问题（blocked），由预检浮层的「确认并继续」走统一的
 * 冻结确认（在 run_start / orch_start 上取得并确认服务端挑战）。合成报告只有 issues 有意义，其余字段为中性占位。
 */
export async function runPreflight(req: PreflightReq): Promise<PreflightOutcome> {
  try {
    const report: unknown = await ipc.preflightCheck(req);
    if (!isPreflightReport(report)) return { status: 'ready', report: null };
    const issues = normalizeIssues(report.issues);
    const normalized: PreflightReport = { ...report, issues, ready: report.ready && issues.length === 0 };
    // 没有可修复的问题即放行（normalized.ready 已蕴含 issues 为空）
    return issues.length === 0 ? { status: 'ready', report: normalized } : { status: 'blocked', report: normalized };
  } catch (raw) {
    const error = toAppError(raw);
    if (isPlacementRejection(error)) {
      const targets = req.targets ?? [];
      return {
        status: 'blocked',
        report: {
          ready: false, projectId: req.projectId, workflowId: req.workflowId ?? null, policy: 'custom',
          projectPathValid: true, activeWriteRunId: null, gitIndexLocked: null, targets,
          issues: [{
            check: 'policy',
            driverId: targets.length === 1 ? targets[0].driverId : null,
            // isPlacementRejection 已收窄为两种后端错误码
            error: { code: error.code as PreflightIssue['error']['code'], message: error.message, detail: error.detail, retryable: false },
          }],
        },
      };
    }
    console.info(`[preflight] 预检不可用，继续发送：${error.message}`);
    return { status: 'ready', report: null };
  }
}

/* ═══════════════════════ 放置确认重发（placement_confirm · 对外签名 + 按需包装） ═══════════════════════ */

/** 首发时登记的作用域：项目 / 会话 / 运行任一切换即失效。 */
export interface PlacementScope {
  projectId: string | null;
  sessionId: string | null;
  runId: string | null;
  /**
   * 调用方自定义的世代（如自定义工具的配置修订号）：变化即失效，且与项目 / 会话一样在自身请求在途时也比较
   * （运行的判定见 PlacementGuard.runMoves 与 PlacementFlowOptions.allowStartedRunOnSuccess）。缺省视为 null。
   */
  epoch?: string | null;
}

/** 放置挑战中的一个目标（后端 placement.rs `targets` 项，经按需模块校验形状；只用于展示）。 */
export interface PlacementTargetView {
  executable: string;
  provider: string | null;
  model: string | null;
  /** 远端设备 ID；本机目标为 null。 */
  deviceId: string | null;
  local: boolean;
}

/**
 * 冻结重发确认挑战：服务端确认挑战 + 结构化目标（后端未下发时为空数组）。scope = 'isolation'：编排启动时的隔离覆写确认
 * （直接写入工作区 / 仓库 Git 钩子），票据回填到冻结副本的 isolation.confirm；缺省为放置规则确认（顶层 confirm）。
 */
export interface PlacementChallenge extends ConfirmChallenge {
  targets: readonly PlacementTargetView[];
  scope?: 'isolation';
}

export type PlacementPhase =
  /** previous = 携票重发 / 重新提交换来新挑战时，上一份挑战（只用于前后对照）。 */
  | { kind: 'challenge'; challenge: PlacementChallenge; previous?: PlacementChallenge }
  /**
   * 携票重发被服务端判定失效：expired = 已过期，否则为内容已变化；previous 只用于展示；current = 服务端随失效回报的
   * 当前目标（未下发时省略）。
   */
  | { kind: 'invalidated'; previous: PlacementChallenge; expired: boolean; current?: readonly PlacementTargetView[] }
  /** 失效后不附确认重新提交即成功：当前策略已无需确认。 */
  | { kind: 'converged' };

/**
 * 一次发布的确认状态。confirm / reissue / dismiss 绑定这次发布的世代：之后的任何发布（新挑战、失效、在途切换）都令旧
 * 引用上的调用成为空操作，旧挑战的句柄绝不会作用到新挑战上。
 */
export interface PlacementConfirmState {
  readonly phase: PlacementPhase;
  readonly busy: boolean;
  /** 作用域已切换：按钮禁用、在途回调丢弃、不再发出任何请求。 */
  readonly stale: boolean;
  confirm(): Promise<void>;
  reissue(): Promise<void>;
  dismiss(): void;
}

/**
 * 发布槽位的所有权令牌（单调世代）：sendWithPlacement 在首发之前 claim，同一槽位上的旧流程随即失效；宿主重置 / 卸载 /
 * 替换时 revoke。失去所有权的流程既不发布也不清除槽位——迟到的响应不会覆盖或清空新流程的确认状态。
 */
export interface PlacementOwner {
  /** 登记新流程，返回其所有权检查（之后任何 claim / revoke 都令它返回 false）。 */
  claim(): () => boolean;
  revoke(): void;
}

export function placementOwner(): PlacementOwner {
  let epoch = 0;
  return {
    claim() {
      const mine = ++epoch;
      return () => mine === epoch;
    },
    revoke() {
      epoch++;
    },
  };
}

/** 作用域是否已偏离首发登记（withRun = false：自身请求在途时只比较项目 / 会话 / 世代）；未登记作用域视为未偏离。 */
export function scopeMoved(origin: PlacementScope | undefined, now: PlacementScope | undefined, withRun: boolean): boolean {
  return !!origin && !!now && (
    now.projectId !== origin.projectId ||
    now.sessionId !== origin.sessionId ||
    (now.epoch ?? null) !== (origin.epoch ?? null) ||
    (withRun && now.runId !== origin.runId)
  );
}

/** 首发之前建立的守卫，由按需状态机延续使用。 */
export interface PlacementGuard {
  /** 仍持有发布槽位（未被新流程取代、宿主未卸载 / 重置）。 */
  owns(): boolean;
  /** 后端适配器未切换。 */
  sameBackend(): boolean;
  /** 首发以来项目 / 会话 / 世代是否偏离过（粘滞：A→B→A 往返同样算失效）。 */
  drifted(): boolean;
  /**
   * 首发以来活跃运行的变化次数（粘滞计数，全程监听：首发、携票重发与重新提交在途期间同样记录；无→X→无 往返记 2 次）。
   * 是否构成失效由状态机按阶段判定（见 PlacementFlowOptions.allowStartedRunOnSuccess）。
   */
  runMoves(): number;
  /** 作用域可能变化时的回调（状态机接管挑战后设置）。 */
  onChange: (() => void) | null;
  /** 停止监听（幂等）。 */
  stop(): void;
}

/**
 * 首发结果：challenge 携带原始挑战错误（宿主尚未接入确认面板时可作为可见兜底；作用域在挑战到达前已切换时，确认状态
 * 直接以失效态发布）。
 */
export type PlacementFirst<Res> =
  | { kind: 'sent'; value: Res }
  | { kind: 'challenge'; error: AppError }
  | { kind: 'failed'; error: AppError };

export interface PlacementFlowOptions<Req, Res> {
  send(req: Req): Promise<Res>;
  publish(state: PlacementConfirmState | null): void;
  /** 携票重发 / 重新提交后的成功（converged = 失效后不附确认即成功）。 */
  onSent?(value: Res, converged: boolean): void;
  /** 携票重发 / 重新提交后的非确认类失败。 */
  onFailed?(error: AppError): void;
  scope?(): PlacementScope;
  watch?(onChange: () => void): () => void;
  /** 发布槽位的所有权令牌（同一槽位共用一个）；缺省视为始终持有。 */
  owner?: PlacementOwner;
  /**
   * 启动成功语义（只有 orch_start 开启；探针 / 自定义工具 / 发送对话一律不开启）：携票重发（不含重新提交）在途期间的运行
   * 变化暂不判定，结果成功且运行只变化过一次、恰由首发时的运行切到本次启动的新运行时豁免。其余情况——未开启、重新提交在途、
   * 结果失败或换来新挑战、运行多次变化（含无→X→无 往返）——在途期间运行变化过即失效。
   */
  allowStartedRunOnSuccess?: boolean;
}

/** 深冻结的请求副本（structuredClone）：确认重发只用它，之后界面上的编辑不会混入。 */
export function freezeRequest<T>(request: T): T {
  const copy = structuredClone(request); // 目标运行时（WebView2 / WKWebView / Node 24 测试环境）均原生提供
  const freeze = (value: unknown): void => {
    if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
    Object.freeze(value);
    for (const item of Object.values(value)) freeze(item);
  };
  freeze(copy);
  return copy;
}

/** 放置确认面板是否处于待处理（挑战 / 已失效，且未过期失效）：宿主据此锁定输入与重复触发。 */
export const isPlacementOpen = (state: PlacementConfirmState | null | undefined): boolean =>
  !!state && !state.stale && state.phase.kind !== 'converged';

/** 按需加载放置确认状态机（AD-20：不静态打进入口 / 画布 chunk；sendWithPlacement 与画布抽屉共用这一处动态导入）。 */
export const loadPlacementFlow = () => import('./placementConfirmFlow');

/**
 * 发送一次请求并接管放置确认：返回首发结果（sent / challenge / failed）；之后的携票重发与重新提交只经
 * publish 发布的状态由用户触发，结果交给 onSent / onFailed。冻结副本、作用域与适配器世代在调用当下同步捕获。
 * 首发之前先 claim 槽位所有权并开始监听作用域（在途期间的偏离粘滞记录）；首发在调用当下同步发出（不经任何微任务；
 * send 同步抛错同样按失败处理）；只有收到 CONFIRMATION_REQUIRED 才按需加载确认状态机接管挑战（加载失败时本次按普通
 * 失败呈现，下次发送重新加载）。失去所有权后首发结果照常返回给调用方，但不再发布或清除槽位。
 */
export async function sendWithPlacement<Req extends object, Res>(
  request: Req,
  options: PlacementFlowOptions<Req, Res>,
): Promise<PlacementFirst<Res>> {
  const frozen = freezeRequest(request);
  const owns = options.owner?.claim() ?? ((): boolean => true);
  const origin = options.scope?.();
  let sameBackend = (): boolean => true; // 测试替身未提供适配器世代
  try {
    sameBackend = captureIpcBackendGuard();
  } catch {
    /* 沿用缺省 */
  }
  let drifted = false;
  let runMoves = 0;
  let lastRun = origin?.runId;
  let unwatch: (() => void) | undefined;
  const guard: PlacementGuard = {
    owns,
    sameBackend: () => sameBackend(),
    drifted: () => drifted,
    runMoves: () => runMoves,
    onChange: null,
    stop() {
      unwatch?.();
      unwatch = undefined;
    },
  };
  // 全程监听（首发、携票重发、重新提交在途）：项目 / 会话 / 世代偏离粘滞记录；运行每变化一次计数一次（A→B→A、无→X→无
  // 往返同样累计），由状态机按阶段判定是否失效
  unwatch = options.watch?.(() => {
    const now = options.scope?.();
    if (scopeMoved(origin, now, false)) drifted = true;
    if (origin && now && now.runId !== lastRun) {
      lastRun = now.runId;
      runMoves++;
    }
    guard.onChange?.();
  });
  let first: PlacementFirst<Res>;
  try {
    first = { kind: 'sent', value: await options.send(frozen) };
  } catch (raw) {
    const error = toAppError(raw);
    if (error.code === 'CONFIRMATION_REQUIRED') {
      try {
        // 加载期间的作用域 / 适配器切换、所有权变化由状态机经 guard 判定
        return (await loadPlacementFlow()).resumePlacementChallenge(frozen, options, origin, guard, error);
      } catch {
        /* chunk 加载失败：按普通失败呈现 */
      }
    }
    first = { kind: 'failed', error };
  }
  guard.stop();
  if (owns()) options.publish(null);
  return first;
}
