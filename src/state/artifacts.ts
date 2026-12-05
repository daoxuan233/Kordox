/**
 * 产物预览目标（FE-04 接线 · FE-06 消费）：记录当前要预览的产物（项目 + 项目内相对路径），并把抽屉切到 artifact。
 *
 * - 独立于 ui store 的快照（不改变 FE-02 的 UiSnapshot 形状）；抽屉开合仍由 ui store 管理（URL `?drawer=` 同步不变）。
 * - 来源：ref = 对话中的 @引用芯片；tool = 工具事件中的文件目标；file = 项目文件抽屉中点击的文件（FE-06）。
 * - FE-06 RightDrawer / ArtifactPreviewPanel 消费 `target` 调用 artifact_read 做完整只读预览。
 * - FE-06：URL `?artifact=<项目内相对路径>`（可与 `?drawer=artifact` 联用）在冷启动时记为待预览，
 *   当前会话所属项目就绪后自动打开——供 VER-FE 截图矩阵直接定位文本 / 图片 / SVG / 二进制等预览分支。
 *   之后的切换只在 URL 已带该参数时同步（与 `?drawer=` 约定一致）。
 */

import { create } from 'zustand';
import { useUiStore } from './ui';
import { readSearchParam, syncPresentSearchParam } from './url';

/** 对话中的产物芯片来源（ArtifactChips 使用）。 */
export type ArtifactSource = 'ref' | 'tool';
/** 打开预览的全部来源：芯片来源 + 项目文件抽屉（FE-06）。 */
export type ArtifactOpenSource = ArtifactSource | 'file';

export const ARTIFACT_PARAM = 'artifact';

export interface ArtifactTarget {
  projectId: string;
  relPath: string;
  source: ArtifactOpenSource;
  /** 每次打开递增：同一路径重复点击时让预览面板重新读取。 */
  nonce: number;
}

export interface ArtifactStore {
  target: ArtifactTarget | null;
  /** URL `?artifact=` 中待预览的相对路径（等待所属项目就绪）。 */
  pendingRelPath: string | null;
  open(projectId: string, relPath: string, source?: ArtifactOpenSource): void;
  /** 用指定项目消费待预览路径（不切换抽屉开合：只在 artifact 抽屉中显示）。 */
  adoptPending(projectId: string): void;
  clear(): void;
}

/** `?artifact=` → 项目内相对路径；绝对路径、盘符、`..`、URL 或空值返回 null。 */
export function parseArtifactParam(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value === '' || value.length > 512 || /[\r\n\t]/.test(value)) return null;
  if (/^[A-Za-z]:/.test(value) || /^[\\/]/.test(value) || /^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return null;
  const parts = value
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part !== '' && part !== '.');
  if (parts.length === 0 || parts.includes('..')) return null;
  return parts.join('/');
}

function initialPending(): string | null {
  return parseArtifactParam(readSearchParam(ARTIFACT_PARAM));
}

let nonce = 0;

export const useArtifactStore = create<ArtifactStore>()((set, get) => ({
  target: null,
  pendingRelPath: initialPending(),
  open: (projectId, relPath, source = 'ref') => {
    nonce += 1;
    set({ target: { projectId, relPath, source, nonce }, pendingRelPath: null });
    syncPresentSearchParam(ARTIFACT_PARAM, relPath);
    useUiStore.getState().openDrawer('artifact');
  },
  adoptPending: (projectId) => {
    const relPath = get().pendingRelPath;
    if (relPath === null || get().target !== null) return;
    nonce += 1;
    set({ target: { projectId, relPath, source: 'file', nonce }, pendingRelPath: null });
  },
  clear: () => set({ target: null }),
}));

/** 测试隔离（按当前 URL 重新读取 `?artifact=`）。 */
export function resetArtifactStore(): void {
  useArtifactStore.setState({ target: null, pendingRelPath: initialPending() });
}
