/**
 * 抽屉 →「@引用」联动（FE-06）：把项目文件加入**当前会话**的 Composer 草稿（composer store，按会话保存）。
 *
 * - 只有选中了会话、且会话所属项目与文件所属项目一致时才允许加入（@引用 只写项目内相对路径，CP §5.8）；
 *   否则返回置灰原因，按钮 title 中说明。
 * - 去重 / 上限（MAX_REFS）由 composer store 保证；这里给出 Toast 反馈（已加入 / 已在引用中 / 已达上限）。
 */

import { useCallback } from 'react';
import { MAX_REFS, normalizeRefPath, useComposerDraft, useComposerStore } from '../../state/composer';
import { useActiveSession } from '../../state/projects';
import { toast } from '../../state/toast';

export type RefOutcome = 'added' | 'duplicate' | 'full' | 'blocked' | 'invalid';

export interface ComposerRefTarget {
  /** 当前会话标题（无会话时为 null）。 */
  sessionTitle: string | null;
  /** 不能加入的原因（null = 可以加入）。 */
  blockedReason: string | null;
  isReferenced(relPath: string): boolean;
  add(relPath: string): RefOutcome;
}

export const REF_BLOCKED_NO_SESSION = '尚未选择会话：先在左侧选择或新建该项目下的会话';
export const REF_BLOCKED_OTHER_PROJECT = '当前会话属于其他项目：@引用 只能引用同一项目内的文件';

export function useComposerRef(projectId: string): ComposerRefTarget {
  const session = useActiveSession();
  const sessionId = session?.id ?? null;
  const draft = useComposerDraft(sessionId);
  const addRef = useComposerStore((state) => state.addRef);
  const sameProject = session !== null && session.projectId === projectId;
  const blockedReason = session === null ? REF_BLOCKED_NO_SESSION : sameProject ? null : REF_BLOCKED_OTHER_PROJECT;
  const sessionTitle = session?.title ?? null;

  const isReferenced = useCallback(
    (relPath: string): boolean => {
      if (!sameProject) return false;
      const ref = normalizeRefPath(relPath);
      return ref !== null && draft.refs.includes(ref);
    },
    [draft.refs, sameProject],
  );

  const add = useCallback(
    (relPath: string): RefOutcome => {
      if (blockedReason !== null || sessionId === null) {
        toast.warn('无法加入 @引用', { message: blockedReason ?? REF_BLOCKED_NO_SESSION });
        return 'blocked';
      }
      const ref = normalizeRefPath(relPath);
      if (ref === null) {
        toast.warn('无法加入 @引用', { message: `不是项目内相对路径：${relPath}` });
        return 'invalid';
      }
      if (draft.refs.includes(ref)) {
        toast.info('已在 @引用 中', { message: ref });
        return 'duplicate';
      }
      if (draft.refs.length >= MAX_REFS || !addRef(sessionId, ref)) {
        toast.warn('@引用 已达上限', { message: `单轮最多 ${MAX_REFS} 个 @引用，请先移除不需要的文件。` });
        return 'full';
      }
      toast.success('已加入 @引用', { message: `${ref} → 「${sessionTitle ?? '当前会话'}」的 Composer 草稿` });
      return 'added';
    },
    [addRef, blockedReason, draft.refs, sessionId, sessionTitle],
  );

  return { sessionTitle, blockedReason, isReferenced, add };
}
