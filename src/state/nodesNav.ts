/**
 * 「设备与模型」窗口的页签导航请求（V1.1）：发送前预检的修复按钮、初始化向导、算力池的策略提示条等
 * 需要直接打开某个页签（如「安全策略」）时，经此写入一次性请求并打开模态；NodesModal 打开时消费请求，
 * 已打开时订阅 seq 变化原地切换页签。
 */

import { create } from 'zustand';
import { useUiStore } from './ui';

/**
 * 内置页签 id，或已注册的扩展页签 id（M1-F05 · 'nodes-modal.tab' 插槽；仅类型放宽，请求 / 消费语义不变）。
 * `string & {}` 保留内置字面量的提示，同时接受任意扩展 id。
 */
export type NodesTabRequest = 'pool' | 'aliases' | 'policy' | 'iso' | (string & {});

export interface NodesNavState {
  request: NodesTabRequest | null;
  /** 每次请求递增（模态已打开时据此切换）。 */
  seq: number;
}

export const useNodesNavStore = create<NodesNavState>()(() => ({ request: null, seq: 0 }));

/** 打开「设备与模型」并定位到指定页签。 */
export function openNodesTab(tab: NodesTabRequest): void {
  useNodesNavStore.setState((state) => ({ request: tab, seq: state.seq + 1 }));
  useUiStore.getState().openModal('nodes');
}

/** 取走待处理的页签请求（取走后清空）。 */
export function consumeNodesTabRequest(): NodesTabRequest | null {
  const { request } = useNodesNavStore.getState();
  if (request !== null) useNodesNavStore.setState({ request: null });
  return request;
}

/** 测试隔离。 */
export function resetNodesNavStore(): void {
  useNodesNavStore.setState({ request: null, seq: 0 });
}
