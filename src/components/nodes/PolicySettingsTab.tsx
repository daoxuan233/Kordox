/**
 * 「设备与模型」·「安全策略」页（V1.1 · PolicyEngine · docs/V1.1/architecture.html §06.1；V1.2 M0-F04 放置规则编辑器）。
 *
 * - 由 NodesModal 以 React.lazy 按需加载（独立 chunk，不计入入口 JS，FA-13）。
 * - 三种预设：标准模式（推荐，允许显式配置凭据透传）/ 严格隔离（不透传凭据）/ 自定义规则。
 *   两个固定预设都不带放置规则；编辑并保存放置规则后即切换为自定义规则。
 * - 放置规则（PlacementRule）：按「可执行文件 / 模型 / 厂商 + 设备范围」匹配，效果为允许 / 需确认 / 禁止；
 *   自上而下匹配，第一条命中的已启用规则生效，没有命中任何规则时允许运行（「全部开放」）。
 *   规则在本页草稿中编辑（新增 / 修改 / 启停 / 删除 / 调整顺序），点击「保存规则」后一次提交；已保存规则的内容不变时
 *   （如只保存透传白名单）草稿原样保留。新规则缺省为「允许」；没有任何条件的「禁止」规则给出高风险警告，须补充条件或
 *   勾选确认后才能保存。任何预设下存在规则时都提示「切换到固定预设会清除规则」；严格隔离下已保留透传白名单时，
 *   提示保存规则（切换为自定义规则）后白名单随之生效。
 * - 由旧版设置自动迁移而来的规则带「迁移」徽标；存在已启用的迁移规则时，页首显示可关闭的引导横幅，
 *   支持一键全部停用或全部删除。
 * - 环境变量透传白名单：按工具（驱动）逐项配置；默认所有凭据类变量都会从子进程环境中移除，加入白名单的变量名
 *   才会原样交给该工具（只在本机，不上传、不显示变量值）。保存后下一次运行起生效。
 * - 所有写入经 state/policy.ts（policy_update）；颜色只来自 tokens（FA-01）。
 * - 服务端要求两段确认时，页首展开 PolicyConfirmGate（档位 · 原因 · 摘要 · 变更清单）；等待确认期间其余控件锁定，
 *   取消后策略保持原样，规则草稿与输入保留以便继续修改或放弃。
 * - aria-busy 只标在保存期间被锁定的交互区域（预设单选组 / 规则表单 / 透传白名单），不标整页（F02 R2 N1）。
 */

import { Suspense, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  History,
  KeyRound,
  ListOrdered,
  Plus,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { Icon } from '../Icon';
import type { DeviceScope, PlacementRule, PolicyPresetId } from '../../ipc/types';
import { useSlot } from '../../kernel/extensions';
import type { SettingsSectionContext } from '../../kernel/slotContexts';
import { useAliasesStore } from '../../state/aliases';
import { useEnabledModules } from '../../state/kernelModules';
import { useWorkspaceStore } from '../../state/projects';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { useCliStatusStore } from '../../state/cliStatus';
import { useCustomDriversStore } from '../../state/customDrivers';
import { remoteTransportIds } from '../../state/nodes';
import {
  DEVICE_SCOPE_KINDS,
  DEVICE_SCOPE_LABEL,
  PLACEMENT_EFFECTS,
  PLACEMENT_EFFECT_LABEL,
  SUGGESTED_PASSTHROUGH_NAMES,
  addPlacementRule,
  describePlacementRule,
  deviceScopeKind,
  enabledMigratedRules,
  isBlanketDenyRule,
  isMigratedRule,
  isUnconditionalRule,
  movePlacementRule,
  normalizeEnvNames,
  placementRuleFieldErrors,
  placementRulesEqual,
  removePlacementRule,
  updatePlacementRule,
  usePolicyStore,
  validatePlacementRule,
  type DeviceScopeKind,
  type MigratedRuleAction,
  type PlacementRuleField,
  type PlacementRulePatch,
} from '../../state/policy';
import { useBootReady } from '../../state/shell';
import { toast } from '../../state/toast';
import { ErrorCard } from '../common/ErrorCard';
import { PolicyConfirmGate } from '../common/PolicyConfirmGate';
import '../../styles/policy.css';

interface PresetSpec {
  id: PolicyPresetId;
  title: string;
  desc: string;
  icon: typeof Shield;
}

export const POLICY_PRESETS: readonly PresetSpec[] = [
  {
    id: 'standard',
    title: '标准模式（推荐）',
    desc: '使用已配置的命令行工具；凭据默认过滤，可按工具显式配置透传。',
    icon: ShieldCheck,
  },
  {
    id: 'strict',
    title: '严格隔离',
    desc: '不透传已过滤的凭据变量。保留的白名单在此模式下不生效。',
    icon: Shield,
  },
  {
    id: 'custom',
    title: '自定义规则',
    desc: '按顺序匹配下方的放置规则，限制工具、模型或厂商可以在哪些设备上运行。',
    icon: SlidersHorizontal,
  },
];

/** 不带放置规则的固定预设（切换到它们会清除当前规则）及其简称。 */
const FIXED_PRESETS = ['standard', 'strict'] as const;
const FIXED_PRESET_NAME: Readonly<Record<(typeof FIXED_PRESETS)[number], string>> = {
  standard: '标准模式',
  strict: '严格隔离',
};

/** 「需确认」效果的说明（运行时确认弹窗尚未接入）。 */
export const CONFIRM_EFFECT_NOTE = '运行时确认弹窗将在后续设备授权版本接入，当前配置会正常保存。';

/** 自定义 CLI 的匹配提示：自定义驱动不声明固定厂商，按厂商写的规则不会命中它们。 */
export const CUSTOM_DRIVER_RULE_HINT =
  '自定义 CLI 请按可执行文件或模型名匹配：自定义 CLI 没有固定的厂商，按厂商（provider）写的规则不会命中它们。';

/** 没有任何放置规则时的空态标题。 */
export const OPEN_POLICY_TITLE = '全部开放';

/** 迁移规则徽标文案。 */
export const MIGRATED_BADGE = '迁移';

const DRIVER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/* ───────────────────────── 环境变量透传白名单 ───────────────────────── */

interface PassthroughTarget {
  id: string;
  display: string;
  /** 自定义 CLI 声明时建议透传的变量名。 */
  suggested: readonly string[];
}

function PassthroughRow({ target, names, disabled }: { target: PassthroughTarget; names: readonly string[]; disabled: boolean }) {
  const setPassthrough = usePolicyStore((state) => state.setPassthrough);
  const joined = names.join(', ');
  const [text, setText] = useState(joined);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const hintId = useId();

  // 后端返回的白名单变化（保存成功 / 其他入口修改）时同步输入框
  useEffect(() => {
    setText(joined);
    setError(null);
  }, [joined]);

  const suggestions = [...new Set([...target.suggested, ...SUGGESTED_PASSTHROUGH_NAMES])].filter(
    (name) => !normalizeEnvNames(text).names.includes(name),
  );

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const parsed = normalizeEnvNames(text);
    if (parsed.invalid.length > 0) {
      setError(`以下变量名不合法：${parsed.invalid.join('、')}（只能包含字母、数字和下划线，且不能以数字开头）`);
      return;
    }
    setError(null);
    const saved = await setPassthrough(target.id, parsed.names);
    if (saved) {
      toast.success('透传白名单已保存', {
        message: parsed.names.length > 0 ? `${target.display}：${parsed.names.join('、')}` : `${target.display}：不透传任何凭据变量`,
      });
    } else if (usePolicyStore.getState().saveError === null) {
      // 两段确认被取消：输入框回到已保存的白名单
      setText(joined);
    }
  };

  const dirty = normalizeEnvNames(text).names.join(', ') !== joined;

  return (
    <form className="pol-pass-row" data-driver={target.id} onSubmit={(event) => void submit(event)}>
      <label className="pol-pass-name" htmlFor={inputId}>
        <Icon icon={KeyRound} size="xs" />
        <span className="pol-pass-display">{target.display}</span>
        {target.display !== target.id && <code className="pol-pass-id">{target.id}</code>}
      </label>
      <div className="pol-pass-edit">
        <input
          id={inputId}
          className="pol-input"
          value={text}
          placeholder="不透传任何凭据变量"
          spellCheck={false}
          disabled={disabled}
          aria-describedby={hintId}
          aria-invalid={error !== null || undefined}
          onChange={(event) => setText(event.target.value)}
        />
        <button type="submit" className="btn-subtle btn-sm" disabled={disabled || !dirty}>
          保存
        </button>
      </div>
      <div id={hintId} className="pol-pass-hint">
        {error ? (
          <span className="pol-field-error" role="alert">
            {error}
          </span>
        ) : suggestions.length > 0 ? (
          <span className="pol-suggest">
            <span className="pol-suggest-label">常用：</span>
            {suggestions.slice(0, 4).map((name) => (
              <button
                key={name}
                type="button"
                className="pol-chip-btn"
                disabled={disabled}
                onClick={() => setText((current) => normalizeEnvNames(`${current}, ${name}`).names.join(', '))}
              >
                + {name}
              </button>
            ))}
          </span>
        ) : null}
      </div>
    </form>
  );
}

/* ───────────────────────── 放置规则编辑器 ───────────────────────── */

/** 编辑器输入框的候选值（datalist）。 */
interface RuleSuggestions {
  executables: readonly string[];
  providers: readonly string[];
  devices: readonly string[];
}

interface RuleListIds {
  executables: string;
  providers: string;
  devices: string;
}

function scopeForKind(kind: DeviceScopeKind, current: DeviceScope): DeviceScope {
  if (kind !== 'device') return kind;
  return typeof current === 'string' ? { device: '' } : current;
}

interface RuleCardProps {
  rule: PlacementRule;
  index: number;
  count: number;
  disabled: boolean;
  lists: RuleListIds;
  onChange: (id: string, patch: PlacementRulePatch) => void;
  onMove: (id: string, offset: -1 | 1) => void;
  onRemove: (id: string) => void;
  /** 高风险规则（无条件「禁止」）的确认态：null = 无需确认；true / false = 是否已勾选确认。 */
  ack: boolean | null;
  onAck: (id: string, checked: boolean) => void;
}

function RuleCard({ rule, index, count, disabled, lists, onChange, onMove, onRemove, ack, onAck }: RuleCardProps) {
  const ids = {
    effect: useId(),
    scope: useId(),
    device: useId(),
    executable: useId(),
    model: useId(),
    provider: useId(),
    reason: useId(),
    errors: useId(),
  };
  const order = index + 1;
  const migrated = isMigratedRule(rule);
  const kind = deviceScopeKind(rule.selector.deviceScope);
  const scope = rule.selector.deviceScope;
  const scopeLabel = typeof scope === 'string' ? DEVICE_SCOPE_LABEL[scope] : '该设备';
  const fieldErrors = placementRuleFieldErrors(rule);
  const errors = validatePlacementRule(rule);
  const unconditional = isUnconditionalRule(rule);
  const blanketDeny = isBlanketDenyRule(rule);
  const summary = describePlacementRule(rule);
  const text = (value: string): string | null => (value === '' ? null : value);
  // 出错的输入框标 aria-invalid，并以错误文案作为描述（错误段落只在有问题时渲染）
  const invalid = (field: PlacementRuleField): { 'aria-invalid'?: true; 'aria-describedby'?: string } =>
    fieldErrors[field] === undefined ? {} : { 'aria-invalid': true, 'aria-describedby': ids.errors };

  // 列表项不设 aria-label（会覆盖卡片内容的朗读）：序号前的「规则」只对读屏可见
  return (
    <li
      className={`pol-rule-card${migrated ? ' is-migrated' : ''}${rule.enabled ? '' : ' is-disabled'}`}
      data-rule={rule.id}
      data-origin={rule.origin}
      data-effect={rule.effect}
      data-enabled={String(rule.enabled)}
    >
      <div className="pol-rule-head">
        <span className="pol-rule-order">
          <span className="sr-only">规则 </span>
          {order}
        </span>
        <span className="pol-rule-summary">{summary}</span>
        {migrated && (
          <span className="pill-badge warn pol-rule-badge" data-badge="migrated" title="由旧版设置自动迁移而来">
            {MIGRATED_BADGE}
          </span>
        )}
        <span className="pol-rule-actions">
          <button
            type="button"
            role="switch"
            className="pol-switch sm"
            aria-checked={rule.enabled}
            aria-label={`启用规则 ${order}`}
            disabled={disabled}
            onClick={() => onChange(rule.id, { enabled: !rule.enabled })}
          >
            <span className="pol-switch-thumb" aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={`上移规则 ${order}`}
            title="上移（优先匹配）"
            disabled={disabled || index === 0}
            onClick={() => onMove(rule.id, -1)}
          >
            <Icon icon={ArrowUp} size="xs" />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={`下移规则 ${order}`}
            title="下移"
            disabled={disabled || index === count - 1}
            onClick={() => onMove(rule.id, 1)}
          >
            <Icon icon={ArrowDown} size="xs" />
          </button>
          <button
            type="button"
            className="icon-btn pol-rule-remove"
            aria-label={`删除规则 ${order}`}
            title="删除"
            disabled={disabled}
            onClick={() => onRemove(rule.id)}
          >
            <Icon icon={Trash2} size="xs" />
          </button>
        </span>
      </div>

      <div className="pol-rule-fields">
        <span className="pol-field">
          <label className="pol-field-label" htmlFor={ids.effect}>
            效果
          </label>
          <select
            id={ids.effect}
            className="pol-input pol-select"
            value={rule.effect}
            disabled={disabled}
            onChange={(event) => onChange(rule.id, { effect: event.target.value as PlacementRule['effect'] })}
          >
            {PLACEMENT_EFFECTS.map((effect) => (
              <option key={effect} value={effect}>
                {PLACEMENT_EFFECT_LABEL[effect]}
              </option>
            ))}
          </select>
        </span>
        <span className="pol-field">
          <label className="pol-field-label" htmlFor={ids.scope}>
            设备范围
          </label>
          <select
            id={ids.scope}
            className="pol-input pol-select"
            value={kind}
            disabled={disabled}
            onChange={(event) =>
              onChange(rule.id, { deviceScope: scopeForKind(event.target.value as DeviceScopeKind, scope) })
            }
          >
            {DEVICE_SCOPE_KINDS.map((item) => (
              <option key={item} value={item}>
                {DEVICE_SCOPE_LABEL[item]}
              </option>
            ))}
          </select>
        </span>
        {typeof scope !== 'string' && (
          <span className="pol-field">
            <label className="pol-field-label" htmlFor={ids.device}>
              设备 ID
            </label>
            <input
              id={ids.device}
              className="pol-input"
              list={lists.devices}
              value={scope.device}
              placeholder="必填"
              spellCheck={false}
              disabled={disabled}
              {...invalid('device')}
              onChange={(event) => onChange(rule.id, { deviceScope: { device: event.target.value } })}
            />
          </span>
        )}
        <span className="pol-field">
          <label className="pol-field-label" htmlFor={ids.executable}>
            可执行文件
          </label>
          <input
            id={ids.executable}
            className="pol-input"
            list={lists.executables}
            value={rule.selector.executable ?? ''}
            placeholder="不限"
            spellCheck={false}
            disabled={disabled}
            {...invalid('executable')}
            onChange={(event) => onChange(rule.id, { executable: text(event.target.value) })}
          />
        </span>
        <span className="pol-field">
          <label className="pol-field-label" htmlFor={ids.model}>
            模型
          </label>
          <input
            id={ids.model}
            className="pol-input"
            value={rule.selector.model ?? ''}
            placeholder="不限（支持 * ? 通配）"
            spellCheck={false}
            disabled={disabled}
            {...invalid('model')}
            onChange={(event) => onChange(rule.id, { model: text(event.target.value) })}
          />
        </span>
        <span className="pol-field">
          <label className="pol-field-label" htmlFor={ids.provider}>
            厂商（provider）
          </label>
          <input
            id={ids.provider}
            className="pol-input"
            list={lists.providers}
            value={rule.selector.provider ?? ''}
            placeholder="不限"
            spellCheck={false}
            disabled={disabled}
            {...invalid('provider')}
            onChange={(event) => onChange(rule.id, { provider: text(event.target.value) })}
          />
        </span>
        <span className="pol-field is-wide">
          <label className="pol-field-label" htmlFor={ids.reason}>
            说明
          </label>
          <input
            id={ids.reason}
            className="pol-input"
            value={rule.reason ?? ''}
            placeholder="可选：记录这条规则的原因"
            disabled={disabled}
            onChange={(event) => onChange(rule.id, { reason: text(event.target.value) })}
          />
        </span>
      </div>

      {rule.effect === 'confirm' && (
        <p className="pol-rule-note" data-note="confirm-effect">
          {CONFIRM_EFFECT_NOTE}
        </p>
      )}
      {unconditional && !blanketDeny && (
        <p className="pol-rule-note" data-note="unconditional">
          这条规则没有填写可执行文件、模型或厂商，会对{scopeLabel}上的全部工具生效。
        </p>
      )}
      {blanketDeny && (
        <div className="pol-warn" data-note="blanket-deny">
          <p>
            高风险：这条「禁止」规则没有填写可执行文件、模型或厂商，会禁止{scopeLabel}上的全部工具运行。建议至少补充一个条件
            {ack === null ? '。' : '；确需全部禁止时，请勾选下方的确认后再保存。'}
          </p>
          {ack !== null && (
            <label className="pol-rule-ack">
              <input
                type="checkbox"
                checked={ack}
                disabled={disabled}
                onChange={(event) => onAck(rule.id, event.target.checked)}
              />
              我确认要禁止{scopeLabel}上的全部工具
            </label>
          )}
        </div>
      )}
      {errors.length > 0 && (
        <p id={ids.errors} className="pol-field-error" role="alert">
          {errors.join('；')}
        </p>
      )}
    </li>
  );
}

function MigratedBanner({
  count,
  disabled,
  pendingEdits,
  onResolve,
  onDismiss,
}: {
  count: number;
  disabled: boolean;
  pendingEdits: boolean;
  onResolve: (action: MigratedRuleAction) => void;
  onDismiss: () => void;
}) {
  const titleId = useId();
  const locked = disabled || pendingEdits;
  return (
    <div className="pol-migrate-banner" role="region" aria-labelledby={titleId} data-migrated={count}>
      <span className="pol-migrate-ico" aria-hidden="true">
        <Icon icon={History} size="sm" />
      </span>
      <div className="pol-migrate-text">
        <strong id={titleId}>已保留 {count} 条由旧版设置迁移的规则</strong>
        <span>
          这些规则沿用升级前的设备限制，在列表中标有「{MIGRATED_BADGE}」。可以逐条调整，也可以一键全部停用或删除。
        </span>
        {pendingEdits && <span className="pol-migrate-hint">请先保存或放弃当前对规则的修改。</span>}
      </div>
      <div className="pol-migrate-actions">
        <button type="button" className="btn-subtle btn-sm" disabled={locked} onClick={() => onResolve('disable')}>
          全部停用
        </button>
        <button type="button" className="btn-danger btn-sm" disabled={locked} onClick={() => onResolve('remove')}>
          全部删除
        </button>
        <button type="button" className="icon-btn" aria-label="关闭迁移提示" onClick={onDismiss}>
          <Icon icon={X} size="xs" />
        </button>
      </div>
    </div>
  );
}

interface PlacementRulesSectionProps {
  rules: readonly PlacementRule[];
  busy: boolean;
  suggestions: RuleSuggestions;
  /** 当前预设：严格隔离下保存规则会切换为自定义规则，已保留的透传白名单随之生效。 */
  preset: PolicyPresetId;
  /** 已配置透传白名单（至少一个变量名）的工具数。 */
  allowlistTools: number;
}

function PlacementRulesSection({ rules, busy, suggestions, preset, allowlistTools }: PlacementRulesSectionProps) {
  const saveRules = usePolicyStore((state) => state.saveRules);
  const resolveMigratedRules = usePolicyStore((state) => state.resolveMigratedRules);
  const [draft, setDraft] = useState<PlacementRule[]>(() => [...rules]);
  /** 已勾选「确认禁止全部工具」的规则 ID（只在本次草稿内有效）。 */
  const [acks, setAcks] = useState<ReadonlySet<string>>(() => new Set());
  const [bannerDismissed, setBannerDismissed] = useState(false);
  /** 上一次据以重置草稿的已保存规则（按内容比对，不按对象引用）。 */
  const savedRef = useRef<readonly PlacementRule[]>(rules);
  const titleId = useId();
  const hintId = useId();
  const lists: RuleListIds = { executables: useId(), providers: useId(), devices: useId() };

  // 已保存规则的内容变化（保存成功 / 迁移处理 / 重新读取到不同的规则）时以后端为准重置草稿。按内容比对：只保存透传
  // 白名单（策略对象更新、规则内容不变）或两段确认取消时，未保存的规则草稿原样保留，不会被静默丢弃。
  useEffect(() => {
    if (placementRulesEqual(savedRef.current, rules)) return;
    savedRef.current = rules;
    setDraft([...rules]);
    setAcks(new Set());
  }, [rules]);

  const dirty = !placementRulesEqual(draft, rules);
  const invalid = draft.some((rule) => validatePlacementRule(rule).length > 0);
  const migrated = enabledMigratedRules(rules).length;
  const activeCount = draft.filter((rule) => rule.enabled).length;
  const bannerVisible = migrated > 0 && !bannerDismissed;
  const strictAllowlist = preset === 'strict' && allowlistTools > 0;

  // 无条件「禁止」规则：已保存的同一条规则本就如此时无需再确认；新增或改成这种形态时须勾选确认（或补充条件）才能保存
  const ackFor = (rule: PlacementRule): boolean | null =>
    isBlanketDenyRule(rule) && !rules.some((saved) => saved.id === rule.id && isBlanketDenyRule(saved)) ? acks.has(rule.id) : null;
  const unconfirmed = draft.some((rule) => ackFor(rule) === false);

  const setAck = (id: string, checked: boolean): void =>
    setAcks((current) => {
      if (current.has(id) === checked) return current;
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  const change = (id: string, patch: PlacementRulePatch): void => {
    setDraft((current) => updatePlacementRule(current, id, patch));
    // 效果 / 条件 / 启停变化后需重新确认（只改说明不影响）
    if (Object.keys(patch).some((key) => key !== 'reason')) setAck(id, false);
  };
  const move = (id: string, offset: -1 | 1): void => setDraft((current) => movePlacementRule(current, id, offset));
  const remove = (id: string): void => {
    setDraft((current) => removePlacementRule(current, id));
    setAck(id, false);
  };
  const add = (): void => setDraft((current) => addPlacementRule(current));
  const discard = (): void => {
    setDraft([...rules]);
    setAcks(new Set());
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy || !dirty || invalid || unconfirmed) return;
    const saved = await saveRules(draft);
    if (saved) {
      const total = saved.rules.placementRules.length;
      toast.success('放置规则已保存', {
        message: total === 0 ? `当前没有放置规则：${OPEN_POLICY_TITLE}。` : `共 ${total} 条规则，已切换为自定义规则，下一次运行起生效。`,
      });
    }
  };

  const resolve = async (action: MigratedRuleAction): Promise<void> => {
    if (busy || dirty) return;
    const saved = await resolveMigratedRules(action);
    if (saved) {
      toast.success(action === 'remove' ? '已删除迁移规则' : '已停用迁移规则', {
        message: '已切换为自定义规则，下一次运行起生效。',
      });
    }
  };

  return (
    <section className="np-section pol-rules" aria-labelledby={titleId} data-rules={draft.length} data-dirty={dirty || undefined}>
      <div className="np-section-head">
        <h3 id={titleId}>
          <Icon icon={ListOrdered} size="xs" />
          放置规则
        </h3>
        {draft.length > 0 && (
          <span className="np-status" aria-live="polite">
            {dirty ? '有未保存的修改' : `${activeCount} 条已启用`}
          </span>
        )}
      </div>

      {bannerVisible && (
        <MigratedBanner
          count={migrated}
          disabled={busy}
          pendingEdits={dirty}
          onResolve={(action) => void resolve(action)}
          onDismiss={() => setBannerDismissed(true)}
        />
      )}

      <div id={hintId} className="pol-rules-hint">
        <p className="np-note">
          规则自上而下匹配，第一条命中的已启用规则生效；没有命中任何规则时允许运行。模型名区分大小写，支持 * 与 ? 通配。
        </p>
        <p className="np-note" data-note="custom-driver">
          {CUSTOM_DRIVER_RULE_HINT}
        </p>
      </div>

      <datalist id={lists.executables}>
        {suggestions.executables.map((value) => (
          <option key={value} value={value} />
        ))}
      </datalist>
      <datalist id={lists.providers}>
        {suggestions.providers.map((value) => (
          <option key={value} value={value} />
        ))}
      </datalist>
      <datalist id={lists.devices}>
        {suggestions.devices.map((value) => (
          <option key={value} value={value} />
        ))}
      </datalist>

      <form
        className="pol-rules-form"
        aria-labelledby={titleId}
        aria-describedby={hintId}
        aria-busy={busy || undefined}
        onSubmit={(event) => void submit(event)}
      >
        {draft.length === 0 ? (
          <div className="pol-rules-empty" data-empty="rules">
            <span className="pol-rules-empty-ico" aria-hidden="true">
              <Icon icon={ShieldCheck} size="sm" />
            </span>
            <div className="pol-rules-empty-text">
              <strong>{OPEN_POLICY_TITLE}</strong>
              <span>
                当前没有放置规则：已配置的工具都可以在本机与所有远端设备上运行。添加规则即可限制某个工具、模型或厂商可以在哪些设备上运行。
              </span>
            </div>
            <button type="button" className="btn-solid btn-sm" disabled={busy} onClick={add}>
              <Icon icon={Plus} size="xs" />
              添加第一条规则
            </button>
          </div>
        ) : (
          <>
            <ol className="pol-rule-list">
              {draft.map((rule, index) => (
                <RuleCard
                  key={rule.id}
                  rule={rule}
                  index={index}
                  count={draft.length}
                  disabled={busy}
                  lists={lists}
                  onChange={change}
                  onMove={move}
                  onRemove={remove}
                  ack={ackFor(rule)}
                  onAck={setAck}
                />
              ))}
            </ol>
            <button type="button" className="btn-subtle btn-sm pol-rule-add" disabled={busy} onClick={add}>
              <Icon icon={Plus} size="xs" />
              添加规则
            </button>
          </>
        )}

        {strictAllowlist && (dirty || bannerVisible) && (
          <p className="pol-warn" data-testid="strict-allowlist-activation">
            当前为严格隔离：已为 {allowlistTools} 个工具保留的透传白名单暂不生效。保存规则或一键处理迁移规则后将切换为自定义规则，
            这些透传白名单会随之生效。
          </p>
        )}

        {(dirty || draft.length > 0) && (
          <div className="pol-rules-footer">
            {invalid && <span className="pol-field-error">请先修正标出的问题再保存。</span>}
            {unconfirmed && (
              <span className="pol-field-error" data-note="blanket-deny-pending">
                没有任何条件的「禁止」规则需要先补充条件或勾选确认。
              </span>
            )}
            <button type="button" className="btn-subtle btn-sm" disabled={busy || !dirty} onClick={discard}>
              放弃修改
            </button>
            <button type="submit" className="btn-solid btn-sm" disabled={busy || !dirty || invalid || unconfirmed}>
              保存规则
            </button>
          </div>
        )}
      </form>
    </section>
  );
}

/* ───────────────────────── 页面 ───────────────────────── */

/**
 * M1-F05 · 'settings.section' 渲染位（设置页签尾部）：功能模块补充的设置小节。没有注册、谓词为假或模块缺席时
 * 不渲染；保存安全策略期间以 readOnly 告知扩展暂停修改。
 */
function SettingsSectionSlot({ readOnly }: { readOnly: boolean }) {
  const enabledModules = useEnabledModules();
  const projectId = useWorkspaceStore((state) => state.activeProjectId) ?? '';
  const ctx = useMemo<SettingsSectionContext>(
    () => ({ projectId, enabledModules, readOnly }),
    [projectId, enabledModules, readOnly],
  );
  const extensions = useSlot('settings.section', ctx);
  if (extensions.length === 0) return null;
  return (
    <div className="pol-slot" data-slot="settings.section">
      {extensions.map(({ id, Component }) => (
        <ErrorBoundary key={id} name="设备与模型 · 扩展设置">
          <Suspense fallback={null}>
            <Component ctx={ctx} />
          </Suspense>
        </ErrorBoundary>
      ))}
    </div>
  );
}

export function PolicySettingsTab() {
  const ready = useBootReady();
  const status = usePolicyStore((state) => state.status);
  const profile = usePolicyStore((state) => state.profile);
  const error = usePolicyStore((state) => state.error);
  const saving = usePolicyStore((state) => state.saving);
  const saveError = usePolicyStore((state) => state.saveError);
  const confirming = usePolicyStore((state) => state.pendingConfirm !== null);
  const busy = saving || confirming;
  const load = usePolicyStore((state) => state.load);
  const setPreset = usePolicyStore((state) => state.setPreset);
  const update = usePolicyStore((state) => state.update);
  const clearSaveError = usePolicyStore((state) => state.clearSaveError);
  const snapshot = useAliasesStore((state) => state.snapshot);
  const loadAliases = useAliasesStore((state) => state.load);
  const nodes = useCliStatusStore((state) => state.nodes);
  const drivers = useCustomDriversStore((state) => state.drivers);
  const loadDrivers = useCustomDriversStore((state) => state.load);
  const presetTitleId = useId();
  const passTitleId = useId();

  useEffect(() => {
    if (!ready) return;
    void load();
    void loadAliases();
    void loadDrivers();
  }, [ready, load, loadAliases, loadDrivers]);

  const transports = useMemo(() => remoteTransportIds(snapshot?.runners, nodes), [snapshot, nodes]);
  const allowlist = useMemo(() => profile?.passthroughAllowlist ?? {}, [profile]);
  const targets = useMemo(() => {
    const list: PassthroughTarget[] = [];
    const push = (target: PassthroughTarget): void => {
      if (!DRIVER_ID_RE.test(target.id) || list.some((item) => item.id === target.id)) return;
      list.push(target);
    };
    // 远端传输（通道）不是本机 CLI：不提供透传配置
    for (const exe of snapshot?.executables ?? []) {
      if (!transports.has(exe.id)) push({ id: exe.id, display: exe.display, suggested: [] });
    }
    for (const driver of drivers) {
      push({ id: driver.spec.id, display: driver.spec.displayName, suggested: driver.spec.credentialPassthrough.allowEnvNames });
    }
    for (const id of Object.keys(allowlist)) push({ id, display: id, suggested: [] });
    return list;
  }, [snapshot, drivers, allowlist, transports]);

  const suggestions = useMemo((): RuleSuggestions => {
    const executables = new Set<string>();
    const providers = new Set<string>();
    for (const exe of snapshot?.executables ?? []) {
      if (transports.has(exe.id)) continue;
      executables.add(exe.id);
      // 旧版 / 不完整的快照可能缺少 supportsProviders：按「未声明厂商」处理，不让设置页崩溃
      for (const provider of exe.supportsProviders ?? []) providers.add(provider);
    }
    for (const driver of drivers) executables.add(driver.spec.id);
    const devices = (nodes ?? []).filter((node) => node.runner !== 'local').map((node) => node.id);
    return { executables: [...executables], providers: [...providers], devices: [...new Set(devices)] };
  }, [snapshot, drivers, nodes, transports]);

  const choosePreset = async (id: PolicyPresetId): Promise<void> => {
    if (busy || profile === null || profile.id === id) return;
    const saved = id === 'custom'
      ? await update({ id, rules: profile.rules, passthroughAllowlist: profile.passthroughAllowlist })
      : await setPreset(id);
    if (saved) toast.success('安全策略已更新', { message: POLICY_PRESETS.find((item) => item.id === id)?.title ?? '' });
  };

  if (profile === null) {
    if (status === 'error' && error) {
      return (
        <div className="pol-tab" data-policy-state="error">
          <ErrorCard
            error={error}
            where="设备与模型 · 安全策略"
            onRetry={() => void load({ force: true })}
            retryMode="always"
            compact
          />
        </div>
      );
    }
    return (
      <p className="np-status" role="status" data-policy-state="loading">
        正在读取安全策略…
      </p>
    );
  }

  const savedRules = profile.rules.placementRules;
  const migratedSaved = savedRules.filter(isMigratedRule).length;
  // 切换到其他固定预设会清除当前规则（任何预设下有规则时都提示，包括严格隔离下的迁移规则）
  const clearingPresets = FIXED_PRESETS.filter((id) => id !== profile.id).map((id) => FIXED_PRESET_NAME[id]);
  const allowlistTools = Object.values(allowlist).filter((names) => names.length > 0).length;

  return (
    <div className="pol-tab" data-policy-state="ready" data-policy-preset={profile.id}>
      <PolicyConfirmGate className="pol-confirm" />
      <section className="np-section" aria-labelledby={presetTitleId}>
        <div className="np-section-head">
          <h3 id={presetTitleId}>
            <Icon icon={Shield} size="xs" />
            安全策略预设
          </h3>
          {saving ? (
            <span className="np-status">正在保存…</span>
          ) : (
            confirming && <span className="np-status">等待确认…</span>
          )}
        </div>
        <div className="pol-presets" role="radiogroup" aria-labelledby={presetTitleId} aria-busy={busy || undefined}>
          {POLICY_PRESETS.map((preset) => {
            const selected = profile.id === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                role="radio"
                aria-checked={selected}
                className={`pol-preset${selected ? ' is-selected' : ''}`}
                data-preset={preset.id}
                disabled={busy}
                onClick={() => void choosePreset(preset.id)}
              >
                <span className="pol-preset-ico" aria-hidden="true">
                  <Icon icon={preset.icon} size="sm" />
                </span>
                <span className="pol-preset-text">
                  <span className="pol-preset-title">{preset.title}</span>
                  <span className="pol-preset-desc">{preset.desc}</span>
                </span>
              </button>
            );
          })}
        </div>
        {savedRules.length > 0 && (
          <p className="pol-warn" data-testid="preset-clears-rules">
            {clearingPresets.join('与')}不带放置规则：切换后当前 {savedRules.length} 条放置规则将被清除
            {migratedSaved > 0 ? `，其中 ${migratedSaved} 条为迁移规则` : ''}（切换前会请你确认变更）。
          </p>
        )}
      </section>

      <PlacementRulesSection
        rules={savedRules}
        busy={busy}
        suggestions={suggestions}
        preset={profile.id}
        allowlistTools={allowlistTools}
      />

      <section className="np-section" aria-labelledby={passTitleId}>
        <div className="np-section-head">
          <h3 id={passTitleId}>
            <Icon icon={KeyRound} size="xs" />
            环境变量透传白名单
          </h3>
        </div>
        <p className="pol-warn" data-testid="passthrough-warning">
          默认情况下，API Key、访问令牌等凭据变量都会从工具的运行环境中移除。加入白名单的变量会原样交给对应工具
          （只在本机使用，不会上传，也不会在界面上显示变量值）。仅在工具必须使用 API Key 才能工作时添加；保存后下一次运行起生效，
          修改会记录在审计日志中。
        </p>
        {targets.length === 0 ? (
          <p className="np-empty">暂无可配置的工具：先在「设备状态」中体检或添加自定义 CLI。</p>
        ) : (
          <div className="pol-pass-list" aria-busy={busy || undefined}>
            {targets.map((target) => (
              <PassthroughRow key={target.id} target={target} names={allowlist[target.id] ?? []} disabled={busy} />
            ))}
          </div>
        )}
      </section>

      {saveError && (
        <div className="pol-save-error">
          <ErrorCard error={saveError} where="设备与模型 · 保存安全策略" compact />
          <button type="button" className="btn-subtle btn-sm" onClick={clearSaveError}>
            知道了
          </button>
        </div>
      )}

      <SettingsSectionSlot readOnly={busy} />
    </div>
  );
}
