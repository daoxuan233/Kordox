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
 */

import { ipc } from '../ipc/client';
import { toAppError } from '../ipc/errors';
import type {
  ExecutionMode,
  PreflightCheck,
  PreflightIssue,
  PreflightReport,
  PreflightReq,
  WriteIsolationMode,
} from '../ipc/types';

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
  /** 远端设备 ID（mac-bridge 节点的 bridgeNode）；本机目标为 null。 */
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

/** 执行一次预检；任何调用层面的失败都按「可以继续」处理（见文件头）。 */
export async function runPreflight(req: PreflightReq): Promise<PreflightOutcome> {
  try {
    const report: unknown = await ipc.preflightCheck(req);
    if (!isPreflightReport(report)) return { status: 'ready', report: null };
    const issues = normalizeIssues(report.issues);
    const normalized: PreflightReport = { ...report, issues, ready: report.ready && issues.length === 0 };
    if (normalized.ready || issues.length === 0) return { status: 'ready', report: normalized };
    return { status: 'blocked', report: normalized };
  } catch (error) {
    console.info(`[preflight] 预检不可用，继续发送：${toAppError(error).message}`);
    return { status: 'ready', report: null };
  }
}
