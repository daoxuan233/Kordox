/**
 * 侧栏底部 CLI 状态胶囊（FE-03 · prototype `.cli-pills`）：`agy` · `codex` · `Claude@mac-1`，
 * 以及（V1.1）自定义编排流程中绑定的其他已启用 CLI。
 *
 * - 数据：state/cliStatus.ts（cli_status + node_status 快照，`cli:status` / `node:status` 事件整表替换）；
 *   编排模板来自 state/workflows.ts（只读节点绑定，不加载编辑器）。
 * - 固定三项保持原有顺序与口径；动态胶囊只为「被用户自定义流程引用、且本机已启用」的其他 CLI 生成，
 *   悬停给出版本与所在设备。
 * - 点击任意胶囊打开设备与模型（ui.modal = 'nodes'）。
 */

import { useEffect, useMemo } from 'react';
import type { CliStatus, WorkflowTemplateSpec } from '../../ipc/types';
import { summarizeCliPills, useCliStatusStore, type CliPillTone } from '../../state/cliStatus';
import { useUiStore } from '../../state/ui';
import { useWorkflowsStore } from '../../state/workflows';

const DOT_CLASS: Readonly<Record<CliPillTone, string>> = {
  ok: 'ok',
  run: 'run pulse',
  warn: 'warn',
  err: 'err',
  idle: 'idle',
};

/** 固定胶囊已覆盖的 CLI（不重复生成动态胶囊）。 */
const FIXED_EXECUTABLES: ReadonlySet<string> = new Set(['agy', 'codex', 'claude', 'mac-bridge']);

export interface CliStatusBarProps {
  /** boot 已就绪：读取快照（事件由全局事件桥订阅）。 */
  enabled: boolean;
  /** boot 失败：胶囊显示「未连接」。 */
  offline?: boolean;
}

interface BarPill {
  id: string;
  label: string;
  tone: CliPillTone;
  stateLabel: string;
  detail: string;
  running: number;
}

function offlinePills(): BarPill[] {
  const detail = '未连接到桌面后端，无法读取 CLI 与节点状态。';
  return [
    { id: 'agy', label: 'agy', tone: 'idle', stateLabel: '未连接', detail, running: 0 },
    { id: 'codex', label: 'codex', tone: 'idle', stateLabel: '未连接', detail, running: 0 },
    { id: 'claude@mac-1', label: 'Claude@mac-1', tone: 'idle', stateLabel: '未连接', detail, running: 0 },
  ];
}

/** 自定义流程引用的其他 CLI → 设备集合（缺省设备 = 自动匹配）。 */
function referencedDrivers(workflows: readonly WorkflowTemplateSpec[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const workflow of workflows) {
    if (workflow.builtin) continue;
    for (const node of workflow.nodes) {
      const driverId = node.binding?.driverId;
      if (!driverId || FIXED_EXECUTABLES.has(driverId)) continue;
      const devices = out.get(driverId) ?? new Set<string>();
      devices.add(node.binding?.deviceId ?? '自动匹配设备');
      out.set(driverId, devices);
    }
  }
  return out;
}

/** 被自定义流程引用、且本机已启用的 CLI 胶囊。 */
export function workflowCliPills(
  cli: readonly CliStatus[] | null,
  workflows: readonly WorkflowTemplateSpec[],
): BarPill[] {
  if (!cli) return [];
  const pills: BarPill[] = [];
  for (const [driverId, devices] of referencedDrivers(workflows)) {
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

  useEffect(() => {
    if (!enabled) return;
    void load();
    void useWorkflowsStore.getState().load();
  }, [enabled, load]);

  // `cli:status` / `node:status` 由壳层全局事件桥（state/eventBridge.ts）订阅一次并整表替换 cliStatus store（FE-09）

  const pills = useMemo<BarPill[]>(
    () =>
      offline
        ? offlinePills()
        : [...summarizeCliPills(cli, nodes, { cli: cliError, nodes: nodesError }), ...workflowCliPills(cli, workflows)],
    [offline, cli, nodes, cliError, nodesError, workflows],
  );

  return (
    <div className="cli-pills" role="group" aria-label="CLI 与远端节点状态">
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
