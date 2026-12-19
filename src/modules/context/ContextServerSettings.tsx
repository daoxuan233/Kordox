/**
 * context · 设置页签尾部的「上下文检索服务」小节（'settings.section'）。
 *
 * 执行席位可经本机的上下文检索服务按需分页读取任务资料与差异内容，而不必把全部内容放进提示词。开关与单次返回上限
 * 位于模型映射配置文件的上下文设置中（缺省开启、上限 64 KiB）；当前没有界面读写命令，本小节只读说明缺省值与修改方式，
 * 不新增任何后端命令。
 */

import { useId } from 'react';
import type { SlotExtensionProps } from '../../kernel/slotContexts';

/** 单次返回上限的缺省值（字节）：与后端上下文注入的上限一致。 */
export const CONTEXT_SERVER_MAX_RESPONSE_BYTES = 64 * 1024;

export default function ContextServerSettings({ ctx }: SlotExtensionProps<'settings.section'>) {
  const titleId = useId();
  return (
    <section
      className="np-section"
      aria-labelledby={titleId}
      data-testid="context-server-settings"
      data-readonly={ctx.readOnly ? 'true' : undefined}
    >
      <div className="np-section-head">
        <h3 id={titleId}>上下文检索服务</h3>
      </div>
      <p className="pol-warn">
        执行席位可通过本机的上下文检索服务按需分页读取任务资料与差异内容，而不必把全部内容放进提示词；服务只在本机运行，
        只能读取本次任务的资料。
      </p>
      <dl className="dd-facts">
        <div>
          <dt>默认状态</dt>
          <dd>开启</dd>
        </div>
        <div>
          <dt>单次返回上限</dt>
          <dd>{CONTEXT_SERVER_MAX_RESPONSE_BYTES / 1024} KiB</dd>
        </div>
      </dl>
      <p className="np-hint">如需关闭服务或调低上限，请在模型映射配置文件的上下文设置中修改，保存后到「模型映射」页重新加载即可生效。</p>
    </section>
  );
}
