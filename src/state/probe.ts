/**
 * 算力池探针（FE-07 · NodesModal 算力池页 / 初始化向导；V1.2 M0-F04 · 中立传输；M1-F04-A · 放置确认）。
 *
 * - 探针清单（双重过滤）：本机锁定的 CLI（放置规则禁止或后端禁用）不进入任何 live 探针清单
 *   （liveProbeTargets / sanitizeProbeExecutables）；lockedExecutables 供确认面板列出「不在范围」。
 * - 探针（useProbeStore）：「一键复检」= cli_probe({ live: false })，免确认；live 探针只能经 probeLive(scope, executables)
 *   发起——调用方（LiveProbeConfirm）必须先取得用户的显式二次确认；scope = 'local' 永不包含远端传输。
 *   探测完成后强制重读 cli_status + node_status（后端同时会推 `cli:status` / `node:status`，两者幂等）。
 * - 只被懒加载的算力池 / 初始化向导使用：从 state/nodes.ts（入口常驻）拆出，入口不再携带探针 store 与其放置确认封装
 *   （AD-20 体积预算）；state/nodes.ts 原样转出这些名字，旧引用路径不变。
 */

import { create } from 'zustand';
import { ipc } from '../ipc/client';
import type { AppError } from '../ipc/errors';
import type { CliProbeReq, CliProbeResult, CliStatus, ExecutableView, NodeStatus, RunnerView } from '../ipc/types';
import { useAliasesStore } from './aliases';
import { useCliStatusStore } from './cliStatus';
import { buildLocalExecutorRows, isLocallyLocked, remoteTransportIds, type LocalAccess } from './nodes';
import { readPlacementScope, watchPlacementScope } from './orchestration';
import { readLocalPlacementResolver } from './policy';
import { isPlacementOpen, placementOwner, sendWithPlacement, type PlacementConfirmState } from './preflight';

/* ═══════════════════════ 探针清单（双重过滤） ═══════════════════════ */

export type LiveProbeScope = 'local' | 'remote';

/**
 * 去掉一切本机锁定的 CLI（放置规则禁止或后端禁用），去重并保持顺序。远端传输不受本机放置规则约束，
 * 但同样要求后端未禁用（localEnabled !== false）。
 */
export function sanitizeProbeExecutables(
  list: readonly string[],
  cli: readonly CliStatus[] | null,
  executables: readonly ExecutableView[] | null,
  access: LocalAccess | null = null,
  runners: readonly RunnerView[] | null = null,
  nodes: readonly Pick<NodeStatus, 'runner'>[] | null = null,
): string[] {
  const transports = remoteTransportIds(runners, nodes);
  const out: string[] = [];
  for (const id of list) {
    if (typeof id !== 'string' || id === '' || out.includes(id)) continue;
    const status = cli?.find((item) => item.executable === id) ?? null;
    const config = executables?.find((item) => item.id === id) ?? null;
    const policy = transports.has(id) || access === null ? null : access(id);
    if (isLocallyLocked(status, config, policy)) continue;
    if (config && !config.enabled) continue;
    out.push(id);
  }
  return out;
}

/**
 * live 探针目标：local = 已启用、未锁定且 cli_status 已报告的本机 CLI；
 * remote = local + 已启用（或未配置启用态）且 cli_status 已报告的远端传输。
 * `nodes`（M1-F01 R1 m3）：节点上报的 runner 同样视为远端通道，与算力池的本机执行器行同一口径，
 * 避免别名快照尚未声明的自定义通道被当成本机 CLI 列入本机实测。
 */
export function liveProbeTargets(
  scope: LiveProbeScope,
  cli: readonly CliStatus[] | null,
  executables: readonly ExecutableView[] | null,
  runners: readonly RunnerView[] | null = null,
  access: LocalAccess | null = null,
  nodes: readonly Pick<NodeStatus, 'runner'>[] | null = null,
): string[] {
  const targets = buildLocalExecutorRows(cli, executables, access, runners, nodes)
    .filter((row) => row.enabled && !row.locked && row.status !== null)
    .map((row) => row.id);
  if (scope === 'remote') {
    for (const id of remoteTransportIds(runners, nodes)) {
      const runner = runners?.find((item) => item.id === id) ?? null;
      const status = cli?.find((item) => item.executable === id) ?? null;
      if (status !== null && (runner?.enabled ?? null) !== false) targets.push(id);
    }
  }
  return sanitizeProbeExecutables(targets, cli, executables, access, runners, nodes);
}

/** 本机锁定（且配置启用）的 CLI：确认面板中列为「不在范围」（节点上报的远端通道不计入，见 liveProbeTargets）。 */
export function lockedExecutables(
  cli: readonly CliStatus[] | null,
  executables: readonly ExecutableView[] | null,
  access: LocalAccess | null = null,
  runners: readonly RunnerView[] | null = null,
  nodes: readonly Pick<NodeStatus, 'runner'>[] | null = null,
): string[] {
  return buildLocalExecutorRows(cli, executables, access, runners, nodes)
    .filter((row) => row.locked && row.enabled)
    .map((row) => row.id);
}

/* ═══════════════════════ 探针 store ═══════════════════════ */

export type ProbeMode = 'passive' | 'live-local' | 'live-remote';

export const PROBE_MODE_LABEL: Readonly<Record<ProbeMode, string>> = {
  passive: '免费体检',
  'live-local': '实测连通 · 仅本机',
  'live-remote': '实测连通 · 含远端设备',
};

export interface ProbeRun {
  mode: ProbeMode;
  request: CliProbeReq;
  results: CliProbeResult[];
  startedAt: number;
  /** 前端测得的往返耗时（含 IPC）。 */
  elapsedMs: number;
}

export interface ProbeSnapshot {
  running: ProbeMode | null;
  last: ProbeRun | null;
  error: AppError | null;
  errorMode: ProbeMode | null;
  /**
   * 放置规则要求确认（cli_probe 整体以 CONFIRMATION_REQUIRED · placement_confirm 拒绝，M1-F04-A）：首发请求已冻结，
   * confirm() 只用冻结副本附服务端 confirm 重发；mode / executables 为发起时的探测方式与工具清单（只用于展示）。
   * 待处理期间（isPlacementOpen）拒绝发起新的探测，避免覆盖挂起的挑战；作用域（项目 / 会话 / 运行）切换即失效。
   */
  placement: (PlacementConfirmState & { mode: ProbeMode; executables: readonly string[] }) | null;
}

export interface ProbeActions {
  /** 一键复检：cli_probe({ live: false })，免确认。返回是否成功发起并完成。 */
  probePassive(): Promise<boolean>;
  /**
   * live 探针：调用方必须已取得用户的显式二次确认。executables 会再次经 sanitizeProbeExecutables 过滤
   * （本机锁定的工具一律剔除），scope = 'local' 时剔除远端传输；过滤后为空则不发起任何调用。
   */
  probeLive(scope: LiveProbeScope, executables: readonly string[]): Promise<boolean>;
}

export type ProbeStore = ProbeSnapshot & ProbeActions;

const PROBE_INITIAL: ProbeSnapshot = { running: null, last: null, error: null, errorMode: null, placement: null };

function monotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

/** placement 槽位的所有权（纯标注，同样无模块级副作用）：重置后在途 / 挂起的旧流程不再写入。 */
const placementSlot = /*#__PURE__*/ placementOwner();

/**
 * 探测代次（M03，纯标注）：每次发起探测登记一次，重置（初始化向导关闭等）时作废。已作废的旧探测迟到时既不写结果，
 * 也不清除 running / 写错误——不会覆盖重置后新发起的探测（例如向导关闭后算力池立即发起的探测）。
 */
const probeRuns = /*#__PURE__*/ placementOwner();

// 纯标注：创建 store 无模块级副作用，state/nodes.ts（入口常驻）的转出不会把本模块拉回入口 chunk（AD-20）
export const useProbeStore = /*#__PURE__*/ create<ProbeStore>((set, get) => {
  async function run(mode: ProbeMode, request: CliProbeReq): Promise<boolean> {
    // 挂起的放置确认（含确认在途）未处理前不发起新的探测：重新探测不得覆盖待确认的挑战（放弃或失效后才可再探测）
    if (get().running !== null || isPlacementOpen(get().placement)) return false;
    const current = probeRuns.claim();
    set({ running: mode, error: null, errorMode: null, placement: null });
    const executables = request.executables ?? [];
    const startedAt = Date.now();
    const t0 = monotonicNow();
    const finish = (results: CliProbeResult[] | null | undefined): void => {
      if (!current()) return;
      set({
        running: null,
        error: null,
        errorMode: null,
        last: {
          mode,
          request,
          results: Array.isArray(results) ? results : [],
          startedAt,
          elapsedMs: Math.max(0, Math.round(monotonicNow() - t0)),
        },
      });
      // 探测更新了 lastProbeAt / 状态：重读快照（与 cli:status / node:status 事件幂等）
      void useCliStatusStore.getState().load({ force: true });
    };
    // send 同步抛错（测试替身未提供命令等）同样由 sendWithPlacement 的 try 接住，按失败呈现
    // 作用域 = 当前项目 / 会话 / 运行（与其他三个入口一致），首发前即登记并监听；槽位所有权随首发 claim
    const first = await sendWithPlacement(request, {
      send: (req) => ipc.cliProbe(req),
      scope: readPlacementScope,
      watch: watchPlacementScope,
      owner: placementSlot,
      publish: (state) => set({ placement: state ? { ...state, mode, executables } : null }),
      onSent: finish,
      onFailed: (error) => {
        if (current()) set({ error, errorMode: mode });
      },
    });
    // 本次探测已被重置作废（向导关闭等）：迟到的首发结果静默丢弃，不覆盖新探测的 running / 结果 / 错误
    if (!current()) return false;
    if (first.kind === 'sent') {
      finish(first.value);
      return true;
    }
    // 放置规则要求确认：不是探测失败（不写错误卡片），挑战已挂到 placement，由算力池 / 初始化向导的统一确认面板展示，
    // 确认后只用冻结副本附服务端 confirm 重发
    set(first.kind === 'failed' ? { running: null, error: first.error, errorMode: mode } : { running: null });
    return false;
  }

  return {
    ...PROBE_INITIAL,

    probePassive: () => run('passive', { live: false }),

    probeLive: (scope, executables) => {
      const { cli, nodes } = useCliStatusStore.getState();
      const snapshot = useAliasesStore.getState().snapshot;
      const runners = snapshot?.runners ?? null;
      let list = sanitizeProbeExecutables(
        executables,
        cli,
        snapshot?.executables ?? null,
        readLocalPlacementResolver(),
        runners,
        nodes,
      );
      if (scope === 'local') {
        const transports = remoteTransportIds(runners, nodes);
        list = list.filter((id) => !transports.has(id));
      }
      if (list.length === 0) return Promise.resolve(false);
      return run(scope === 'local' ? 'live-local' : 'live-remote', { live: true, executables: list });
    },
  };
});

/** 测试隔离。 */
export function resetProbeStore(): void {
  placementSlot.revoke();
  probeRuns.revoke();
  useProbeStore.setState(PROBE_INITIAL);
}
