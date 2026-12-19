// 十四个交互屏的路由表（M4-M01 追加赛马战绩与记忆沉淀）：每屏一个 lazy() 懒块（Vite 按动态 import() 分包，入口只含应用壳）。
// 只用 Preact 与 React 19 的交集 API：屏模块以具名导出提供组件，loader 统一包装为 { default: 组件 }。

import type { RouteId } from '../../app/router';
import { lazy, type FunctionComponent } from '../../ui/runtime';

export const SCREENS: Readonly<Record<RouteId, FunctionComponent>> = {
  today: lazy(() => import('./M0Today').then((module) => ({ default: module.M0Today }))),
  compose: lazy(() => import('./MCComposer').then((module) => ({ default: module.MCComposer }))),
  pair: lazy(() => import('./M1Pair').then((module) => ({ default: module.M1Pair }))),
  inbox: lazy(() => import('./M2Inbox').then((module) => ({ default: module.M2Inbox }))),
  decision: lazy(() => import('./M3Decision').then((module) => ({ default: module.M3Decision }))),
  budget: lazy(() => import('./M4Fuse').then((module) => ({ default: module.M4Fuse }))),
  boundary: lazy(() => import('./M5RedLine').then((module) => ({ default: module.M5RedLine }))),
  diff: lazy(() => import('./M6Diff').then((module) => ({ default: module.M6Diff }))),
  sign: lazy(() => import('./M7Sign').then((module) => ({ default: module.M7Sign }))),
  evidence: lazy(() => import('./M8Evidence').then((module) => ({ default: module.M8Evidence }))),
  resume: lazy(() => import('./M9Resume').then((module) => ({ default: module.M9Resume }))),
  settings: lazy(() => import('./M10Settings').then((module) => ({ default: module.M10Settings }))),
  race: lazy(() => import('./M11Race').then((module) => ({ default: module.M11Race }))),
  memory: lazy(() => import('./M12Memory').then((module) => ({ default: module.M12Memory }))),
};
