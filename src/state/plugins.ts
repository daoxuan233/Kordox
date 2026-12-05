/**
 * V1.2 · 可选扩展插件（外部传输插件）状态：plugin_list 的读取、归一化与优雅降级判定。
 *
 * 只由按需加载的 components/nodes/PluginsStatusPanel.tsx 引用（独立 chunk，不计入入口 JS，FA-13）。
 * 插件是可选的：未安装 / 加载失败都不阻塞本机 CLI，界面只给出温和提示，不以错误卡呈现；
 * plugin_list 本身读取失败（后端较旧、命令缺失等）时返回 null，面板不渲染任何内容。
 */

import { ipc } from '../ipc/client';
import type { PluginState, PluginStatusView } from '../ipc/types';
import { DEFAULT_REMOTE_TRANSPORT } from './remoteTransport';

export const PLUGIN_STATE_LABEL: Readonly<Record<PluginState, string>> = {
  loaded: '已加载',
  'not-installed': '未安装',
  failed: '加载失败',
};

/** 状态胶囊语气：加载失败只用提示色（warn），绝不用错误红框。 */
export const PLUGIN_STATE_TONE: Readonly<Record<PluginState, string>> = {
  loaded: 'ok',
  'not-installed': '',
  failed: 'warn',
};

/** 无远端插件时的固定提示（单测断言此文案）。 */
export const NO_REMOTE_PLUGIN_NOTE = '未安装可选远端插件，您仍可正常使用本机 CLI 与后续跨端设备连接';

export interface PluginsSummary {
  plugins: PluginStatusView[];
  /** 已加载的插件数。 */
  loaded: number;
  /** 没有任何已加载的远端插件，或缺省远端通道的插件未安装 → 显示温和的降级提示。 */
  degraded: boolean;
}

const STATES: readonly PluginState[] = ['loaded', 'failed', 'not-installed'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 防御性归一化：丢弃缺少 id 的条目；未知状态按「加载失败」处理；缺失数组字段按空数组处理。 */
export function normalizePlugins(raw: unknown): PluginStatusView[] {
  if (!Array.isArray(raw)) return [];
  const out: PluginStatusView[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id === '') continue;
    const state = STATES.includes(item.state as PluginState) ? (item.state as PluginState) : 'failed';
    const caps = isRecord(item.capabilities) ? item.capabilities : {};
    out.push({
      id: item.id,
      name: typeof item.name === 'string' && item.name.trim() !== '' ? item.name : item.id,
      state,
      transports: Array.isArray(item.transports) ? item.transports.filter((id): id is string => typeof id === 'string') : [],
      capabilities: {
        invoke: caps.invoke === true,
        abort: caps.abort === true,
        remoteTasks: Array.isArray(caps.remoteTasks)
          ? caps.remoteTasks.filter((task): task is string => typeof task === 'string')
          : [],
      },
      detail: typeof item.detail === 'string' && item.detail.trim() !== '' ? item.detail : null,
    });
  }
  return out;
}

/** 是否承载缺省远端通道（迁移期的远端桥接）。 */
export function isDefaultRemotePlugin(plugin: Pick<PluginStatusView, 'id' | 'transports'>): boolean {
  return plugin.id === DEFAULT_REMOTE_TRANSPORT || plugin.transports.includes(DEFAULT_REMOTE_TRANSPORT);
}

export function summarizePlugins(raw: unknown): PluginsSummary {
  const plugins = normalizePlugins(raw);
  const loaded = plugins.filter(({ state }) => state === 'loaded').length;
  const defaultMissing = plugins.some((plugin) => isDefaultRemotePlugin(plugin) && plugin.state === 'not-installed');
  return { plugins, loaded, degraded: loaded === 0 || defaultMissing };
}

/** 界面名称：缺省远端通道统一称「远端桥接」，其余使用插件自报的名称。 */
export function pluginLabel(plugin: Pick<PluginStatusView, 'id' | 'name' | 'transports'>): string {
  return isDefaultRemotePlugin(plugin) ? '远端桥接' : plugin.name;
}

/** 读取插件状态；任何失败（含命令缺失的同步抛错）都返回 null，交由调用方静默降级。 */
export function loadPlugins(): Promise<PluginsSummary | null> {
  return Promise.resolve()
    .then(() => ipc.pluginList())
    .then(summarizePlugins, () => null);
}
