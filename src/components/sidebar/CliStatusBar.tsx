/**
 * 侧栏底部 CLI 状态胶囊（FE-03 · prototype `.cli-pills`）：本机工具胶囊（LOCAL_PILL_EXECUTABLES：agy · codex）
 * + 按工具汇总的远端算力池胶囊（remotePills：`<工具>@remote`，如「Claude · 远端」），
 * 以及（V1.1）自定义编排流程中绑定的其他已启用 CLI。
 *
 * - 数据：state/cliStatus.ts（cli_status + node_status 快照，`cli:status` / `node:status` 事件整表替换）；
 *   编排模板来自 state/workflows.ts（只读节点绑定，不加载编辑器）。
 * - 固定胶囊（summarizeCliPills）保持原有顺序与口径：远端胶囊按 node_status 中任意非本机传输的节点动态生成，
 *   不绑定任何传输插件或节点 ID；动态胶囊只为「被用户自定义流程引用、且本机已启用」的其他 CLI 生成，
 *   悬停给出版本与所在设备。
 * - 点击任意胶囊打开设备与模型（ui.modal = 'nodes'）。
 */

import { useEffect, useMemo } from 'react';
import type { CliStatus, NodeStatus, WorkflowTemplateSpec } from '../../ipc/types';
import { useAliasesStore } from '../../state/aliases';
import {
  LOCAL_PILL_EXECUTABLES,
  configuredRemoteAgents,
  isRemoteNode,
  remoteAgents,
  summarizeCliPills,
  useCliStatusStore,
  type CliPill,
  type CliPillTone,
} from '../../state/cliStatus';
import { useUiStore } from '../../state/ui';
import { useWorkflowsStore } from '../../state/workflows';
import { preloadNodesModal } from '../layout/NodesModalSlot';

const DOT_CLASS: Readonly<Record<CliPillTone, string>> = {
  ok: 'ok',
  run: 'run pulse',
  warn: 'warn',
  err: 'err',
  idle: 'idle',
};

/**
 * 固定胶囊已覆盖的 CLI（不重复生成动态胶囊）：本机固定胶囊、远端算力池胶囊对应的工具，
 * 以及远端节点所用传输在 cli_status 中的通道行（传输状态已并入远端胶囊的悬停说明）。
 */
export function fixedPillExecutables(nodes: readonly NodeStatus[] | null | undefined): ReadonlySet<string> {
  const covered = new Set<string>([...LOCAL_PILL_EXECUTABLES, ...remoteAgents(nodes)]);
  for (const node of nodes ?? []) if (isRemoteNode(node)) covered.add(node.runner);
  return covered;
}

export interface CliStatusBarProps {
  /** boot 已就绪：读取快照（事件由全局事件桥订阅）。 */
  enabled: boolean;
  /** boot 失败：胶囊显示「未连接」。 */
  offline?: boolean;
}

/** boot 失败：本机固定胶囊位一律显示「未连接」（没有节点快照与配置可推导，不显示远端占位，M1-F05 · m3）。 */
function offlinePills(): CliPill[] {
  const detail = '未连接到桌面后端，无法读取 CLI 与节点状态。';
  return summarizeCliPills(null, null).map(
    (pill): CliPill => ({ ...pill, tone: 'idle', stateLabel: '未连接', detail, running: 0 }),
  );
}

/** 自定义流程引用的其他 CLI → 设备集合（缺省设备 = 自动匹配）。 */
function referencedDrivers(
  workflows: readonly WorkflowTemplateSpec[],
  covered: ReadonlySet<string>,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const workflow of workflows) {
    if (workflow.builtin) continue;
    for (const node of workflow.nodes) {
      const driverId = node.binding?.driverId;
      if (!driverId || covered.has(driverId)) continue;
      const devices = out.get(driverId) ?? new Set<string>();
      devices.add(node.binding?.deviceId ?? '自动匹配设备');
      out.set(driverId, devices);
    }
  }
  return out;
}

/** 被自定义流程引用、且本机已启用的 CLI 胶囊（固定胶囊已覆盖的工具与传输通道除外）。 */
export function workflowCliPills(
  cli: readonly CliStatus[] | null,
  workflows: readonly WorkflowTemplateSpec[],
  nodes: readonly NodeStatus[] | null = null,
): CliPill[] {
  if (!cli) return [];
  const pills: CliPill[] = [];
  for (const [driverId, devices] of referencedDrivers(workflows, fixedPillExecutables(nodes))) {
    const entry = cli.find((item) => item.executable === driverId);
    if (!entry || !entry.localEnabled) continue;
    const running = Math.max(0, entry.runningSpans);
    const tone: CliPillTone =
      entry.state === 'ready' ? (running > 0 ? 'run' : 'ok') : entry.state === 'unknown' ? 'idle' : 'err';
    const stateLabel = tone === 'run' ? `运行 ${running}` : tone === 'ok' ? '就绪' : tone === 'idle' ? '未探测' : '需设置';
    pills.push({
      id: `workflow:${driverId}`,
      label: entry.display,
      tone,
      stateLabel,
      running,
      detail: [
        `${entry.display}（自定义流程中使用）`,
        `版本：${entry.version ?? '—'}`,
        `设备：${[...devices].join('、')}`,
      ].join('\n'),
    });
  }
  return pills;
}

export function CliStatusBar({ enabled, offline = false }: CliStatusBarProps) {
  const load = useCliStatusStore((state) => state.load);
  const cli = useCliStatusStore((state) => state.cli);
  const nodes = useCliStatusStore((state) => state.nodes);
  const cliError = useCliStatusStore((state) => state.cliError);
  const nodesError = useCliStatusStore((state) => state.nodesError);
  const workflows = useWorkflowsStore((state) => state.workflows);
  const openModal = useUiStore((state) => state.openModal);
  // M1-F05（m3）：远端节点尚未上报工具时，按已读取的别名配置（默认落在远端设备上的角色）保留远端胶囊位；
  // 配置尚未读取或没有远端角色时不显示远端占位（不以固定厂商名占位，也不为此额外发起读取）
  const aliasSnapshot = useAliasesStore((state) => state.snapshot);
  const configuredRemote = useMemo(() => configuredRemoteAgents(aliasSnapshot), [aliasSnapshot]);

  useEffect(() => {
    if (!enabled) return;
    void load();
    void useWorkflowsStore.getState().load();
  }, [enabled, load]);

  // `cli:status` / `node:status` 由壳层全局事件桥（state/eventBridge.ts）订阅一次并整表替换 cliStatus store（FE-09）

  const pills = useMemo<CliPill[]>(
    () =>
      offline
        ? offlinePills()
        : [
            ...summarizeCliPills(cli, nodes, { cli: cliError, nodes: nodesError }, configuredRemote),
            ...workflowCliPills(cli, workflows, nodes),
          ],
    [offline, cli, nodes, cliError, nodesError, workflows, configuredRemote],
  );

  return (
    <div
      className="cli-pills"
      role="group"
      aria-label="CLI 与远端节点状态"
      // M1-F01：NodesModal 是独立 chunk；指针移入胶囊区或任一胶囊获得焦点即预取（onFocus 冒泡自子按钮）
      onPointerEnter={preloadNodesModal}
      onFocus={preloadNodesModal}
    >
      {pills.map((pill) => (
        <button
          key={pill.id}
          type="button"
          className={`cli-p tone-${pill.tone}`}
          data-pill={pill.id}
          data-tone={pill.tone}
          aria-haspopup="dialog"
          aria-label={`${pill.label}：${pill.stateLabel}。打开算力池`}
          title={`${pill.detail}\n\n点击打开算力池`}
          onClick={() => openModal('nodes')}
        >
          <span className={`dot ${DOT_CLASS[pill.tone]}`} aria-hidden="true" />
          <span className="cli-p-name">{pill.label}</span>
          {pill.running > 0 && <span className="cli-p-count">{pill.running}</span>}
        </button>
      ))}
    </div>
  );
}
