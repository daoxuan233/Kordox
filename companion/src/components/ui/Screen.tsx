// 屏容器：data-screen 标出路由 ID（语义化 slug，不含屏编号），可选返回链接。

import type { RouteId } from '../../app/router';
import type { ComponentChildren } from '../../ui/runtime';
import { BackLink } from './RouteLink';

export function Screen({
  id,
  back,
  children,
}: {
  readonly id: RouteId;
  readonly back?: RouteId;
  readonly children: ComponentChildren;
}) {
  return (
    <section class="screen" data-screen={id}>
      {back && <BackLink to={back} />}
      {children}
    </section>
  );
}
