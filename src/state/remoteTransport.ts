/**
 * V1.2 · 中立远端任务命令（remote_*）的传输 ID 选择。
 *
 * 远端任务由外部传输插件承载；span / 节点的 `runner` 就是其传输 ID（bindings/RunnerKind.ts）。
 * 没有可用信息时回落到迁移期的缺省远端通道，与后端 bridge_* 兼容命令的固定通道一致。
 * 本模块保持极小（入口 JS 预算 FA-13），插件状态展示逻辑见按需加载的 ./plugins.ts。
 */

/** 缺省远端通道（只用于请求参数，不出现在界面文案中）。 */
export const DEFAULT_REMOTE_TRANSPORT = 'mac-bridge';

/** span / 节点的 runner → 传输 ID；本机或缺失时回落缺省远端通道。 */
export function transportOf(runner: string | null | undefined): string {
  return runner && runner !== 'local' ? runner : DEFAULT_REMOTE_TRANSPORT;
}

/** 活跃远端通道：配置中第一个已启用的非本机 runner；没有则回落缺省远端通道。 */
export function activeRemoteTransport(
  runners: ReadonlyArray<{ id: string; enabled: boolean }> | null | undefined,
): string {
  return runners?.find((runner) => runner.enabled && runner.id !== 'local')?.id ?? DEFAULT_REMOTE_TRANSPORT;
}
