/**
 * 产物芯片（FE-04 · 定稿 §9.1 FE-04）：`@引用` 与工具事件中的目标文件 → 点击在右侧抽屉（artifact）预览。
 *
 * - 只接受项目内相对路径（spanMeta.normalizeArtifactPath 过滤绝对路径 / `..` / URL）；
 * - 没有所属项目时芯片置灰并说明原因；
 * - 芯片是真正的 <button>，可键盘聚焦，可访问名称为「在右侧预览 <路径>」（FA-15）。
 */

import { memo } from 'react';
import { AtSign, FileText, type LucideIcon } from 'lucide-react';
import { Icon } from '../Icon';
import { useArtifactStore, type ArtifactSource } from '../../state/artifacts';
import { splitPath, uniquePaths } from './spanMeta';

export interface ArtifactChipsProps {
  projectId: string | null;
  paths: readonly string[];
  source: ArtifactSource;
  /** 列表的可访问名称，如「@引用」「工具产物」。 */
  label: string;
  className?: string;
}

const SOURCE_ICON: Readonly<Record<ArtifactSource, LucideIcon>> = {
  ref: AtSign,
  tool: FileText,
};

export const ArtifactChips = memo(function ArtifactChips({
  projectId,
  paths,
  source,
  label,
  className,
}: ArtifactChipsProps) {
  const open = useArtifactStore((state) => state.open);
  const list = uniquePaths(paths);
  if (list.length === 0) return null;
  return (
    <ul className={['artifact-chips', className ?? ''].filter(Boolean).join(' ')} aria-label={label}>
      <li className="ac-label" aria-hidden="true">
        {label}
      </li>
      {list.map((path) => {
        const { dir, base } = splitPath(path);
        const disabled = projectId === null;
        return (
          <li key={path}>
            <button
              type="button"
              className={`artifact-chip is-${source}`}
              data-path={path}
              disabled={disabled}
              aria-label={`在右侧预览 ${path}`}
              title={disabled ? '会话未关联项目，无法预览' : `在右侧抽屉只读预览：${path}`}
              onClick={() => {
                if (projectId !== null) open(projectId, path, source);
              }}
            >
              <Icon icon={SOURCE_ICON[source]} size="xs" />
              {dir && <span className="ac-dir">{dir}</span>}
              <span className="ac-base">{base}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
});
