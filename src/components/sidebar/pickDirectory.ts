/**
 * 「+ 登记项目」的系统目录对话框（FE-03 · CP §3.4：前端只开放 `dialog:allow-open`）。
 *
 * - 桌面壳（Tauri 运行时 + 真实 IPC）：@tauri-apps/plugin-dialog 的 open({ directory: true })。
 * - dev:mock / 浏览器 / Vitest：没有 Tauri 运行时，canUseSystemDirectoryDialog() 返回 false，由侧栏降级为
 *   内联路径输入浮层（RegisterProjectDialog）。对话框本身调用失败（权限未开放等）时同样降级，并说明原因。
 */

import { open } from '@tauri-apps/plugin-dialog';
import { getIpcMode } from '../../ipc/client';

export function canUseSystemDirectoryDialog(): boolean {
  return getIpcMode() === 'tauri' && typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** 弹出系统目录选择框；用户取消返回 null。 */
export async function pickProjectDirectory(): Promise<string | null> {
  const picked: unknown = await open({ directory: true, multiple: false, title: '选择要登记的项目目录' });
  if (typeof picked === 'string') return picked;
  if (Array.isArray(picked) && typeof picked[0] === 'string') return picked[0];
  return null;
}
