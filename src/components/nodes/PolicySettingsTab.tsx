/**
 * 「设备与模型」·「安全策略」页（V1.1 · PolicyEngine · docs/V1.1/architecture.html §06.1）。
 *
 * - 由 NodesModal 以 React.lazy 按需加载（独立 chunk，不计入入口 JS，FA-13）。
 * - 三种预设：标准模式（推荐，允许使用已在本机登录的工具）/ 严格隔离（本机不运行仅支持 Claude 的工具）/
 *   自定义规则（单独开关下列规则）。规则开关「允许本机运行 Claude 等工具」切换后即保存为自定义规则。
 * - 环境变量透传白名单：按工具（驱动）逐项配置；默认所有凭据类变量都会从子进程环境中移除，加入白名单的变量名
 *   才会原样交给该工具（只在本机，不上传、不显示变量值）。保存后下一次运行起生效。
 * - 所有写入经 state/policy.ts（policy_update）；颜色只来自 tokens（FA-01）。
 */

import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { KeyRound, Shield, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { Icon } from '../Icon';
import type { PolicyPresetId } from '../../ipc/types';
import { useAliasesStore } from '../../state/aliases';
import { useCustomDriversStore } from '../../state/customDrivers';
import {
  SUGGESTED_PASSTHROUGH_NAMES,
  normalizeEnvNames,
  usePolicyStore,
  useAllowLocalAnthropic,
} from '../../state/policy';
import { useBootReady } from '../../state/shell';
import { toast } from '../../state/toast';
import { ErrorCard } from '../common/ErrorCard';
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
    desc: '允许使用已在本机登录的命令行工具（包括 Claude Code），适合个人开发机。',
    icon: ShieldCheck,
  },
  {
    id: 'strict',
    title: '严格隔离',
    desc: '本机不运行只支持 Claude 的工具，Claude 只经远端设备运行；与旧版本的行为一致。',
    icon: Shield,
  },
  {
    id: 'custom',
    title: '自定义规则',
    desc: '按需单独开关下方的规则，适合有特殊合规要求的环境。',
    icon: SlidersHorizontal,
  },
];

const BRIDGE_EXECUTABLE = 'mac-bridge';
const DRIVER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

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

export function PolicySettingsTab() {
  const ready = useBootReady();
  const status = usePolicyStore((state) => state.status);
  const profile = usePolicyStore((state) => state.profile);
  const error = usePolicyStore((state) => state.error);
  const saving = usePolicyStore((state) => state.saving);
  const saveError = usePolicyStore((state) => state.saveError);
  const load = usePolicyStore((state) => state.load);
  const setPreset = usePolicyStore((state) => state.setPreset);
  const setAllowLocalAnthropic = usePolicyStore((state) => state.setAllowLocalAnthropic);
  const clearSaveError = usePolicyStore((state) => state.clearSaveError);
  const allow = useAllowLocalAnthropic();
  const snapshot = useAliasesStore((state) => state.snapshot);
  const loadAliases = useAliasesStore((state) => state.load);
  const drivers = useCustomDriversStore((state) => state.drivers);
  const loadDrivers = useCustomDriversStore((state) => state.load);
  const presetTitleId = useId();
  const rulesTitleId = useId();
  const passTitleId = useId();
  const switchDescId = useId();

  useEffect(() => {
    if (!ready) return;
    void load();
    void loadAliases();
    void loadDrivers();
  }, [ready, load, loadAliases, loadDrivers]);

  const allowlist = useMemo(() => profile?.passthroughAllowlist ?? {}, [profile]);
  const targets = useMemo(() => {
    const list: PassthroughTarget[] = [];
    const push = (target: PassthroughTarget): void => {
      if (!DRIVER_ID_RE.test(target.id) || list.some((item) => item.id === target.id)) return;
      list.push(target);
    };
    for (const exe of snapshot?.executables ?? []) {
      if (exe.id !== BRIDGE_EXECUTABLE) push({ id: exe.id, display: exe.display, suggested: [] });
    }
    for (const driver of drivers) {
      push({ id: driver.spec.id, display: driver.spec.displayName, suggested: driver.spec.credentialPassthrough.allowEnvNames });
    }
    for (const id of Object.keys(allowlist)) push({ id, display: id, suggested: [] });
    return list;
  }, [snapshot, drivers, allowlist]);

  const choosePreset = async (id: PolicyPresetId): Promise<void> => {
    if (saving || profile?.id === id) return;
    const saved = id === 'custom' ? await setAllowLocalAnthropic(allow === true) : await setPreset(id);
    if (saved) toast.success('安全策略已更新', { message: POLICY_PRESETS.find((item) => item.id === id)?.title ?? '' });
  };

  const toggleLocal = async (): Promise<void> => {
    if (saving || allow === null) return;
    const saved = await setAllowLocalAnthropic(!allow);
    if (saved) {
      toast.success(saved.rules.allowLocalAnthropic ? '已允许本机运行 Claude 等工具' : '已禁止本机运行 Claude 等工具', {
        message: '已切换为自定义规则，下一次运行起生效。',
      });
    }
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
          <p className="np-note">读取失败时，本机只支持 Claude 的工具保持禁用状态。</p>
        </div>
      );
    }
    return (
      <p className="np-status" role="status" aria-busy="true" data-policy-state="loading">
        正在读取安全策略…
      </p>
    );
  }

  return (
    <div className="pol-tab" data-policy-state="ready" data-policy-preset={profile.id} aria-busy={saving || undefined}>
      <section className="np-section" aria-labelledby={presetTitleId}>
        <div className="np-section-head">
          <h3 id={presetTitleId}>
            <Icon icon={Shield} size="xs" />
            安全策略预设
          </h3>
          {saving && <span className="np-status">正在保存…</span>}
        </div>
        <div className="pol-presets" role="radiogroup" aria-labelledby={presetTitleId}>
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
                disabled={saving}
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
      </section>

      <section className="np-section" aria-labelledby={rulesTitleId}>
        <div className="np-section-head">
          <h3 id={rulesTitleId}>规则</h3>
        </div>
        <div className="pol-rule">
          <div className="pol-rule-text">
            <span className="pol-rule-title">允许本机运行 Claude 等工具</span>
            <span id={switchDescId} className="pol-rule-desc">
              开启后，本机已安装并登录的 Claude Code 可以参与体检、实测连通、调试直连与编排；关闭后只经远端设备运行。
              调整此开关会切换为自定义规则。
            </span>
          </div>
          <button
            type="button"
            role="switch"
            className="pol-switch"
            aria-checked={allow === true}
            aria-label="允许本机运行 Claude 等工具"
            aria-describedby={switchDescId}
            disabled={saving || allow === null}
            onClick={() => void toggleLocal()}
          >
            <span className="pol-switch-thumb" aria-hidden="true" />
          </button>
        </div>
      </section>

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
          <div className="pol-pass-list">
            {targets.map((target) => (
              <PassthroughRow key={target.id} target={target} names={allowlist[target.id] ?? []} disabled={saving} />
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
    </div>
  );
}
