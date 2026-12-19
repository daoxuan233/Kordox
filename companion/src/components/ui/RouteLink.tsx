// 语义化 hash 链接：保留 <a href="#/…"> 的可访问性，点击时经 go() 同步切换路由（不依赖 hashchange 到达时机）。

import { go, hrefFor, titleFor, type RouteId } from '../../app/router';
import type { ComponentChildren } from '../../ui/runtime';

export interface RouteLinkProps {
  readonly to: RouteId;
  readonly class?: string;
  readonly children: ComponentChildren;
  /** 跳转前的状态准备（如选定收件箱分段、待签对象）。 */
  readonly before?: () => void;
  readonly 'aria-label'?: string;
  readonly 'aria-current'?: 'page';
}

export function RouteLink({ to, class: className, children, before, ...aria }: RouteLinkProps) {
  return (
    <a
      href={hrefFor(to)}
      class={className ?? 'link-row'}
      {...aria}
      onClick={(event) => {
        event.preventDefault();
        before?.();
        go(to);
      }}
    >
      {children}
    </a>
  );
}

export function BackLink({ to }: { readonly to: RouteId }) {
  return (
    <RouteLink to={to} class="back-link">
      ← 返回{titleFor(to)}
    </RouteLink>
  );
}
