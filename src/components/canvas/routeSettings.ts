/**
 * 画布侧的路由设置写入（M2-FE-05 · §3.5「修改即 pin」· §1.7）：节点抽屉保存 pins、控制岛「恢复 Auto 托管」。
 *
 * - 唯一写入口：ipc.settingsUpdate({ routeMode, routePins })；落库结果经 Composer 的路由偏好 store
 *   （components/composer/orchComposerStore 的 applyRouteSettings —— 该 store 明确预留给画布同步）回写，
 *   Composer 的 pin 摘要芯片与评估条随之更新。src/state/** 中没有路由切片，画布不另起一份副本。
 * - 来源标记为 user：Composer 重新挂载时用 boot 时的旧 Settings 调用 hydrateRoute，不会覆盖用户刚保存的路由。
 * - NOT_IMPLEMENTED（后端未提供 settings_update）：只保存在本次会话（与 Composer 路由模式切换的处理一致）。
 */

import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import type { RouteMode, RoutePins, Settings } from '../../ipc/types';
import { useOrchComposerStore } from '../composer/orchComposerStore';

export type RouteSaveResult = { ok: true; localOnly: boolean } | { ok: false; error: AppError };

function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

function isPinsObject(value: unknown): value is RoutePins {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function commitRoute(routeMode: RouteMode, routePins: RoutePins): void {
  useOrchComposerStore.getState().applyRouteSettings({ routeMode, routePins });
  useOrchComposerStore.setState({ routeSource: 'user' });
}

export async function saveRouteSettings(req: { routeMode: RouteMode; routePins: RoutePins }): Promise<RouteSaveResult> {
  try {
    const saved: Settings | undefined = await attempt(() =>
      ipc.settingsUpdate({ routeMode: req.routeMode, routePins: req.routePins }),
    );
    // 以落库结果为准；返回形状缺字段（M1 形状 / 测试替身）时沿用请求值
    const savedMode: unknown = saved?.routeMode;
    const savedPins: unknown = saved?.routePins;
    const routeMode: RouteMode = savedMode === 'auto' || savedMode === 'manual' ? savedMode : req.routeMode;
    const routePins = isPinsObject(savedPins) ? savedPins : req.routePins;
    commitRoute(routeMode, routePins);
    return { ok: true, localOnly: false };
  } catch (error) {
    const appError = toAppError(error);
    if (appError.is('NOT_IMPLEMENTED')) {
      commitRoute(req.routeMode, req.routePins);
      console.info(`[canvas] settings_update 尚未实现，路由仅保存在本次会话：${appError.message}`);
      return { ok: true, localOnly: true };
    }
    return { ok: false, error: appError };
  }
}
