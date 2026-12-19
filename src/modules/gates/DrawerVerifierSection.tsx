/**
 * gates · 节点属性侧栏的「验证要求」小节（'workflow-drawer.section'）：原样渲染 drawer-sections/VerifierSection，
 * 只把宿主 ctx 映射为原有属性（活动项目 / 当前运行 / 运行中的任务卡），行为不变。
 * 只读运行态（readOnly 且有 runId，如运行中的内置执行节点）不渲染：该处没有任务卡，「验证要求」单选与「跳过验证」
 * 只会改动本地状态、并不生效，与只读约定不符；与「写入与隔离」小节一致。模板编辑态（readOnly 为 false）行为不变。
 */

import VerifierSection from '../../components/drawer-sections/VerifierSection';
import type { SlotExtensionProps } from '../../kernel/slotContexts';

export default function DrawerVerifierSection({ ctx }: SlotExtensionProps<'workflow-drawer.section'>) {
  if (ctx.readOnly && ctx.runId !== null) return null;
  return <VerifierSection projectId={ctx.projectId === '' ? null : ctx.projectId} runId={ctx.runId} card={ctx.card} />;
}
