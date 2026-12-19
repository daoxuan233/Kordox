/**
 * 放置确认重发状态机与放置判定核对（AD-19 两段确认 · placement_confirm · M1-F04-A）——按需模块（AD-20）。
 *
 * - 只经 state/preflight · loadPlacementFlow（import('./placementConfirmFlow')）动态加载（sendWithPlacement，以及节点配置
 *   抽屉的放置核对 verifyPlacement；覆盖计数 state/placementOverrides 随本模块加载）：重逻辑与挑战调度不进入口 JS，也不静态打进
 *   TopologyCanvas chunk。
 * - 首发由 preflight 在调用当下同步发出；只有首发收到 CONFIRMATION_REQUIRED 才加载本模块，由 resumePlacementChallenge
 *   接管挑战。冻结副本、首发作用域与适配器世代由 preflight 同步捕获后传入（加载本模块期间的切换同样按失效处理）。
 * - 收到放置挑战后由界面用统一 ConfirmGate 展示，用户确认后只用冻结副本附服务端 confirm 重发（同一挑战只发一次）。
 *   携票重发收到 CONFIRMATION_REQUIRED 以新挑战重开；收到 CONFIRM_DIGEST_MISMATCH 转「确认已失效」态，绝不自动发出无票
 *   请求，只有用户点击「重新提交」时才以同一冻结副本不附确认发送一次。作用域切换后立即失效。不做任何本地计时。
 * - 所有权与世代（M03 / M04）：preflight 在首发之前 claim 槽位并开始监听作用域，经 guard 交给本模块——作用域在途期间
 *   偏离过（含 A→B→A 往返）即失效；失去槽位所有权（被同槽位的新流程取代、宿主卸载 / 重置）后静默退出，既不发布也不
 *   清除槽位。每次发布的 confirm / reissue / dismiss 绑定该次发布的世代，之后再发布即作废（旧挑战的句柄为空操作）。
 * - 运行变化（R3 · M03）：preflight 全程粘滞计数（含无→X→无 往返）。只有 orch_start（allowStartedRunOnSuccess）的携票重发
 *   在途期间暂缓判定，且仅当结果成功、运行恰由首发时的运行切到本次启动的新运行一次时豁免；探针等非编排请求、任何重新提交
 *   在途、携票重发失败 / 换来新挑战、运行多次变化，一律失效。
 * - 结构化目标（M06）：挑战与失效回报中的 `targets` 经 placementTargets 校验形状后随状态发布，供确认面板对照展示。
 * - 隔离覆写确认（M07）：编排启动携带 isolation（直接写入 / 仓库 Git 钩子）时，服务端 IsolationRequest 以 unsandboxed_write /
 *   verify_trust 签发挑战并消费嵌套票据 isolation.confirm。本模块同样接管（isolationChallenge），确认后票据只写入冻结副本的
 *   isolation.confirm（withTicket），失效 / 重新提交规则与放置确认完全相同；放置确认放行后再出现的隔离确认沿用已放行的票据。
 * - 只经 src/ipc/client.ts 访问后端（G0）。
 */

import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import type { ConfirmGate, ConfirmReason, OrchStartReq, PlacementEffect, PreflightTarget } from '../ipc/types';

type RunIsolationReq = NonNullable<OrchStartReq['isolation']>;
import { readConfirmChallenge } from '../components/common/confirmationCopy';
import { reportPlacementOverride } from './placementOverrides';
import { PLACEMENT_LOCAL_DEVICE } from './policy';
import {
  isPreflightReport,
  normalizeIssues,
  scopeMoved,
  type PlacementChallenge,
  type PlacementFirst,
  type PlacementFlowOptions,
  type PlacementGuard,
  type PlacementPhase,
  type PlacementScope,
  type PlacementTargetView,
} from './preflight';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * 读取放置确认 detail 中的结构化目标（placement.rs：{ ruleId, provider, executable, model, deviceId, local, digest }）。
 * 只保留展示所需字段（不保留规则 ID 与摘要），形状不符的项丢弃；本机目标不带设备 ID。
 */
export function placementTargets(detail: unknown): PlacementTargetView[] {
  const list = isRecord(detail) && Array.isArray(detail.targets) ? detail.targets : [];
  const out: PlacementTargetView[] = [];
  for (const raw of list) {
    const executable = isRecord(raw) ? text(raw.executable) : null;
    if (!isRecord(raw) || executable === null) continue;
    const local = raw.local === true;
    out.push({ executable, provider: text(raw.provider), model: text(raw.model), deviceId: local ? null : text(raw.deviceId), local });
  }
  return out;
}

/** 放置规则确认挑战（CONFIRMATION_REQUIRED · reason = placement_confirm，附结构化目标）；其余返回 null。 */
export function placementChallenge(error: { code: string; detail?: unknown }): PlacementChallenge | null {
  const base = readConfirmChallenge(error, 'placement_confirm');
  return base && { ...base, targets: placementTargets(error.detail) };
}

/**
 * 编排启动时的隔离覆写确认（approval/service.rs · IsolationRequest，消费嵌套票据 isolation.confirm）：冻结请求带
 * isolation.mode = direct → 服务端以 unsandboxed_write 签发；只开启仓库 Git 钩子（allowRepoHooks）→ 以 verify_trust 签发
 * （Action::TrustRepoHooks）。内置流程的写入席位确认（WriteSeatRequest）同样以 unsandboxed_write 签发却消费顶层 confirm，
 * 因此 unsandboxed_write 只在请求携带自定义 workflowId（自定义模板不经内置流程的席位确认）或服务端短摘要表明是直接写入时
 * 才认作隔离确认；verify_trust 为多处共用，只认服务端短摘要表明是仓库钩子的挑战。其余返回 null。
 */
export function isolationChallenge(error: { code: string; detail?: unknown }, request: object): PlacementChallenge | null {
  const body = request as { workflowId?: unknown; isolation?: unknown };
  const isolation = isRecord(body.isolation) ? body.isolation : null;
  if (!isolation) return null;
  const direct = isolation.mode === 'direct';
  const reason: ConfirmReason | null = direct ? 'unsandboxed_write' : isolation.allowRepoHooks === true ? 'verify_trust' : null;
  const base = reason && readConfirmChallenge(error, reason);
  if (!base) return null;
  const summary = base.summary ?? '';
  const owned = direct ? typeof body.workflowId === 'string' || /direct writes/i.test(summary) : /git hooks/i.test(summary);
  return owned ? { ...base, targets: [], scope: 'isolation' } : null;
}

/** 冻结重发能接管的确认挑战：放置规则确认，或（编排启动的）隔离覆写确认。 */
export function confirmChallengeOf(error: { code: string; detail?: unknown }, request: object): PlacementChallenge | null {
  return placementChallenge(error) ?? isolationChallenge(error, request);
}

/**
 * 附上服务端签发的票据（其余字段逐字不变）：隔离覆写确认写入 isolation.confirm（隔离方式等字段保持原样，绝不写入顶层
 * confirm）；放置规则确认写入顶层 confirm。
 */
export function withTicket<Req extends object>(request: Req, challenge: PlacementChallenge): Req {
  const ticket: ConfirmGate = { reason: challenge.gate.reason, digest: challenge.gate.digest };
  if (challenge.scope !== 'isolation') return { ...request, confirm: ticket };
  const isolation = (request as { isolation?: RunIsolationReq }).isolation as RunIsolationReq;
  return { ...request, isolation: { ...isolation, confirm: ticket } };
}

/**
 * 接管首发收到的确认要求：放置挑战 → 发布确认状态并返回 challenge（首发作用域在挑战到达前或加载本模块期间偏离过时
 * 直接以失效态呈现；已失去槽位所有权时不发布）；其余原因的确认要求 → failed。之后的携票重发与重新提交只经 publish
 * 发布的状态由用户触发，结果交给 onSent / onFailed。origin = 首发时登记的作用域（未提供 scope 时为 undefined）。
 */
export async function resumePlacementChallenge<Req extends object, Res>(
  frozen: Req,
  options: PlacementFlowOptions<Req, Res>,
  origin: PlacementScope | undefined,
  guard: PlacementGuard,
  error: AppError,
): Promise<PlacementFirst<Res>> {
  const challenge = confirmChallengeOf(error, frozen);
  if (!challenge) {
    guard.stop();
    if (guard.owns()) options.publish(null);
    return { kind: 'failed', error };
  }
  const used = new Set<string>();
  // 下一次携票重发的底稿：冻结副本 + 已被服务端放行的另一类票据（放置确认通过后才轮到隔离覆写确认，两者可先后出现）
  let carry: Req = frozen;
  let phase: PlacementPhase | null = { kind: 'challenge', challenge };
  let busy = false;
  /** 在途请求：携票重发 = 'confirm'，失效后不附确认重新提交 = 'reissue'。 */
  let sending: 'confirm' | 'reissue' | null = null;
  let stale = false;
  let generation = 0;
  // 各类挑战（放置 / 隔离）最近一次签发的挑战：携票重发被判定失效时，按失效原因对照被失效的那一类（R3 · M06）
  const lastOf: Partial<Record<'placement' | 'isolation', PlacementChallenge>> = {};
  const remember = (next: PlacementChallenge): void => {
    lastOf[next.scope ?? 'placement'] = next;
  };
  remember(challenge);
  /**
   * 失效的是哪一类票据（R4 · M06 严格白名单）：隔离覆写（reason = unsandboxed_write / verify_trust）→ 隔离类最近一次挑战；
   * 放置规则确认（reason = placement_confirm，或携带结构化 targets，placement.rs）→ 放置类最近一次挑战；其余（含真实后端
   * confirm.rs 不带 detail 的摘要失配、未知原因）→ 刚确认的挑战。对应类别没有记录时同样回落刚确认的挑战。
   */
  const invalidatedOf = (detail: unknown, confirmed: PlacementChallenge): PlacementChallenge => {
    const reason = isRecord(detail) ? detail.reason : null;
    if (reason === 'unsandboxed_write' || reason === 'verify_trust') return lastOf.isolation ?? confirmed;
    if (reason === 'placement_confirm' || (isRecord(detail) && Array.isArray(detail.targets))) return lastOf.placement ?? confirmed;
    return confirmed;
  };

  // 运行变化暂缓判定的窗口（R3 · M03）：只有 orch_start（allowStartedRunOnSuccess）的携票重发在途，等结果到达再判定是否属于
  // 本次启动；挂起、非编排请求的携票重发、任何重新提交在途期间，运行变化过一次即失效
  const deferRun = (): boolean => options.allowStartedRunOnSuccess === true && sending === 'confirm';
  // withRun = 运行同样比较（当前值 + 全程粘滞计数，A→B→A、无→X→无 往返同样失效）；偏离过一次即永久失效
  const live = (withRun: boolean): boolean =>
    !stale && guard.owns() && guard.sameBackend() && !guard.drifted() &&
    !scopeMoved(origin, options.scope?.(), withRun) && !(withRun && guard.runMoves() > 0);
  /**
   * 携票重发成功后的核对：运行未变化 → 照常；变化过时只有暂缓窗口内（orch_start 携票重发）、运行恰好变化一次，且由首发时的
   * 运行切到本次成功启动的新运行（结果必须携带 runId 且与当前运行一致，R4 · M03）才豁免；结果缺失 runId 一律失效。失败 /
   * 新挑战路径不做任何运行豁免。
   */
  const liveOnSuccess = (value: Res): boolean => {
    if (live(true)) return true;
    if (!deferRun() || !live(false) || guard.runMoves() !== 1) return false;
    const now = options.scope?.().runId ?? null;
    const started = isRecord(value) && typeof value.runId === 'string' ? value.runId : null;
    return started !== null && started === now && now !== (origin?.runId ?? null);
  };
  const publish = (): void => {
    if (!guard.owns()) {
      // 槽位已被新流程接管或宿主已卸载 / 重置：静默结束，绝不覆盖或清除新状态
      stale = true;
      phase = null;
      guard.stop();
      return;
    }
    if (phase === null || stale) guard.stop();
    const gen = ++generation;
    const latest = (): boolean => gen === generation;
    options.publish(
      phase === null
        ? null
        : {
            phase,
            busy,
            stale,
            confirm: () => (latest() ? confirm() : Promise.resolve()),
            reissue: () => (latest() ? reissue() : Promise.resolve()),
            dismiss: () => {
              if (latest()) dismiss();
            },
          },
    );
  };
  function expire(): void {
    if (stale || phase === null) return;
    stale = true;
    busy = false;
    publish();
  }
  /** 携票重发（reissuing = false）或失效后不附确认重新提交（reissuing = true）；在途标记 sending 由调用方先行设置。 */
  async function settle(req: Req, reissuing: boolean): Promise<void> {
    try {
      const value = await options.send(req);
      const ok = liveOnSuccess(value);
      sending = null;
      if (!ok) return expire();
      phase = reissuing ? { kind: 'converged' } : null;
      busy = false;
      publish();
      options.onSent?.(value, reissuing);
    } catch (raw) {
      sending = null;
      const failure = toAppError(raw);
      // 失败（含摘要失配、换来新挑战）：在途期间运行变化过即失效，不做任何启动豁免
      if (!live(true)) return expire();
      const current = phase;
      const next = confirmChallengeOf(failure, frozen);
      busy = false;
      if (next) {
        // 携票请求换来新挑战：本次所附票据随底稿保留（另一类挑战 = 该票已放行；同类挑战的旧票会在下次确认时被替换）
        if (!reissuing) carry = req;
        const prior = current?.kind === 'challenge' ? current.challenge : current?.kind === 'invalidated' ? current.previous : null;
        // 跨挑战类别（放置 ↔ 隔离）：另一类票据刚被放行或需重新放行，之前用过的摘要不再拦截——隔离载荷不含放置时间窗，
        // 放置确认重取后再次出现的隔离确认 digest 与前次相同，不能被当成重复点击卡死（NEW-M01）。重复点击由 busy 与发布世代拦截。
        if (prior?.scope !== next.scope) used.clear();
        // 只对照同一类挑战（放置 ↔ 放置）；放置确认之后出现的隔离覆写确认不做前后对照
        const previous = prior && prior.scope === next.scope ? prior : null;
        remember(next);
        phase = previous ? { kind: 'challenge', challenge: next, previous } : { kind: 'challenge', challenge: next };
      } else if (!reissuing && current?.kind === 'challenge' && failure.is('CONFIRM_DIGEST_MISMATCH', 'CONFIRMATION_REQUIRED')) {
        const detail: unknown = failure.detail;
        // 服务端显式下发 targets（含空数组 = 当前目标已全部移出本次范围）时保留 current；未下发该字段时省略
        const explicit = isRecord(detail) && Array.isArray(detail.targets);
        phase = {
          kind: 'invalidated',
          // 跨类别时（如 放置 → 隔离 → 放置票据失效）对照被失效那一类最近一次挑战及其目标，而不是刚确认的另一类挑战
          previous: invalidatedOf(detail, current.challenge),
          expired: isRecord(detail) && detail.diagnostic === 'expired',
          ...(explicit ? { current: placementTargets(detail) } : {}),
        };
      } else {
        phase = null;
        publish();
        options.onFailed?.(failure);
        return;
      }
      publish();
    }
  }
  async function confirm(): Promise<void> {
    const current = phase;
    if (busy || current?.kind !== 'challenge') return;
    if (!live(true)) return expire();
    const { gate } = current.challenge;
    if (used.has(gate.digest)) return; // 同一挑战只发一次
    used.add(gate.digest);
    busy = true;
    sending = 'confirm';
    publish();
    // 冻结副本 + 仅附服务端签发的票据（放置 → 顶层 confirm；隔离覆写 → isolation.confirm），其余字段逐字不变
    await settle(withTicket(carry, current.challenge), false);
  }
  async function reissue(): Promise<void> {
    if (busy || phase?.kind !== 'invalidated') return;
    if (!live(true)) return expire();
    busy = true;
    sending = 'reissue';
    publish();
    // 失效后由用户显式重新提交：旧票全部作废，以冻结副本不附任何票据发送；已用摘要一并清空（重新取得的放置确认放行后，
    // 隔离确认可能以与前次相同的 digest 再次出现，必须允许用户再次确认，NEW-M01）
    carry = frozen;
    used.clear();
    await settle(frozen, true);
  }
  function dismiss(): void {
    if (busy) return;
    phase = null;
    publish();
  }
  // 接管作用域监听：之后任何变化都重新核对——项目 / 会话 / 世代随时比较；运行除 orch_start 携票重发在途（待结果判定）外
  // 一律比较（挂起、非编排请求的携票重发、任何重新提交在途）
  guard.onChange = () => {
    if (!live(!deferRun())) expire();
  };
  // 首发挑战到达前（含加载本模块期间）作用域偏离过：直接以失效态呈现，不允许确认
  stale = !live(true);
  publish();
  return { kind: 'challenge', error };
}

/**
 * 以后端预检核对单个放置目标（driverId = 可执行工具，modelId = 实际模型，deviceId = 设备；本机为 null）：
 * 只发这一个目标，按「放置规则」类问题判定效果——禁止 → deny，需确认 → confirm，没有放置问题 → allow；
 * 预检整体以放置确认挑战拒绝 → confirm（运行时再确认，不算锁定）。其余失败（后端未就绪、命令不可用等）→ null，
 * 调用方沿用前端离线预估。不附确认票据，不会触发任何执行。
 */
export async function checkPlacementVerdict(projectId: string, target: PreflightTarget): Promise<PlacementEffect | null> {
  try {
    const report: unknown = await ipc.preflightCheck({ projectId, targets: [target] });
    if (!isPreflightReport(report)) return null;
    const issues = normalizeIssues(report.issues).filter(
      (issue) => issue.check === 'policy' && issue.driverId === target.driverId,
    );
    if (issues.some((issue) => issue.error.code === 'PLACEMENT_RULE_DENIED')) return 'deny';
    if (issues.some((issue) => issue.error.code === 'CONFIRMATION_REQUIRED')) return 'confirm';
    return 'allow';
  } catch (raw) {
    const error = toAppError(raw);
    if (placementChallenge(error)) return 'confirm';
    if (error.is('PLACEMENT_RULE_DENIED')) return 'deny';
    return null;
  }
}

/**
 * 节点配置抽屉的别名级放置核对（按需执行，不进画布 chunk）：别名级放置目标 → 后端预检目标（本机固定设备不带设备 ID，
 * 与快速直答的预检请求一致）后核对；离线预估与后端结论在「是否禁止」上不一致（需确认视为允许；离线未就绪不算）时
 * 以后端为准并按目标键计数上报（reportPlacementOverride）。返回后端结论；无法核对 → null。
 */
export async function verifyPlacement(
  projectId: string,
  target: { executable: string; cliModel: string | null; deviceId: string },
  key: string,
  offline: PlacementEffect | null,
): Promise<PlacementEffect | null> {
  const effect = await checkPlacementVerdict(projectId, {
    driverId: target.executable,
    modelId: target.cliModel,
    deviceId: target.deviceId === PLACEMENT_LOCAL_DEVICE ? null : target.deviceId,
  });
  if (effect !== null && offline !== null && (offline === 'deny') !== (effect === 'deny')) reportPlacementOverride(key);
  return effect;
}
