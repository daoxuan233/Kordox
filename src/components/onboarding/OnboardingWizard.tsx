/**
 * 首次启动 4 步透明授权引导（V1.1 · docs/V1.1/architecture.html §06.2 · ADR-09）。
 *
 *   ① 透明授权清单：4 项可勾选权限（查找本机工具与版本 · 检查代理 / 凭据变量是否存在 · 局域网设备发现 ·
 *      单次实测连通），推荐设置默认只勾前两项（零额度消耗）。主按钮「按推荐设置授权并开始检测」，
 *      次按钮「暂不扫描，先进入工作台」——两者都会持久化授权决定（consent_grant），之后不再自动弹出。
 *   ② 实时扫描与结果卡：自动执行免费体检（cli_probe live = false）并读取自定义 CLI（driver_list），
 *      统一 4 态色点：可用（绿）/ 需设置（琥珀）/ 未安装（灰）/ 检测中（蓝），悬停查看说明；
 *      授权了实测连通时可一键实测（需再次确认）；提供「接入自定义 CLI」入口。
 *   ③ 选择安全策略：默认推荐标准模式（允许使用已在本机登录的工具），可切换严格隔离（policy_update）。
 *   ④ 完成：展示推荐的角色匹配摘要；「完成并进入编排」切到编排画布，或留在工作台。
 *
 * - 由 AppShell 以 React.lazy 按需加载（独立 chunk，不计入入口 JS，FA-13）；role="dialog" + aria-modal，
 *   Tab 在向导内循环，Esc 关闭（未做决定时下次启动仍会提示）。
 * - 只经 state 层访问后端（G0）；颜色只来自 tokens（FA-01），图标经 Icon 封装。
 */

import { Suspense, lazy, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  KeyRound,
  Plus,
  Radar,
  Search,
  Shield,
  ShieldCheck,
  Sparkles,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { Icon } from '../Icon';
import type { CliStatus, ConsentScope, Role } from '../../ipc/types';
import { useAliasesStore } from '../../state/aliases';
import { useCliStatusStore } from '../../state/cliStatus';
import { driverProbeTone, useCustomDriversStore } from '../../state/customDrivers';
import { isLocallyLocked, liveProbeTargets, useProbeStore } from '../../state/nodes';
import { CONSENT_SCOPES, RECOMMENDED_CONSENTS, useOnboardingStore } from '../../state/onboarding';
import { useAllowLocalAnthropic, usePolicyStore } from '../../state/policy';
import { useUiStore } from '../../state/ui';
import '../../styles/policy.css';
import '../../styles/onboarding.css';

const CustomDriverWizard = lazy(() =>
  import('../nodes/CustomDriverWizard').then((mod) => ({ default: mod.CustomDriverWizard })),
);

export const ONBOARDING_STEPS = ['授权范围', '检测结果', '安全策略', '完成'] as const;

interface ConsentSpec {
  scope: ConsentScope;
  title: string;
  desc: string;
  icon: LucideIcon;
}

export const CONSENT_ITEMS: readonly ConsentSpec[] = [
  {
    scope: 'local_cli_scan',
    title: '查找本机已安装的命令行工具并检查版本',
    desc: '只运行各工具的版本命令，不调用模型，零额度消耗。',
    icon: Search,
  },
  {
    scope: 'env_name_check',
    title: '检查代理与凭据环境变量是否存在',
    desc: '只判断变量是否存在，绝不读取或上传变量的值。',
    icon: KeyRound,
  },
  {
    scope: 'mdns_discovery',
    title: '自动发现局域网内的算力设备',
    desc: '在局域网内广播查找其他电脑上的节点，默认关闭。',
    icon: Radar,
  },
  {
    scope: 'live_probe',
    title: '允许单次实测模型连通性',
    desc: '需要时用一条极短的提示真实调用一次模型，会消耗少量额度；每次实测前仍会再确认。',
    icon: Zap,
  },
];

export type ToolTone = 'ok' | 'warn' | 'idle' | 'run';

export const TOOL_TONE_LABEL: Readonly<Record<ToolTone, string>> = {
  ok: '可用',
  warn: '需设置',
  idle: '未安装',
  run: '检测中',
};

/** 本机工具的统一 4 态（纯函数）：检测中 / 可用 / 需设置 / 未安装。 */
export function toolTone(status: CliStatus, probing: boolean, allowLocalAnthropic: boolean | null): ToolTone {
  if (probing) return 'run';
  if (isLocallyLocked(status.executable, status, null, allowLocalAnthropic)) return 'warn';
  switch (status.state) {
    case 'ready':
      return 'ok';
    case 'error':
      return 'warn';
    default:
      return 'idle';
  }
}

/** 悬停说明（自然中文）。 */
export function toolHint(status: CliStatus, tone: ToolTone): string {
  switch (tone) {
    case 'run':
      return '正在检测，请稍候…';
    case 'ok':
      return `已找到 ${status.display}${status.version ? `（${status.version}）` : ''}，可以直接使用。`;
    case 'warn':
      if (!status.localEnabled || status.state === 'unknown') return '当前安全策略未开放本机运行，可在下一步选择标准模式。';
      if (status.proxyEnv === 'missing') return '已安装，但没有检测到代理设置，可能无法连上模型服务。';
      return '已安装，但检测时出现异常，可能需要登录或检查配置。';
    default:
      return status.state === 'missing' ? '没有在本机找到这个工具，安装后可重新检测。' : '尚未检测到这个工具。';
  }
}

const ROLE_LABEL: Readonly<Record<Role, string>> = {
  controller: '中控（接收需求与汇报）',
  claude: '主控（方案与综合）',
  gemini: '协同（独立方案与互审）',
  codex: '执行（按任务卡落地）',
};

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function OnboardingWizard() {
  const base = useId();
  const titleId = `${base}-title`;
  const boxRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scannedRef = useRef(false);
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [selection, setSelection] = useState<Record<ConsentScope, boolean>>({ ...RECOMMENDED_CONSENTS });
  const [preset, setPreset] = useState<'standard' | 'strict'>('standard');
  const [confirmLive, setConfirmLive] = useState(false);
  const [driverWizard, setDriverWizard] = useState(false);

  const reason = useOnboardingStore((state) => state.reason);
  const consents = useOnboardingStore((state) => state.consents);
  const granting = useOnboardingStore((state) => state.granting);
  const grantError = useOnboardingStore((state) => state.grantError);
  const grant = useOnboardingStore((state) => state.grant);
  const close = useOnboardingStore((state) => state.close);
  const cli = useCliStatusStore((state) => state.cli);
  const running = useProbeStore((state) => state.running);
  const probePassive = useProbeStore((state) => state.probePassive);
  const probeLive = useProbeStore((state) => state.probeLive);
  const drivers = useCustomDriversStore((state) => state.drivers);
  const driverProbes = useCustomDriversStore((state) => state.probes);
  const loadDrivers = useCustomDriversStore((state) => state.load);
  const snapshot = useAliasesStore((state) => state.snapshot);
  const loadAliases = useAliasesStore((state) => state.load);
  const profile = usePolicyStore((state) => state.profile);
  const saving = usePolicyStore((state) => state.saving);
  const saveError = usePolicyStore((state) => state.saveError);
  const setPolicyPreset = usePolicyStore((state) => state.setPreset);
  const allow = useAllowLocalAnthropic();
  const setView = useUiStore((state) => state.setView);

  const [restoreTarget] = useState<HTMLElement | null>(() =>
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );

  useEffect(() => {
    bodyRef.current?.querySelector<HTMLElement>('input, button')?.focus();
  }, [step]);
  useEffect(
    () => () => {
      if (restoreTarget && restoreTarget.isConnected) restoreTarget.focus();
    },
    [restoreTarget],
  );
  // 已有策略时以其为准（只在 standard / strict 中二选一；自定义规则保持在「设备与模型」中调整）
  const profileId = profile?.id ?? null;
  useEffect(() => {
    if (profileId === 'strict') setPreset('strict');
  }, [profileId]);

  // 第 2 步：进入即执行一次免费体检并读取自定义 CLI
  useEffect(() => {
    if (step !== 2 || scannedRef.current) return;
    scannedRef.current = true;
    void loadAliases();
    void loadDrivers({ force: true });
    if (consents.local_cli_scan === true) void probePassive();
  }, [step, consents.local_cli_scan, loadAliases, loadDrivers, probePassive]);

  const recommended = CONSENT_SCOPES.every((scope) => selection[scope] === RECOMMENDED_CONSENTS[scope]);
  const scanning = running === 'passive';
  const customIds = useMemo(() => new Set(drivers.map((item) => item.spec.id)), [drivers]);
  const tools = useMemo(
    () => (cli ?? []).filter((item) => item.executable !== 'mac-bridge' && !customIds.has(item.executable)),
    [cli, customIds],
  );
  const bridge = cli?.find((item) => item.executable === 'mac-bridge') ?? null;
  const liveTargets = useMemo(
    () => liveProbeTargets('local', cli, snapshot?.executables ?? null, snapshot?.runners ?? null, allow),
    [cli, snapshot, allow],
  );
  const takenIds = useMemo(
    () => [...(snapshot?.executables ?? []).map((item) => item.id), ...(snapshot?.aliases ?? []).map((item) => item.id), ...customIds],
    [snapshot, customIds],
  );

  const roleSummary = useMemo(() => {
    const roles = snapshot?.roles ?? [];
    return roles.map((role) => {
      const alias = snapshot?.aliases.find((item) => item.id === role.default.alias);
      const executable = alias?.executable ?? null;
      const node = snapshot?.nodes.find((item) => item.id === role.default.node);
      const remote = node?.runner === 'mac-bridge';
      const status = executable ? cli?.find((item) => item.executable === executable) : undefined;
      const tone: ToolTone = remote
        ? bridge?.state === 'ready'
          ? 'ok'
          : 'warn'
        : status
          ? toolTone(status, false, allow)
          : 'idle';
      return {
        id: role.id,
        label: ROLE_LABEL[role.id] ?? role.display,
        tool: `${alias?.display ?? role.default.alias}${remote ? ` · 远端 ${node?.display ?? role.default.node}` : ' · 本机'}`,
        tone,
      };
    });
  }, [snapshot, cli, bridge, allow]);

  const submitConsent = async (choice: Record<ConsentScope, boolean>, skip: boolean): Promise<void> => {
    const ok = await grant(choice);
    if (!ok) return;
    if (skip) {
      close();
      return;
    }
    setStep(2);
  };

  const applyPolicy = async (): Promise<void> => {
    if (profile?.id !== preset || profile === null) {
      const saved = await setPolicyPreset(preset);
      if (!saved) return;
    }
    setStep(4);
  };

  const finish = (toCanvas: boolean): void => {
    close();
    if (toCanvas) setView('canvas');
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    event.stopPropagation();
    if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (confirmLive) setConfirmLive(false);
      else close();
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

  const stepConsent = (
    <div className="onb-step" data-onboarding-step="consent">
      <p className="onb-lead">
        为了帮你找到可用的 AI 命令行工具，Kordox 需要以下授权。每一项都可以单独勾选，之后也能在「设备与模型」中重新设置。
      </p>
      <ul className="onb-consents">
        {CONSENT_ITEMS.map((item) => {
          const inputId = `${base}-${item.scope}`;
          return (
            <li key={item.scope} className={`onb-consent${selection[item.scope] ? ' is-on' : ''}`} data-scope={item.scope}>
              <input
                id={inputId}
                type="checkbox"
                checked={selection[item.scope]}
                disabled={granting}
                onChange={(event) => setSelection((current) => ({ ...current, [item.scope]: event.target.checked }))}
              />
              <span className="onb-consent-ico" aria-hidden="true">
                <Icon icon={item.icon} size="sm" />
              </span>
              <label htmlFor={inputId} className="onb-consent-text">
                <span className="onb-consent-title">{item.title}</span>
                <span className="onb-consent-desc">{item.desc}</span>
              </label>
              {RECOMMENDED_CONSENTS[item.scope] && <span className="pill-badge ok onb-reco">推荐</span>}
            </li>
          );
        })}
      </ul>
      {grantError && (
        <p className="onb-error" role="alert">
          授权没有保存成功，请稍后重试。
        </p>
      )}
      <div className="onb-actions">
        <button
          type="button"
          className="btn-subtle btn-sm"
          disabled={granting}
          onClick={() =>
            void submitConsent({ local_cli_scan: false, env_name_check: false, mdns_discovery: false, live_probe: false }, true)
          }
        >
          暂不扫描，先进入工作台
        </button>
        <button type="button" className="btn-ink btn-sm" disabled={granting} onClick={() => void submitConsent(selection, false)}>
          {granting ? '正在保存授权…' : recommended ? '按推荐设置授权并开始检测' : '按所选设置授权并开始检测'}
          <Icon icon={ArrowRight} size="xs" />
        </button>
      </div>
    </div>
  );

  const stepScan = (
    <div className="onb-step" data-onboarding-step="scan">
      <div className="onb-scan-head" role="status" aria-live="polite">
        <span className={`dot ${scanning ? 'run pulse' : 'ok'}`} aria-hidden="true" />
        {consents.local_cli_scan !== true
          ? '你选择了暂不扫描本机工具：可以稍后在「设备与模型」中免费体检。'
          : scanning
            ? '正在检测本机工具（只运行版本命令，不消耗额度）…'
            : '检测完成。悬停在色点上可查看说明。'}
      </div>
      <ul className="onb-legend" aria-label="状态说明">
        {(['ok', 'warn', 'idle', 'run'] as const).map((tone) => (
          <li key={tone}>
            <span className={`dot ${tone}`} aria-hidden="true" />
            {TOOL_TONE_LABEL[tone]}
          </li>
        ))}
      </ul>
      <ul className="onb-tools" aria-label="本机工具检测结果">
        {tools.length === 0 && !scanning && <li className="np-empty">没有检测到常用工具，可以接入你自己订阅的命令行工具。</li>}
        {tools.map((item) => {
          const tone = toolTone(item, scanning, allow);
          return (
            <li key={item.executable} className="onb-tool" data-tool={item.executable} data-tone={tone} title={toolHint(item, tone)}>
              <span className={`dot ${tone === 'run' ? 'run pulse' : tone}`} aria-hidden="true" />
              <span className="onb-tool-name">{item.display}</span>
              <span className="onb-tool-state">{TOOL_TONE_LABEL[tone]}</span>
              <span className="sr-only">{toolHint(item, tone)}</span>
            </li>
          );
        })}
        {bridge && (
          <li className="onb-tool" data-tool="mac-bridge" data-tone={bridge.state === 'ready' ? 'ok' : 'idle'}>
            <span className={`dot ${scanning ? 'run pulse' : bridge.state === 'ready' ? 'ok' : 'idle'}`} aria-hidden="true" />
            <span className="onb-tool-name">远端 Mac 通道</span>
            <span className="onb-tool-state">{bridge.state === 'ready' ? '可用' : '未连接'}</span>
          </li>
        )}
        {drivers.map((driver) => {
          const tone = driverProbeTone(driverProbes[driver.spec.id]);
          return (
            <li key={driver.spec.id} className="onb-tool" data-tool={driver.spec.id} data-tone={tone}>
              <span className={`dot ${tone}`} aria-hidden="true" />
              <span className="onb-tool-name">{driver.spec.displayName}</span>
              <span className="onb-tool-state">{tone === 'idle' ? '待体检' : TOOL_TONE_LABEL[tone]}</span>
            </li>
          );
        })}
      </ul>
      <div className="onb-actions start">
        <button type="button" className="btn-subtle btn-sm" onClick={() => setDriverWizard(true)}>
          <Icon icon={Plus} size="xs" />
          接入自定义 CLI
        </button>
        {consents.local_cli_scan === true && (
          <button type="button" className="btn-subtle btn-sm" disabled={scanning} onClick={() => void probePassive()}>
            重新检测
          </button>
        )}
        {consents.live_probe === true && (
          <button
            type="button"
            className="btn-subtle btn-sm"
            disabled={running !== null || liveTargets.length === 0}
            aria-expanded={confirmLive}
            onClick={() => setConfirmLive((value) => !value)}
          >
            <Icon icon={Zap} size="xs" />
            实测连通（消耗少量额度）
          </button>
        )}
      </div>
      {confirmLive && (
        <div className="np-confirm" role="alertdialog" aria-modal="false" aria-label="确认实测连通">
          <p className="np-confirm-warn">将用一条极短的提示真实调用：{liveTargets.join('、')}，会消耗少量额度。</p>
          <div className="np-confirm-actions">
            <button type="button" className="btn-subtle btn-sm" onClick={() => setConfirmLive(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn-danger btn-sm"
              onClick={() => {
                setConfirmLive(false);
                void probeLive('local', liveTargets);
              }}
            >
              确认实测连通
            </button>
          </div>
        </div>
      )}
    </div>
  );

  const stepPolicy = (
    <div className="onb-step" data-onboarding-step="policy">
      <p className="onb-lead">选择本机工具的安全策略。之后随时可以在「设备与模型 → 安全策略」中修改。</p>
      <div className="pol-presets" role="radiogroup" aria-label="安全策略">
        {(
          [
            {
              id: 'standard',
              title: '标准模式（推荐）',
              desc: '允许使用已在本机登录的工具（包括 Claude Code），开箱即用。',
              icon: ShieldCheck,
            },
            {
              id: 'strict',
              title: '严格隔离模式',
              desc: '本机不运行只支持 Claude 的工具，Claude 只经远端设备运行。',
              icon: Shield,
            },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={preset === item.id}
            className={`pol-preset${preset === item.id ? ' is-selected' : ''}`}
            data-preset={item.id}
            disabled={saving}
            onClick={() => setPreset(item.id)}
          >
            <span className="pol-preset-ico" aria-hidden="true">
              <Icon icon={item.icon} size="sm" />
            </span>
            <span className="pol-preset-text">
              <span className="pol-preset-title">{item.title}</span>
              <span className="pol-preset-desc">{item.desc}</span>
            </span>
          </button>
        ))}
      </div>
      {saveError && (
        <p className="onb-error" role="alert">
          安全策略没有保存成功，请稍后重试。
        </p>
      )}
    </div>
  );

  const stepDone = (
    <div className="onb-step" data-onboarding-step="done">
      <div className="onb-done-head">
        <span className="onb-done-ico" aria-hidden="true">
          <Icon icon={Sparkles} size="md" />
        </span>
        <div>
          <strong>准备就绪</strong>
          <p className="onb-lead">下面是按默认协作模板推荐的角色分工。缺少的工具可以稍后补充，编排时会自动复用已就绪的工具。</p>
        </div>
      </div>
      {roleSummary.length === 0 ? (
        <p className="np-empty">角色配置尚未读取，完成后可在「设备与模型 → 模型映射」中查看。</p>
      ) : (
        <ul className="onb-roles" aria-label="推荐角色匹配">
          {roleSummary.map((role) => (
            <li key={role.id} className="onb-role" data-role={role.id} data-tone={role.tone}>
              <span className={`dot ${role.tone}`} aria-hidden="true" />
              <span className="onb-role-name">{role.label}</span>
              <span className="onb-role-tool">{role.tool}</span>
              <span className="onb-tool-state">{TOOL_TONE_LABEL[role.tone]}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  return (
    <div className="modal-backdrop onb-backdrop">
      <div
        ref={boxRef}
        className="modal-box onb-box"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="onboarding-wizard"
        data-step={step}
        data-reason={reason ?? 'first-run'}
        onKeyDown={handleKeyDown}
      >
        <div className="modal-head">
          <div>
            <h2 id={titleId}>{reason === 'manual' ? '重新运行初始化向导' : '欢迎使用 Kordox'}</h2>
            <p>四步完成授权、检测与安全设置，然后就可以发起第一次编排。</p>
          </div>
          <button type="button" className="icon-btn sm" aria-label="关闭初始化向导（Esc）" onClick={close}>
            <Icon icon={X} size="sm" />
          </button>
        </div>

        <ol className="cdw-steps" aria-label="向导步骤">
          {ONBOARDING_STEPS.map((label, index) => {
            const n = index + 1;
            const state = n < step ? 'done' : n === step ? 'current' : 'todo';
            return (
              <li key={label} className={`cdw-step is-${state}`} aria-current={n === step ? 'step' : undefined}>
                <span className="cdw-step-n" aria-hidden="true">
                  {state === 'done' ? <Icon icon={Check} size="xs" /> : n}
                </span>
                {label}
              </li>
            );
          })}
        </ol>

        <div ref={bodyRef} className="cdw-body">
          {step === 1 ? stepConsent : step === 2 ? stepScan : step === 3 ? stepPolicy : stepDone}
        </div>

        {step > 1 && (
          <div className="modal-foot">
            <span className="modal-summary">
              第 {step} / {ONBOARDING_STEPS.length} 步 · {ONBOARDING_STEPS[step - 1]}
            </span>
            <div className="modal-actions">
              {step < 4 && (
                <button type="button" className="btn-subtle btn-sm" onClick={() => setStep(step === 3 ? 2 : 1)} disabled={saving}>
                  <Icon icon={ArrowLeft} size="xs" />
                  上一步
                </button>
              )}
              {step === 2 && (
                <button type="button" className="btn-ink btn-sm" onClick={() => setStep(3)}>
                  下一步
                  <Icon icon={ArrowRight} size="xs" />
                </button>
              )}
              {step === 3 && (
                <button type="button" className="btn-ink btn-sm" onClick={() => void applyPolicy()} disabled={saving}>
                  {saving ? '正在保存…' : '应用并继续'}
                  <Icon icon={ArrowRight} size="xs" />
                </button>
              )}
              {step === 4 && (
                <>
                  <button type="button" className="btn-subtle btn-sm" onClick={() => finish(false)}>
                    留在工作台
                  </button>
                  <button type="button" className="btn-ink btn-sm" onClick={() => finish(true)}>
                    完成并进入编排
                    <Icon icon={ArrowRight} size="xs" />
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {driverWizard && (
        <Suspense
          fallback={
            <p className="np-status" role="status">
              正在打开向导…
            </p>
          }
        >
          <CustomDriverWizard
            takenIds={takenIds}
            onClose={() => setDriverWizard(false)}
            onSaved={() => void loadDrivers({ force: true })}
          />
        </Suspense>
      )}
    </div>
  );
}
