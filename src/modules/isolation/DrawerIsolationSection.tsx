/**
 * isolation · 节点属性侧栏的「写入与隔离」小节（'workflow-drawer.section'）：原样渲染 drawer-sections/IsolationSection，
 * 只把宿主 ctx 映射为原有属性（节点补丁、模板级隔离默认值、直接写入选择）；只读时不提供切换回调，行为不变。
 */

import IsolationSection from '../../components/drawer-sections/IsolationSection';
import type { SlotExtensionProps } from '../../kernel/slotContexts';

export default function DrawerIsolationSection({ ctx }: SlotExtensionProps<'workflow-drawer.section'>) {
  if (ctx.readOnly && ctx.runId !== null) return null;
  return (
    <IsolationSection
      node={ctx.node}
      onChange={ctx.applyPatch}
      isolation={ctx.isolation}
      onIsolationChange={ctx.readOnly ? undefined : ctx.onIsolationChange}
      direct={ctx.direct}
      onDirectChange={ctx.readOnly ? undefined : ctx.onDirectChange}
    />
  );
}
