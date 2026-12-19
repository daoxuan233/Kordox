/**
 * smdp · 节点属性侧栏的「评审多样性」（独立性目标）小节（'workflow-drawer.section'）：原样渲染
 * drawer-sections/SmdpSection，只把宿主 ctx 映射为原有属性（模板级配置、同模板节点与别名快照）；只读时不提供修改回调。
 */

import SmdpSection from '../../components/drawer-sections/SmdpSection';
import type { SlotExtensionProps } from '../../kernel/slotContexts';

export default function DrawerSmdpSection({ ctx }: SlotExtensionProps<'workflow-drawer.section'>) {
  return (
    <SmdpSection
      smdp={ctx.smdpConfig}
      onSmdpChange={ctx.readOnly ? undefined : ctx.onSmdpChange}
      nodes={ctx.nodes}
      aliases={ctx.aliases}
    />
  );
}
