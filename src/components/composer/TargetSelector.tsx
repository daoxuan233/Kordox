/**
 * 目标指示与调试直连选择器。
 *
 * - 调试直连关闭（默认）：只显示静态目标胶囊「中控 · hydrogen · low · <本机节点> · 就绪」，
 *   主对话只有中控这一个出口，没有任何可切换入口。
 * - 调试直连开启：胶囊变为按钮，打开「调试直连目标」列表：中控 / 审查 / 执行 / 远端工具目标（选项名为中立槽位名），
 *   以及安全策略允许在本机运行的工具对应的本机目标。
 *   目标不可用时置灰并注明原因；同工具的其他远端设备在线时保持可用。
 *   远端目标需要项目已关联远端项目 ID，未关联时可在列表下方就地关联（格式校验同项目设置）。
 *   本机目标是否出现完全由安全策略逐工具判定（localAccess），不写死任何工具。
 * - 就绪状态与侧栏工具胶囊同源。
 */

import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ChevronDown, Link2, Lock, Radio } from 'lucide-react';
import { Icon } from '../Icon';
import { toAppError } from '../../ipc/errors';
import { REMOTE_PROJECT_ID_RE, type Project, type Role } from '../../ipc/types';
import { agentLabel } from '../../state/cliStatus';
import {
  DIRECT_TARGETS,
  targetOption,
  type DirectTargetId,
  type DirectTargetOption,
  type TargetProfile,
  type TargetStatus,
} from '../../state/composer';
import type { LocalPlacementResolver } from '../../state/policy';
import { useWorkspaceStore } from '../../state/projects';
import { toast } from '../../state/toast';

export interface TargetSelectorProps {
  debug: boolean;
  targetId: DirectTargetId;
  statuses: readonly TargetStatus[];
  profiles: Readonly<Record<Role, TargetProfile>>;
  project: Project | null;
  /** 发送中等场景暂不允许切换。 */
  locked?: boolean;
  onSelect: (id: DirectTargetId) => void;
  /** 列表关闭后把焦点交还输入框。 */
  onDone?: () => void;
  /** 可选目标（安全策略允许本机运行某工具时含对应的本机目标）；缺省为固定的基础目标。 */
  options?: readonly DirectTargetOption[];
  /** 逐工具的本机放置判定（组件内 useLocalPlacementResolver()；null = 策略未就绪）。 */
  localAccess?: LocalPlacementResolver | null;
  /** 打开「设备与模型 → 安全策略」。 */
  onOpenPolicy?: () => void;
}

/** 胶囊 / 列表中展示的节点：本机目标显示本机节点，远端目标显示实际选中的远端节点。 */
function nodeLabel(profile: TargetProfile, status: TargetStatus | undefined): string {
  return status?.displayNode ?? status?.remoteNode ?? profile.node;
}

function statusOf(statuses: readonly TargetStatus[], id: DirectTargetId): TargetStatus | undefined {
  return statuses.find((status) => status.id === id);
}

/** 远端目标承载的工具（去重、保持选项顺序）。 */
function remoteTools(options: readonly DirectTargetOption[]): string[] {
  const tools: string[] = [];
  for (const item of options) if (item.remote && !tools.includes(item.executable)) tools.push(item.executable);
  return tools;
}

/** 胶囊上的分段：角色 · 别名 · effort · 节点 · 就绪状态。 */
function TargetSegments({ id, profile, status }: { id: DirectTargetId; profile: TargetProfile; status?: TargetStatus }) {
  const option = targetOption(id);
  return (
    <>
      <span className={`dot ${status?.tone ?? 'idle'}`} aria-hidden="true" />
      <span className="tc-role">{option.label}</span>
      <span className="tc-model">
        {profile.alias} · {profile.effort}
      </span>
      <span className="tc-node">
        {option.remote && <span className="tc-via">远端 · </span>}
        {nodeLabel(profile, status)}
      </span>
      {status && <span className={`tc-state tone-${status.tone}`}>{status.stateLabel}</span>}
    </>
  );
}

function chipTitle(id: DirectTargetId, profile: TargetProfile, status: TargetStatus | undefined, debug: boolean): string {
  const option = targetOption(id);
  const route = option.remote ? `远端 · ${option.executable}` : profile.executable;
  const lines = [
    debug
      ? `调试直连目标：${option.label}（${option.scope}）`
      : '默认只走中控单出口：主对话由中控汇报，调试直连需在设置中开启「调试直连目标」。',
    `路由：${option.role} → ${profile.alias} · ${profile.effort} @ ${nodeLabel(profile, status)}（${route}）`,
  ];
  if (status) lines.push(`状态：${status.stateLabel}`, status.detail);
  return lines.join('\n');
}

function LinkRemoteProjectForm({ project }: { project: Project }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputId = useId();

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const trimmed = value.trim();
    if (!REMOTE_PROJECT_ID_RE.test(trimmed)) {
      setError('格式不正确：只允许字母、数字与 . _ : -，长度 1–128。');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await useWorkspaceStore.getState().linkRemoteProject(project.id, trimmed);
      toast.success('已关联远端项目', { message: `${project.name} → ${trimmed}` });
      setValue('');
    } catch (reason) {
      const appError = toAppError(reason);
      setError(`${appError.code} · ${appError.message}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="ctp-link" onSubmit={(event) => void submit(event)}>
      <label className="ctp-link-label" htmlFor={inputId}>
        <Icon icon={Link2} size="xs" />
        关联远端项目 ID
      </label>
      <div className="ctp-link-row">
        <input
          id={inputId}
          className="ctp-link-input"
          value={value}
          maxLength={128}
          placeholder="如 arr-m1"
          spellCheck={false}
          disabled={saving}
          onChange={(event) => setValue(event.target.value)}
        />
        <button type="submit" className="btn-subtle btn-sm" disabled={saving || value.trim() === ''}>
          {saving ? '保存中…' : '关联'}
        </button>
      </div>
      {error && (
        <p className="ctp-link-error" role="status">
          {error}
        </p>
      )}
    </form>
  );
}

export function TargetSelector({
  debug,
  targetId,
  statuses,
  profiles,
  project,
  locked = false,
  onSelect,
  onDone,
  options = DIRECT_TARGETS,
  localAccess = null,
  onOpenPolicy,
}: TargetSelectorProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const listId = useId();
  const current = statusOf(statuses, targetId);
  const profile = profiles[targetOption(targetId).role];

  // 点击外部关闭
  useEffect(() => {
    if (!open) return undefined;
    const onPointer = (event: MouseEvent): void => {
      if (wrapRef.current && event.target instanceof Node && !wrapRef.current.contains(event.target)) setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    return () => document.removeEventListener('mousedown', onPointer);
  }, [open]);

  // 打开后聚焦当前项
  useEffect(() => {
    if (!open) return;
    const selected = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    selected?.focus();
  }, [open]);

  // 调试开关被关闭时收起列表
  useEffect(() => {
    if (!debug) setOpen(false);
  }, [debug]);

  if (!debug) {
    return (
      <span
        className="target-chip cmp-target"
        data-testid="composer-target"
        data-target={targetId}
        title={chipTitle(targetId, profile, current, false)}
      >
        <TargetSegments id={targetId} profile={profile} status={current} />
      </span>
    );
  }

  const close = (focusInput: boolean): void => {
    setOpen(false);
    if (focusInput) onDone?.();
    else triggerRef.current?.focus();
  };

  const choose = (id: DirectTargetId): void => {
    const status = statusOf(statuses, id);
    if (status?.disabled) return;
    onSelect(id);
    close(true);
  };

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault(); // 不让全局 Esc 顺带关闭抽屉
      close(false);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
    if (items.length === 0) return;
    const index = items.findIndex((item) => item === document.activeElement);
    const next = event.key === 'ArrowDown' ? (index + 1) % items.length : (index - 1 + items.length) % items.length;
    items[next].focus();
  };

  // 任一远端目标缺少远端项目映射时，就地提供关联表单
  const needsLink = options.some((item) => item.remote && statusOf(statuses, item.id)?.needsLink === true);
  const tools = remoteTools(options);
  const option = targetOption(targetId);

  return (
    <div className="cmp-target-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`target-chip cmp-target is-button${option.remote ? ' is-remote' : ''}`}
        data-testid="composer-target"
        data-target={targetId}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={`调试直连目标：${option.label}（${option.scope}），点击切换`}
        title={chipTitle(targetId, profile, current, true)}
        disabled={locked}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="tc-debug">
          <Icon icon={Radio} size="xs" />
          直连
        </span>
        <TargetSegments id={targetId} profile={profile} status={current} />
        <Icon icon={ChevronDown} size="xs" className="tc-chevron" />
      </button>

      {open && (
        <div className="cmp-target-pop" data-testid="direct-target-pop">
          <div className="ctp-head">
            <strong>调试直连目标</strong>
            <span>绕过中控汇总，直接与指定角色对话</span>
          </div>
          <div
            ref={listRef}
            id={listId}
            className="ctp-list"
            role="listbox"
            aria-label="调试直连目标"
            onKeyDown={onListKeyDown}
          >
            {options.map((item) => {
              const status = statusOf(statuses, item.id);
              const itemProfile = profiles[item.role];
              const selected = item.id === targetId;
              const disabled = status?.disabled === true;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  aria-disabled={disabled}
                  tabIndex={selected ? 0 : -1}
                  className={`ctp-opt${selected ? ' is-selected' : ''}${disabled ? ' is-disabled' : ''}${item.remote ? ' is-remote' : ''}`}
                  data-target={item.id}
                  onClick={() => choose(item.id)}
                >
                  <span className="ctp-opt-top">
                    <span className={`dot ${status?.tone ?? 'idle'}`} aria-hidden="true" />
                    <span className="ctp-opt-name">{item.label}</span>
                    <span className="ctp-opt-scope">{item.scope}</span>
                    {status && <span className={`ctp-opt-state tone-${status.tone}`}>{status.stateLabel}</span>}
                  </span>
                  <span className="ctp-opt-route">
                    {item.role} → {itemProfile.alias} · {itemProfile.effort} @ {status?.displayNode ?? itemProfile.node}
                    {item.remote ? ` · 远端 · ${item.executable}` : ` · ${itemProfile.executable}`}
                  </span>
                  {disabled && status?.reason && (
                    <span className="ctp-opt-reason">
                      <Icon icon={Lock} size="xs" />
                      {status.reason}
                    </span>
                  )}
                  {!disabled && status?.note && <span className="ctp-opt-note">{status.note}</span>}
                </button>
              );
            })}
          </div>
          {needsLink && project && <LinkRemoteProjectForm project={project} />}
          {tools.map((tool) => {
            const label = agentLabel(tool);
            return localAccess?.(tool) === true ? (
              <p key={tool} className="ctp-foot" data-local-tool={tool} data-local-access="allowed">
                <Icon icon={Radio} size="xs" />
                本机 {label} 已按安全策略开放；远端 {label} 仍可照常使用。
              </p>
            ) : (
              <p key={tool} className="ctp-foot" data-local-tool={tool} data-local-access="locked">
                <Icon icon={Lock} size="xs" />
                策略锁定：暂不提供本机 {label}，仅经远端设备运行。
                {onOpenPolicy && (
                  <button
                    type="button"
                    className="ctp-foot-link"
                    onClick={() => {
                      setOpen(false);
                      onOpenPolicy();
                    }}
                  >
                    调整安全策略
                  </button>
                )}
              </p>
            );
          })}
        </div>
      )}
    </div>
  );
}
