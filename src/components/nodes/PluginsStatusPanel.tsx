/**
 * NodesModal ·「设备状态」页 · 可选扩展插件（V1.2 · 外部传输插件状态）。
 *
 * 由 ComputePoolTab 以 React.lazy 按需加载（独立 chunk，不计入入口 JS，FA-13）。
 * - 打开时读取一次插件状态（state/plugins.ts → client.ts）；读取失败时不渲染任何内容（不阻塞、不报错卡）。
 * - 逐个插件显示「已加载 / 未安装 / 加载失败」；没有任何已加载的远端插件、或缺省远端通道未安装时，
 *   以普通提示说明本机 CLI 照常可用——这是可选能力的缺省状态，不是错误。
 * - 颜色只来自 token（nodes.css / layout.css 既有的 pill-badge 语气类，FA-01）。
 */

import { useEffect, useId, useState } from 'react';
import { Puzzle } from 'lucide-react';
import { Icon } from '../Icon';
import {
  NO_REMOTE_PLUGIN_NOTE,
  PLUGIN_STATE_LABEL,
  PLUGIN_STATE_TONE,
  loadPlugins,
  pluginLabel,
  type PluginsSummary,
} from '../../state/plugins';
import { DevSub } from './format';

export function PluginsStatusPanel() {
  const [summary, setSummary] = useState<PluginsSummary | null>(null);
  const titleId = useId();

  useEffect(() => {
    let alive = true;
    void loadPlugins().then((next) => {
      if (alive) setSummary(next);
    });
    return () => {
      alive = false;
    };
  }, []);

  if (summary === null) return null;
  const { plugins, loaded, degraded } = summary;

  return (
    <section
      className="np-section"
      aria-labelledby={titleId}
      data-plugins={degraded ? 'degraded' : 'ready'}
    >
      <div className="np-section-head">
        <h3 id={titleId}>
          <Icon icon={Puzzle} size="xs" />
          可选扩展插件
          <DevSub>外部传输插件 · 按需安装</DevSub>
        </h3>
        <span className={`pill-badge ${loaded > 0 ? 'ok' : ''}`.trim()}>
          已加载 {loaded} / {plugins.length}
        </span>
      </div>
      {degraded && (
        <p className="np-note" data-plugins-note="degraded">
          {NO_REMOTE_PLUGIN_NOTE}
        </p>
      )}
      {plugins.length > 0 && (
        <div className="table-wrap">
          <table className="clean-table np-table" aria-label="可选扩展插件状态">
            <thead>
              <tr>
                <th scope="col">插件</th>
                <th scope="col">状态</th>
                <th scope="col">说明</th>
              </tr>
            </thead>
            <tbody>
              {plugins.map((plugin) => (
                <tr key={plugin.id} data-plugin={plugin.id} data-plugin-state={plugin.state}>
                  <th scope="row">
                    <span className="node-name">{pluginLabel(plugin)}</span>
                  </th>
                  <td>
                    <span className={`pill-badge ${PLUGIN_STATE_TONE[plugin.state]}`.trim()}>
                      {PLUGIN_STATE_LABEL[plugin.state]}
                    </span>
                  </td>
                  <td className="np-detail-cell">
                    {plugin.state === 'loaded'
                      ? '可用于远端任务'
                      : plugin.state === 'not-installed'
                        ? '未安装，不影响本机 CLI'
                        : '暂不可用，不影响本机 CLI'}
                    {plugin.state === 'failed' && plugin.detail && <span className="np-detail">{plugin.detail}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
