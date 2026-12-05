/**
 * 侧栏的安全浮层（FE-03）：登记项目（系统对话框不可用时的降级）、关联 sync-console 项目 ID、移除项目确认。
 *
 * 共用 SidebarDialog 外壳：portal 到 body 的模态（role="dialog" + aria-modal + aria-labelledby /
 * aria-describedby），打开时聚焦首个输入 / 按钮，Tab 在对话框内循环，Esc 或点击遮罩关闭（提交中不可关闭），
 * 关闭后焦点回到触发它的 treeitem / 按钮。Esc 在对话框内 preventDefault，不会连带关闭抽屉 / NodesModal。
 */

import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { FolderPlus, Link2, Lock, Trash2, TriangleAlert, X } from 'lucide-react';
import { Icon } from '../Icon';
import { toAppError, type AppError } from '../../ipc/errors';
import { BRIDGE_PROJECT_ID_RE, type Project } from '../../ipc/types';
import { useWorkspaceStore } from '../../state/projects';
import { isAttentionSession } from '../../state/sidebarTree';
import { toast } from '../../state/toast';
import { describeError } from '../common/errorCatalog';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/* ───────────────────────── 外壳 ───────────────────────── */

export interface SidebarDialogProps {
  title: string;
  icon: typeof FolderPlus;
  tone?: 'default' | 'danger';
  description?: ReactNode;
  children?: ReactNode;
  footer: ReactNode;
  busy?: boolean;
  /** 打开时聚焦的元素（缺省为第一个可聚焦元素）。 */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** 关闭后焦点回到的元素（treeitem / 触发按钮）。 */
  returnFocus?: HTMLElement | null;
  onClose: () => void;
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
}

export function SidebarDialog({
  title,
  icon,
  tone = 'default',
  description,
  children,
  footer,
  busy = false,
  initialFocusRef,
  returnFocus,
  onClose,
  onSubmit,
}: SidebarDialogProps) {
  const titleId = useId();
  const descId = useId();
  const boxRef = useRef<HTMLFormElement>(null);
  const returnRef = useRef<HTMLElement | null>(returnFocus ?? null);
  const initialRef = useRef(initialFocusRef);

  useEffect(() => {
    const box = boxRef.current;
    const target = initialRef.current?.current ?? box?.querySelector<HTMLElement>(FOCUSABLE) ?? box;
    target?.focus();
    const back = returnRef.current;
    return () => {
      // 只在焦点随对话框一起消失（落回 body）或仍在对话框内时归还焦点：若关闭前已有其他节点主动接管焦点
      // （例如登记成功后树把焦点移到新项目），不再把焦点抢回触发按钮。
      const active = document.activeElement;
      const lost = active === null || active === document.body || (box !== null && box.contains(active));
      if (lost && back && back.isConnected) back.focus();
    };
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onClose();
      return;
    }
    if (event.key !== 'Tab' || !boxRef.current) return;
    const items = Array.from(boxRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return createPortal(
    <div
      className="modal-backdrop side-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <form
        ref={boxRef}
        className={`modal-box side-dialog${tone === 'danger' ? ' is-danger' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        aria-busy={busy}
        tabIndex={-1}
        noValidate
        onKeyDown={onKeyDown}
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy) onSubmit?.(event);
        }}
      >
        <div className="modal-head">
          <div className="side-dialog-title">
            <span className="side-dialog-ico" aria-hidden="true">
              <Icon icon={icon} size="sm" />
            </span>
            <div>
              <h2 id={titleId}>{title}</h2>
              {description && <div id={descId} className="side-dialog-desc">{description}</div>}
            </div>
          </div>
          <button
            type="button"
            className="icon-btn sm"
            aria-label="关闭（Esc）"
            disabled={busy}
            onClick={onClose}
          >
            <Icon icon={X} size="sm" />
          </button>
        </div>
        {children}
        <div className="side-dialog-foot">{footer}</div>
      </form>
    </div>,
    document.body,
  );
}

function ErrorLine({ error, children }: { error: AppError; children?: ReactNode }) {
  return (
    <div className="side-dialog-error" role="alert">
      <Icon icon={TriangleAlert} size="xs" />
      <div>
        <strong>{describeError(error).title}</strong>
        <span className="side-dialog-error-msg">
          <code>{error.code}</code> {error.message}
        </span>
        {children}
      </div>
    </div>
  );
}

/* ───────────────────────── 登记项目（降级浮层） ───────────────────────── */

export interface RegisterProjectDialogProps {
  /** 为什么没有用系统对话框（浏览器 / dev:mock、对话框调用失败等）。 */
  reason: string;
  initialPath?: string;
  initialError?: AppError | null;
  returnFocus?: HTMLElement | null;
  onClose: () => void;
  onRegistered: (project: Project) => void;
  /** PROJECT_ALREADY_REGISTERED 时定位到已登记的项目。 */
  onLocate: (project: Project) => void;
}

export function RegisterProjectDialog({
  reason,
  initialPath = '',
  initialError = null,
  returnFocus,
  onClose,
  onRegistered,
  onLocate,
}: RegisterProjectDialogProps) {
  const pathId = useId();
  const nameId = useId();
  const hintId = useId();
  const registerProject = useWorkspaceStore((state) => state.registerProject);
  const findProjectByPath = useWorkspaceStore((state) => state.findProjectByPath);
  const [path, setPath] = useState(initialPath);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(initialError);
  const pathRef = useRef<HTMLInputElement>(null);

  const existing = error?.is('PROJECT_ALREADY_REGISTERED') ? findProjectByPath(path) : null;

  const submit = async (): Promise<void> => {
    if (path.trim() === '') {
      pathRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const project = await registerProject({ path, name });
      toast.success('已登记项目', { message: `${project.name} · ${project.rootPath}` });
      onRegistered(project);
    } catch (reasonError) {
      setError(toAppError(reasonError));
      setBusy(false);
      pathRef.current?.focus();
    }
  };

  return (
    <SidebarDialog
      title="登记项目目录"
      icon={FolderPlus}
      description="把本机代码仓库登记为项目；会话按项目折叠显示。登记只记录路径，不会改动磁盘上的任何文件。"
      busy={busy}
      initialFocusRef={pathRef}
      returnFocus={returnFocus}
      onClose={onClose}
      onSubmit={() => void submit()}
      footer={
        <>
          <button type="button" className="btn-subtle btn-sm" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button type="submit" className="btn-solid btn-sm" disabled={busy || path.trim() === ''}>
            {busy ? '登记中…' : '登记项目'}
          </button>
        </>
      }
    >
      <p className="side-dialog-note">{reason}</p>
      <div className="side-field">
        <label htmlFor={pathId}>项目目录（绝对路径）</label>
        <input
          ref={pathRef}
          id={pathId}
          className="side-input mono"
          placeholder="D:\work\my-repo"
          autoComplete="off"
          spellCheck={false}
          aria-describedby={hintId}
          aria-invalid={error?.is('PROJECT_PATH_INVALID') || undefined}
          value={path}
          onChange={(event) => setPath(event.target.value)}
        />
        <span id={hintId} className="side-field-hint">
          须为本机已存在的目录；Windows 下大小写不敏感去重。
        </span>
      </div>
      <div className="side-field">
        <label htmlFor={nameId}>显示名称（可选）</label>
        <input
          id={nameId}
          className="side-input"
          placeholder="缺省取文件夹名"
          autoComplete="off"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      {error && (
        <ErrorLine error={error}>
          {error.is('PROJECT_ALREADY_REGISTERED') && (
            <span className="side-dialog-error-extra">
              该目录已经登记过了，无需重复登记。
              {existing && (
                <button type="button" className="link-btn" onClick={() => onLocate(existing)}>
                  定位到「{existing.name}」
                </button>
              )}
            </span>
          )}
          {error.is('PROJECT_PATH_INVALID') && (
            <span className="side-dialog-error-extra">请填写本机已存在目录的绝对路径，例如 D:\work\my-repo。</span>
          )}
        </ErrorLine>
      )}
    </SidebarDialog>
  );
}

/* ───────────────────────── 关联 sync-console 项目 ID ───────────────────────── */

export interface BridgeLinkDialogProps {
  project: Project;
  returnFocus?: HTMLElement | null;
  onClose: () => void;
}

export function BridgeLinkDialog({ project, returnFocus, onClose }: BridgeLinkDialogProps) {
  const inputId = useId();
  const hintId = useId();
  const linkBridgeProject = useWorkspaceStore((state) => state.linkBridgeProject);
  const current = project.bridgeProjectId ?? '';
  const [value, setValue] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const trimmed = value.trim();
  const invalid = trimmed !== '' && !BRIDGE_PROJECT_ID_RE.test(trimmed);
  const unchanged = trimmed === current;

  const save = async (next: string | null): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const saved = await linkBridgeProject(project.id, next);
      toast.success(saved.bridgeProjectId ? '已关联 sync-console 项目' : '已解除 sync-console 关联', {
        message: saved.bridgeProjectId ? `${project.name} → ${saved.bridgeProjectId}` : project.name,
      });
      onClose();
    } catch (reasonError) {
      setError(toAppError(reasonError));
      setBusy(false);
      inputRef.current?.focus();
    }
  };

  return (
    <SidebarDialog
      title="关联 sync-console 项目 ID"
      icon={Link2}
      description={
        <>
          远端 Claude（mac-1 / mac-2 · mac-bridge）运行时用作 <code>--project</code>；本机运行不使用。当前项目：
          <strong>{project.name}</strong>
        </>
      }
      busy={busy}
      initialFocusRef={inputRef}
      returnFocus={returnFocus}
      onClose={onClose}
      onSubmit={() => {
        if (!invalid && !unchanged) void save(trimmed === '' ? null : trimmed);
      }}
      footer={
        <>
          {current !== '' && (
            <button type="button" className="btn-danger btn-sm side-dialog-left" disabled={busy} onClick={() => void save(null)}>
              解除关联
            </button>
          )}
          <button type="button" className="btn-subtle btn-sm" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button type="submit" className="btn-solid btn-sm" disabled={busy || invalid || unchanged}>
            {busy ? '保存中…' : trimmed === '' && current !== '' ? '保存（解除关联）' : '保存关联'}
          </button>
        </>
      }
    >
      <div className="side-field">
        <label htmlFor={inputId}>sync-console 项目 ID</label>
        <input
          ref={inputRef}
          id={inputId}
          className="side-input mono"
          placeholder="例如 arr-m1"
          autoComplete="off"
          spellCheck={false}
          maxLength={128}
          aria-invalid={invalid || undefined}
          aria-describedby={hintId}
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <span id={hintId} className={`side-field-hint${invalid ? ' is-invalid' : ''}`}>
          {invalid
            ? '格式不正确：只允许字母、数字与 . _ : -，长度 1–128。'
            : '字母、数字与 . _ : -，1–128 个字符；留空保存即解除关联。'}
        </span>
      </div>
      {error && <ErrorLine error={error} />}
    </SidebarDialog>
  );
}

/* ───────────────────────── 移除项目（软移除确认） ───────────────────────── */

export interface RemoveProjectDialogProps {
  project: Project;
  returnFocus?: HTMLElement | null;
  onClose: () => void;
  onRemoved: (project: Project) => void;
}

export function RemoveProjectDialog({ project, returnFocus, onClose, onRemoved }: RemoveProjectDialogProps) {
  const unregisterProject = useWorkspaceStore((state) => state.unregisterProject);
  const activeCount = useWorkspaceStore(
    (state) => state.sessions.filter((s) => s.projectId === project.id && isAttentionSession(s) && s.activeSpanCount > 0).length,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const confirm = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await unregisterProject(project.id);
      toast.success('已移除项目登记', { message: `${project.name}：磁盘上的目录与文件未做任何改动。` });
      onRemoved(project);
    } catch (reasonError) {
      setError(toAppError(reasonError));
      setBusy(false);
    }
  };

  return (
    <SidebarDialog
      title="移除项目登记"
      icon={Trash2}
      tone="danger"
      description={
        <>
          将从 Kordox 中移除「<strong>{project.name}</strong>」的登记（软移除），该项目的会话随之从侧栏隐藏。
        </>
      }
      busy={busy}
      initialFocusRef={cancelRef}
      returnFocus={returnFocus}
      onClose={onClose}
      onSubmit={() => void confirm()}
      footer={
        <>
          <button ref={cancelRef} type="button" className="btn-subtle btn-sm" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button type="submit" className="btn-danger btn-sm" disabled={busy}>
            {busy ? '移除中…' : '移除登记'}
          </button>
        </>
      }
    >
      <p className="lock-callout">
        <Icon icon={Lock} size="xs" />
        <span>
          永不删除磁盘文件：目录 <code className="side-dialog-path">{project.rootPath}</code> 及其中的文件保持原样，之后可随时重新登记同一目录。
        </span>
      </p>
      {activeCount > 0 && (
        <p className="side-dialog-warn">
          <Icon icon={TriangleAlert} size="xs" />
          <span>该项目仍有 {activeCount} 个会话在运行，后端会拒绝移除，请先取消运行。</span>
        </p>
      )}
      {error && <ErrorLine error={error} />}
    </SidebarDialog>
  );
}
