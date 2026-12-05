/**
 * 上下文芯片（FE-05 · prototype `.chip-strip / .ctx-chip.file`）：本轮已选的 `@引用`。
 *
 * - 去重由 composer store 保证（规范化后的项目内相对路径）。
 * - 芯片主体是按钮：点击在右侧抽屉（artifact）只读预览该文件（useArtifactStore → DrawerSlot），**不内联文件内容**；
 * - 「×」移除该引用；两个按钮都可键盘聚焦，可访问名称分别为「预览引用 <路径>」「移除引用 <路径>」（FA-15）。
 */

import { AtSign, X } from 'lucide-react';
import { Icon } from '../Icon';
import { useArtifactStore } from '../../state/artifacts';
import { MAX_REFS } from '../../state/composer';
import { splitPath } from '../chat/spanMeta';

export interface ContextChipsProps {
  projectId: string | null;
  refs: readonly string[];
  /** 发送中：暂不允许移除。 */
  locked?: boolean;
  onRemove: (path: string) => void;
}

export function ContextChips({ projectId, refs, locked = false, onRemove }: ContextChipsProps) {
  const open = useArtifactStore((state) => state.open);
  if (refs.length === 0) return null;
  return (
    <ul className="cmp-chips" aria-label="本轮 @引用" data-testid="composer-refs">
      <li className="cmp-chips-label" aria-hidden="true">
        @引用 {refs.length}
        {refs.length >= MAX_REFS ? `/${MAX_REFS}` : ''}
      </li>
      {refs.map((path) => {
        const { dir, base } = splitPath(path);
        const previewable = projectId !== null;
        return (
          <li key={path} className="ctx-chip" data-path={path}>
            <button
              type="button"
              className="ctx-chip-main"
              disabled={!previewable}
              aria-label={`预览引用 ${path}`}
              title={previewable ? `在右侧抽屉只读预览：${path}（发送时只传相对路径，不内联内容）` : '会话未关联项目，无法预览'}
              onClick={() => {
                if (projectId !== null) open(projectId, path, 'ref');
              }}
            >
              <Icon icon={AtSign} size="xs" />
              {dir && <span className="ctx-dir">{dir}</span>}
              <span className="ctx-base">{base}</span>
            </button>
            <button
              type="button"
              className="ctx-chip-x"
              disabled={locked}
              aria-label={`移除引用 ${path}`}
              title="移除该引用"
              onClick={() => onRemove(path)}
            >
              <Icon icon={X} size="xs" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
