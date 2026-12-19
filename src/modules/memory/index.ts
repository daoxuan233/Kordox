import { lazy } from 'react';
import { registerUiExtension } from '../../kernel/extensions';
import type { NodesModalTabContext, SettingsSectionContext } from '../../kernel/slotContexts';

/**
 * memory · 记忆模块。
 *
 * 功能扩展只在 enabledModules 含 'memory' 时出现：
 * - 'settings.section'：结构规则检查（ast-grep）来源——附带版本 / 主次版本号一致的外部安装（复述路径、版本与 SHA-256 后确认）。
 * - 'nodes-modal.tab'：「记忆」页签——候选三选一、失败捕获、已记住的条目与规则文件状态、同步到工作树、建议淘汰与一键淘汰。
 *
 * 降级提示（'memory.unassembled'）：后端已就绪（enabledModules 非空）但未装配记忆模块时，设置区只展示「记忆模块未装配」，
 * 不提供任何记忆功能入口；enabledModules 为空（未就绪 / 读取失败）时与其他模块一样完全不出现。
 */
export function register(): void {
  registerUiExtension<SettingsSectionContext>({
    id: 'memory.ast-grep',
    module: 'memory',
    slot: 'settings.section',
    order: 50,
    when: (ctx) => ctx.enabledModules.includes('memory'),
    Component: lazy(() => import('./MemorySettings')),
  });
  registerUiExtension<NodesModalTabContext>({
    id: 'memory.tab',
    module: 'memory',
    slot: 'nodes-modal.tab',
    order: 40,
    when: (ctx) => ctx.enabledModules.includes('memory'),
    Component: lazy(() => import('./MemoryTab')),
  });
  registerUiExtension<SettingsSectionContext>({
    id: 'memory.unassembled',
    module: 'memory',
    slot: 'settings.section',
    order: 50,
    when: (ctx) => ctx.enabledModules.length > 0 && !ctx.enabledModules.includes('memory'),
    Component: lazy(() => import('./MemoryUnassembled')),
  });
}
