/**
 * 放置规则确认面板（统一 ConfirmGate · M1-F04-A · placement_confirm）的共享懒加载入口。
 *
 * 面板本体在独立 chunk（./PlacementConfirmPanel），只在收到放置挑战时加载、不进入口 JS（AD-20）；Composer 与
 * SpanRemedies（补救动作「一键复检」）共用这一处 React.lazy，入口内不再重复动态导入包装。
 */

import { lazy } from 'react';

export const PlacementConfirmPanel = lazy(() => import('./PlacementConfirmPanel'));
