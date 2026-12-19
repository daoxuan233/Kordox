/**
 * M1-F05 · 已启用后端模块（模块在位判定的唯一数据源；M1-W4-UD-02 = A）。
 *
 * - 启动时（壳层顶栏在 boot 就绪后调用 loadKernelModules）经既有 `exe_caps_list` 读取一次 `enabledModules`
 *   （drivers / isolation / gates / context / smdp 等，按后端实际编译特性生成）并缓存，各插槽宿主据此注入 ctx。
 * - 失败即「缺席」（fail-closed）：读取失败、响应形状不符或尚未读取时 enabledModules 为空数组，所有依赖模块在位的
 *   扩展都不出现；不新增 IPC、不读取其他载体。
 * - 引用稳定：内容不变时保持同一数组引用，宿主据此构造的 ctx 不会无谓换新。
 */

import { create } from 'zustand';
import { ipc } from '../ipc/client';

export type KernelModulesStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface KernelModulesState {
  status: KernelModulesStatus;
  /** 已启用模块 ID（去空白、去重、保持后端顺序；冻结数组）。 */
  enabledModules: readonly string[];
}

const NO_MODULES: readonly string[] = Object.freeze([]);

function initialState(): KernelModulesState {
  return { status: 'idle', enabledModules: NO_MODULES };
}

export const useKernelModulesStore = create<KernelModulesState>()(() => initialState());

/** 规整后端返回的模块列表：只取非空字符串，去首尾空白、去重，保持顺序；非数组视为空。 */
export function normalizeEnabledModules(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return NO_MODULES;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (id !== '' && !out.includes(id)) out.push(id);
  }
  return out.length === 0 ? NO_MODULES : Object.freeze(out);
}

function sameModules(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** 写入已启用模块（内容未变时保留原引用）。 */
function settle(status: KernelModulesStatus, modules: readonly string[]): void {
  const current = useKernelModulesStore.getState().enabledModules;
  useKernelModulesStore.setState({ status, enabledModules: sameModules(current, modules) ? current : modules });
}

let inflight: Promise<void> | null = null;

/**
 * 读取一次已启用模块（幂等：已就绪或读取中时直接返回；`force` 时重新读取）。
 * 任何失败都按「模块缺席」处理，不抛错。
 */
export function loadKernelModules(options: { force?: boolean } = {}): Promise<void> {
  const { status } = useKernelModulesStore.getState();
  if (inflight !== null) return inflight;
  if (!options.force && status === 'ready') return Promise.resolve();
  useKernelModulesStore.setState({ status: 'loading' });
  const run: Promise<void> = Promise.resolve()
    .then(() => ipc.exeCapsList())
    .then(
      (list) => settle('ready', normalizeEnabledModules((list as { enabledModules?: unknown } | null)?.enabledModules)),
      () => settle('error', NO_MODULES),
    )
    .finally(() => {
      if (inflight === run) inflight = null;
    });
  inflight = run;
  return run;
}

/** 宿主读取已启用模块（引用稳定）。 */
export function useEnabledModules(): readonly string[] {
  return useKernelModulesStore((state) => state.enabledModules);
}

/** 测试隔离：恢复初始状态（未读取、模块缺席）。 */
export function resetKernelModulesStore(): void {
  inflight = null;
  useKernelModulesStore.setState(initialState());
}
