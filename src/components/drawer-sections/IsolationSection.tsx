/**
 * 节点属性 · 写入权限与隔离方式（懒加载小节）。
 *
 * - 写入权限：仅只读分析 / 允许修改代码；执行节点默认允许修改（默认值，可改回只读）。
 * - 写入隔离（模板级 IsolationDefaults.writeIsolation，与后端 WriteIsolationMode 一一对应）：
 *   「卡级隔离工作区」（默认）= 每张任务卡各自的隔离工作区；「单写锁」= 整次运行共用隔离工作区、写入按单写锁串行。
 *   两者都经过隔离与合入前确认，单写锁不是直接写入。
 * - 直接写入工作区（不经隔离）：发起编排时附 isolation.mode = direct（OrchStartReq.isolation），由服务端
 *   IsolationRequest 逐次签发确认（unsandboxed_write），在启动编排的确认面板中核对后才会执行；这里只记录选择，
 *   不做任何本地「假确认」。
 */

import { ShieldAlert, ShieldCheck } from 'lucide-react';
import { Icon } from '../Icon';
import type { IsolationDefaults, WorkflowNode, WriteIsolationMode, WriteScope } from '../../ipc/types';
import { SANDBOX_GUARD_NOTE, WRITE_SCOPE_LABEL } from '../canvas/workflowModel';
import './drawerSections.css';

const SCOPES: readonly WriteScope[] = ['read_only', 'sandbox_write'];

export const ISOLATION_LABEL: Readonly<Record<WriteIsolationMode, string>> = {
  git_worktree: '卡级隔离工作区（默认）',
  write_lock: '单写锁',
};

export const ISOLATION_NOTE: Readonly<Record<WriteIsolationMode, string>> = {
  git_worktree: '每张任务卡在各自的隔离工作区中修改，合入前经你确认。',
  write_lock: '整次运行共用一份隔离工作区，写入按单写锁依次进行；仍经隔离与合入前确认，并不是直接写入。',
};

export const DIRECT_WRITE_LABEL = '直接写入工作区（不经隔离）';

export const DIRECT_WRITE_NOTE =
  '发起编排时将请求直接写入项目目录：服务端会为每次运行签发确认，你核对摘要后才会执行。仅对 Git 仓库中的写入运行有效，写入自动按单写锁依次进行；该选择只在本次打开应用期间对这个流程生效。';

const ISOLATION_MODES: readonly WriteIsolationMode[] = ['git_worktree', 'write_lock'];

export interface IsolationSectionProps {
  node: WorkflowNode;
  onChange: (patch: Partial<WorkflowNode>) => void;
  isolation?: IsolationDefaults | null;
  onIsolationChange?: (next: IsolationDefaults) => void;
  /** 发起编排时是否直接写入工作区（isolation.mode = direct）；提供回调时执行节点可切换。 */
  direct?: boolean;
  onDirectChange?: (next: boolean) => void;
}

export default function IsolationSection({
  node,
  onChange,
  isolation = null,
  onIsolationChange,
  direct = false,
  onDirectChange,
}: IsolationSectionProps) {
  const sandbox = node.writePermission === 'sandbox_write';
  const mode = isolation?.writeIsolation ?? 'git_worktree';
  const showIsolation = node.kind === 'execute' && isolation !== null && onIsolationChange !== undefined;

  return (
    <section className="dsx-section" aria-label="写入与隔离">
      <div className="wfe-field">
        <span className="wfe-label" id={`wfe-scope-${node.id}`}>
          写入权限
        </span>
        <div className="wfe-seg" role="radiogroup" aria-labelledby={`wfe-scope-${node.id}`}>
          {SCOPES.map((scope) => (
            <button
              key={scope}
              type="button"
              role="radio"
              aria-checked={node.writePermission === scope}
              className={`wfe-seg-opt${node.writePermission === scope ? ' is-on' : ''}`}
              onClick={() => onChange({ writePermission: scope })}
            >
              {scope === 'sandbox_write' && <Icon icon={ShieldCheck} size="xs" />}
              {WRITE_SCOPE_LABEL[scope]}
            </button>
          ))}
        </div>
        {sandbox && (
          <p className="wfe-guard" role="note" data-testid="sandbox-guard">
            <Icon icon={ShieldCheck} size="xs" />
            <span>{SANDBOX_GUARD_NOTE}</span>
          </p>
        )}
      </div>

      {showIsolation && isolation && (
        <div className="wfe-field">
          <span className="wfe-label" id={`wfe-iso-${node.id}`}>
            写入隔离
          </span>
          <div className="wfe-seg" role="radiogroup" aria-labelledby={`wfe-iso-${node.id}`}>
            {ISOLATION_MODES.map((item) => (
              <button
                key={item}
                type="button"
                role="radio"
                aria-checked={mode === item}
                className={`wfe-seg-opt${mode === item ? ' is-on' : ''}`}
                onClick={() => {
                  if (item !== mode) onIsolationChange({ ...isolation, writeIsolation: item });
                }}
              >
                {ISOLATION_LABEL[item]}
              </button>
            ))}
          </div>
          <p className="dsx-note" data-testid="isolation-note">
            {ISOLATION_NOTE[mode]}
          </p>
          {onDirectChange && (
            <label className="wfe-check">
              <input type="checkbox" checked={direct} onChange={(event) => onDirectChange(event.target.checked)} />
              <span>{DIRECT_WRITE_LABEL}</span>
            </label>
          )}
          {direct && (
            <p className="wfe-guard" role="note" data-testid="unsandboxed-note">
              <Icon icon={ShieldAlert} size="xs" />
              <span>{DIRECT_WRITE_NOTE}</span>
            </p>
          )}
        </div>
      )}
    </section>
  );
}
