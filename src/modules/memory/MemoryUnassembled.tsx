/**
 * memory · 降级提示（'settings.section'）：后端已就绪但未装配记忆模块时展示「记忆模块未装配」。
 * 只读说明，不发起任何 IPC，也不提供任何记忆功能入口。
 */

import { useId } from 'react';

export const MEMORY_UNASSEMBLED_COPY = '记忆模块未装配';

export default function MemoryUnassembled() {
  const titleId = useId();
  return (
    <section className="np-section" aria-labelledby={titleId} data-testid="memory-unassembled">
      <div className="np-section-head">
        <h3 id={titleId}>记忆</h3>
      </div>
      <p className="np-hint" role="status">
        {MEMORY_UNASSEMBLED_COPY}：当前版本未包含记忆功能，候选经验、规则同步与结构规则检查设置均不可用。
      </p>
    </section>
  );
}
