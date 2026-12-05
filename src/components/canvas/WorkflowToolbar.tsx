/**
 * 画布顶部的编排模板工具栏（V1.1 · 开放式自定义编排；画布懒加载 chunk 内）。
 *
 *   [编排模板 ▾ 官方协作流程（默认）/ 我的流程…] [复制定制] [新建空白流程] [编辑流程 | 退出编辑] [删除]
 *
 * - 模板列表未就绪（后端或测试替身未提供）时不渲染任何内容，画布与旧版完全一致。
 * - 复制定制：内联命名后复制当前模板并直接进入编辑；新建空白流程：保存一个 3 节点草稿后进入编辑。
 * - 官方流程只读：点「编辑流程」提示一键「复制为我的流程后编辑」；删除只对自建流程开放且需二次确认。
 */

import { useState, type FormEvent } from 'react';
import { Copy, Pencil, Plus, Trash2, X } from 'lucide-react';
import { Icon } from '../Icon';
import { BUILTIN_WORKFLOW_ID } from '../../ipc/types';
import { selectActiveWorkflow, useWorkflowsStore } from '../../state/workflows';
import { OFFICIAL_WORKFLOW_LABEL, blankWorkflow } from './workflowModel';

export interface WorkflowToolbarProps {
  /** 当前正在编辑的模板 ID（null = 未在编辑）。 */
  editingId: string | null;
  onEdit: (id: string) => void;
  onExitEdit: () => void;
}

type Mode = 'idle' | 'clone' | 'delete' | 'builtin';

const OFFICIAL_NAME = '官方协作流程';

export function WorkflowToolbar({ editingId, onEdit, onExitEdit }: WorkflowToolbarProps) {
  const status = useWorkflowsStore((state) => state.status);
  const workflows = useWorkflowsStore((state) => state.workflows);
  const activeId = useWorkflowsStore((state) => state.activeWorkflowId);
  const active = useWorkflowsStore(selectActiveWorkflow);
  const [mode, setMode] = useState<Mode>('idle');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState<{ text: string; tone: 'info' | 'err' } | null>(null);

  if (status !== 'ready') return null;
  const builtin = activeId === BUILTIN_WORKFLOW_ID || active === null || active.builtin;
  const activeName = builtin || active === null ? OFFICIAL_NAME : active.name;
  const custom = workflows.filter((item) => !item.builtin);
  const editing = editingId !== null;

  const startClone = (): void => {
    setName(`${activeName} 副本`);
    setHint(null);
    setMode('clone');
  };

  const submitClone = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === '') {
      setHint({ text: '请填写流程名称', tone: 'err' });
      return;
    }
    setBusy(true);
    const result = await useWorkflowsStore.getState().cloneWorkflow(builtin ? BUILTIN_WORKFLOW_ID : activeId, trimmed);
    setBusy(false);
    if (!result.ok) {
      setHint({ text: `复制失败：${result.error.message}`, tone: 'err' });
      return;
    }
    setMode('idle');
    setHint({ text: `已复制为「${result.value.name}」，可以开始编辑`, tone: 'info' });
    onEdit(result.value.id);
  };

  const createBlank = async (): Promise<void> => {
    setBusy(true);
    setHint(null);
    const store = useWorkflowsStore.getState();
    const result = await store.saveWorkflow(blankWorkflow(`我的流程 ${custom.length + 1}`));
    setBusy(false);
    if (!result.ok) {
      setHint({ text: `新建失败：${result.error.message}`, tone: 'err' });
      return;
    }
    useWorkflowsStore.getState().selectWorkflow(result.value.id);
    setMode('idle');
    onEdit(result.value.id);
  };

  const confirmDelete = async (): Promise<void> => {
    if (builtin) return;
    setBusy(true);
    const error = await useWorkflowsStore.getState().deleteWorkflow(activeId);
    setBusy(false);
    setMode('idle');
    setHint(error ? { text: `删除失败：${error.message}`, tone: 'err' } : { text: `已删除「${activeName}」`, tone: 'info' });
  };

  return (
    <div className="wf-toolbar" role="toolbar" aria-label="编排模板" data-workflow-id={activeId}>
      <label className="wf-picker">
        <span className="wf-cap">编排模板</span>
        <select
          aria-label="编排模板"
          value={builtin ? BUILTIN_WORKFLOW_ID : activeId}
          disabled={editing || busy}
          onChange={(event) => {
            setMode('idle');
            setHint(null);
            useWorkflowsStore.getState().selectWorkflow(event.target.value);
          }}
        >
          <option value={BUILTIN_WORKFLOW_ID}>{OFFICIAL_WORKFLOW_LABEL}</option>
          {custom.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>

      {mode === 'clone' ? (
        <form className="wf-inline" onSubmit={(event) => void submitClone(event)}>
          <input
            className="wf-input"
            aria-label="新流程名称"
            value={name}
            maxLength={80}
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
          <button type="submit" className="btn-subtle btn-sm" disabled={busy}>
            确认复制
          </button>
          <button type="button" className="btn-subtle btn-sm" onClick={() => setMode('idle')}>
            取消
          </button>
        </form>
      ) : mode === 'delete' ? (
        <span className="wf-inline" role="alert">
          <span>确定删除「{activeName}」？删除后不可恢复。</span>
          <button type="button" className="btn-subtle btn-sm wf-danger" disabled={busy} onClick={() => void confirmDelete()}>
            确认删除
          </button>
          <button type="button" className="btn-subtle btn-sm" onClick={() => setMode('idle')}>
            取消
          </button>
        </span>
      ) : mode === 'builtin' ? (
        <span className="wf-inline" role="note">
          <span>官方协作流程不能直接修改，可以复制一份后自由编辑。</span>
          <button type="button" className="btn-subtle btn-sm" onClick={startClone}>
            复制为我的流程后编辑
          </button>
          <button type="button" className="btn-subtle btn-sm" onClick={() => setMode('idle')}>
            取消
          </button>
        </span>
      ) : (
        <span className="wf-actions">
          <button type="button" className="btn-subtle btn-sm" disabled={busy || editing} onClick={startClone}>
            <Icon icon={Copy} size="xs" />
            复制定制
          </button>
          <button type="button" className="btn-subtle btn-sm" disabled={busy || editing} onClick={() => void createBlank()}>
            <Icon icon={Plus} size="xs" />
            新建空白流程
          </button>
          {editing ? (
            <button type="button" className="btn-subtle btn-sm" onClick={onExitEdit}>
              <Icon icon={X} size="xs" />
              退出编辑
            </button>
          ) : (
            <button
              type="button"
              className="btn-subtle btn-sm"
              disabled={busy}
              onClick={() => (builtin ? setMode('builtin') : onEdit(activeId))}
            >
              <Icon icon={Pencil} size="xs" />
              编辑流程
            </button>
          )}
          {!builtin && !editing && (
            <button type="button" className="btn-subtle btn-sm wf-danger" disabled={busy} onClick={() => setMode('delete')}>
              <Icon icon={Trash2} size="xs" />
              删除
            </button>
          )}
        </span>
      )}

      {hint && (
        <p className={`wf-hint${hint.tone === 'err' ? ' is-err' : ''}`} role="status">
          {hint.text}
        </p>
      )}
    </div>
  );
}
