/**
 * 参数舱（M2-FE-05 · prototype `.param-bay`）：Model / Effort / Runner（中控）或 Mode（Auto 托管 / 手动锁定 / 角色默认）。
 * 值来自 canvasModel.bayFromRun（= run.route）或 bayFromDefaults（= roles.*.default + routePins）；缺失显示「未记录」。
 */

import { BAY_MODE_LABEL, runnerLabel, type RoleBay } from './canvasModel';

export function ParamBay({ bay }: { bay: RoleBay }) {
  const third = bay.role === 'controller' ? 'Runner' : 'Mode';
  if (bay.status !== 'ready') {
    const text = bay.status === 'loading' ? '读取中…' : '未记录';
    return (
      <dl className="param-bay" data-bay-status={bay.status}>
        {['Model', 'Effort', third].map((k) => (
          <div key={k} className="pb-cell">
            <dt>{k}</dt>
            <dd className="unrecorded">{text}</dd>
          </div>
        ))}
      </dl>
    );
  }
  const modeText = bay.mode ? BAY_MODE_LABEL[bay.mode] : '未记录';
  const modeTitle =
    bay.mode === 'auto'
      ? bay.source === 'run'
        ? 'Auto 托管：本次运行按中控分级档位路由'
        : 'Auto 托管：实际档位在编排启动时按分级决定，此处为角色默认值'
      : bay.mode === 'pin'
        ? '手动锁定：该角色总是取 routePins 中的锁定值'
        : undefined;
  return (
    <dl className="param-bay" data-bay-status="ready" data-bay-source={bay.source}>
      <div className="pb-cell">
        <dt>Model</dt>
        <dd data-field="alias" title={bay.aliasTitle ?? undefined}>
          {bay.alias}
        </dd>
      </div>
      <div className="pb-cell">
        <dt>Effort</dt>
        <dd data-field="effort">{bay.effort}</dd>
      </div>
      <div className="pb-cell">
        <dt>{third}</dt>
        {bay.role === 'controller' ? (
          <dd data-field="runner" className="is-auto" title={`路由：${modeText}`}>
            {runnerLabel(bay.runner)}
          </dd>
        ) : (
          <dd data-field="mode" className={`is-${bay.mode ?? 'default'}`} title={modeTitle}>
            {modeText}
          </dd>
        )}
      </div>
    </dl>
  );
}
