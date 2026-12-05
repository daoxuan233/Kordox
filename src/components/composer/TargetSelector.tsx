/**
 * 目标指示（D-07）与调试直连选择器（定稿 §9.1 FE-05）。
 *
 * - settings.debugDirectTarget = false（默认）：只显示静态目标胶囊「中控 · hydrogen · low · local-win · 就绪」，
 *   M1 主对话只有中控这一个出口，没有任何可切换入口。
 * - debugDirectTarget = true：胶囊变为按钮，打开「调试直连目标」列表，选项固定 4 个：
 *     中控 / Gemini / Codex / Claude（mac-bridge 双 Mac）。
 *   Claude 不可用时置灰并注明原因；同厂商备选在线时保持可用。
 *   未关联时可在列表下方就地关联（project_update.bridgeProjectId，格式校验同 FE-03）。
 *   **不提供任何本机 Claude 选项（U-01）**。
 * - 就绪状态与侧栏 CLI 胶囊同源（cli_status / node_status）。
 */

import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ChevronDown, Link2, Lock, Radio } from 'lucide-react';
import { Icon } from '../Icon';
import { toAppError } from '../../ipc/errors';
import { BRIDGE_PROJECT_ID_RE, type Project, type Role } from '../../ipc/types';
import {
  DIRECT_TARGETS,
  targetOption,
  type DirectTargetId,
  type DirectTargetOption,
  type TargetProfile,
  type TargetStatus,
} from '../../state/composer';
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
  /** V1.1：可选目标（安全策略允许本机运行 Claude 时含本机 Claude）；缺省为固定的 4 个。 */
  options?: readonly DirectTargetOption[];
  /** V1.1：当前安全策略是否允许本机运行 Claude 等工具（null = 未就绪）。 */
  allowLocalAnthropic?: boolean | null;
  /** V1.1：打开「设备与模型 → 安全策略」。 */
  onOpenPolicy?: () => void;
}

/** 胶囊 / 列表中展示的节点：本机 Claude 显示本机节点，远端 Claude 显示实际选中的 Mac。 */
function nodeLabel(profile: TargetProfile, status: TargetStatus | undefined): string {
  return status?.displayNode ?? status?.remoteNode ?? profile.node;
}

function statusOf(statuses: readonly TargetStatus[], id: DirectTargetId): TargetStatus | undefined {
  return statuses.find((status) => status.id === id);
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
        {option.remote && <span className="tc-via">via mac-bridge · </span>}
        {nodeLabel(profile, status)}
      </span>
      {status && <span className={`tc-state tone-${status.tone}`}>{status.stateLabel}</span>}
    </>
  );
}

function chipTitle(id: DirectTargetId, profile: TargetProfile, status: TargetStatus | undefined, debug: boolean): string {
  const option = targetOption(id);
  const lines = [
    debug
      ? `调试直连目标：${option.label}（${option.scope}）`
      : 'M1 默认只走中控单出口（D-07）：主对话由中控汇报，调试直连需在设置中打开 debugDirectTarget。',
    `路由：${option.role} → ${profile.alias} · ${profile.effort} @ ${nodeLabel(profile, status)}（${option.remote ? 'mac-bridge' : profile.executable}）`,
  ];
  if (status) lines.push(`状态：${status.stateLabel}`, status.detail);
  return lines.join('\n');
}

function LinkBridgeForm({ project }: { project: Project }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputId = useId();

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const trimmed = value.trim();
    if (!BRIDGE_PROJECT_ID_RE.test(trimmed)) {
      setError('格式不正确：只允许字母、数字与 . _ : -，长度 1–128。');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await useWorkspaceStore.getState().linkBridgeProject(project.id, trimmed);
      toast.success('已关联 sync-console 项目', { message: `${project.name} → ${trimmed}` });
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
        关联 sync-console 项目 ID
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
  allowLocalAnthropic = null,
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

  const claude = statusOf(statuses, 'claude@mac-1');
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
                    {item.remote ? ' · via mac-bridge' : ` · ${itemProfile.executable}`}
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
          {claude?.needsLink && project && <LinkBridgeForm project={project} />}
          {allowLocalAnthropic === true ? (
            <p className="ctp-foot" data-local-claude="allowed">
              <Icon icon={Radio} size="xs" />
              本机 Claude 已按安全策略开放；远端 Claude 仍可照常使用。
            </p>
          ) : (
            <p className="ctp-foot" data-local-claude="locked">
              <Icon icon={Lock} size="xs" />
              策略锁定：暂不提供本机 Claude，仅经远端节点运行。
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
          )}
        </div>
      )}
    </div>
  );
}
