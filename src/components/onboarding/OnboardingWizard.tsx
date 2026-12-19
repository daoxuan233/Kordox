/**
 * 首次启动 4 步透明授权引导（V1.1 · docs/V1.1/architecture.html §06.2 · ADR-09）。
 *
 *   ① 透明授权清单：4 项可勾选权限（查找本机工具与版本 · 检查代理 / 凭据变量是否存在 · 局域网设备发现 ·
 *      单次实测连通），推荐设置默认只勾前两项（零额度消耗）。主按钮「按推荐设置授权并开始检测」，
 *      次按钮「暂不扫描，先进入工作台」——两者都会持久化授权决定（consent_grant），之后不再自动弹出。
 *   ② 实时扫描与结果卡：自动执行免费体检（cli_probe live = false）并读取自定义 CLI（driver_list），
 *      统一 4 态色点：可用（绿）/ 需设置（琥珀）/ 未安装（灰）/ 检测中（蓝），悬停查看说明；
 *      授权了实测连通时可一键实测（需再次确认）；提供「接入自定义 CLI」入口。
 *   ③ 选择安全策略：默认推荐标准模式（不带放置规则，允许使用已在本机登录的工具），可切换严格隔离（policy_update）；
 *      已配置自定义放置规则时额外提供「保留当前自定义规则」（缺省选中，不提交任何变更，避免重新运行向导时清掉规则）。
 *      服务端要求两段确认时在本步内展开 PolicyConfirmGate；取消则回到原选择，可重新应用或返回上一步，不会卡住。
 *   本机工具是否可用由安全策略的放置规则逐个判定（useLocalExecutableAllowed / useLocalPlacementResolver）；
 *   远端通道只以中立的传输方式（SSH / 局域网 / 扩展通道）呈现。
 *   ④ 协作方案（FE-N5）：复用 state/seatPresets 按设备 × 工具库存生成「全 Claude / 全 Codex / 全 Gemini / 混搭 / 自定义」，
 *      缺工具的方案置灰并说明原因。缺省选中「自定义」（不写入任何席位，保留现有配置或按自动匹配，并展示推荐的角色匹配摘要）；
 *      选择其他方案时，「完成并进入编排 / 留在工作台」先经 slot_seats_set 保存——服务端要求两段确认（T2）时在本步内展开
 *      ConfirmGate，确认保存后才完成向导；取消则停留在本步，可改选或返回上一步。
 *
 * - 由 AppShell 以 React.lazy 按需加载（独立 chunk，不计入入口 JS，FA-13）；role="dialog" + aria-modal，
 *   Tab 在向导内循环，Esc 关闭（未做决定时下次启动仍会提示）。
 * - 只经 state 层访问后端（G0）；颜色只来自 tokens（FA-01），图标经 Icon 封装。
 */

import {
  Suspense,
  lazy,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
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
  SlidersHorizontal,
  Sparkles,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { Icon } from '../Icon';
import type { CliStatus, ConsentScope, Role } from '../../ipc/types';
import { isRemoteRunner, useAliasesStore } from '../../state/aliases';
import { useCliStatusStore } from '../../state/cliStatus';
import { driverProbeTone, useCustomDriversStore } from '../../state/customDrivers';
import { isLocallyLocked, remoteTransportIds, transportKindLabel } from '../../state/nodes';
import { PROBE_MODE_LABEL, liveProbeTargets, resetProbeStore, useProbeStore, type ProbeMode } from '../../state/probe';
import { isPlacementOpen } from '../../state/preflight';
import { PlacementConfirmPanel } from '../composer/placementConfirmLazy';
import { LIVE_PROBE_MIXED_NOTE } from '../nodes/LiveProbeConfirm';
import { CONSENT_SCOPES, RECOMMENDED_CONSENTS, useOnboardingStore } from '../../state/onboarding';
import { useLocalExecutableAllowed, useLocalPlacementResolver, usePolicyStore } from '../../state/policy';
import { useUiStore } from '../../state/ui';
import { PolicyConfirmGate } from '../common/PolicyConfirmGate';
import { ROLE_SLOT_LABEL } from '../canvas/workflowModel';
import { SeatPresetPicker, SlotSeatsConfirmGate, seatText } from '../nodes/SeatsTab';
import { buildSeatPresets, matchSeatPreset, presetPlan, type SeatPreset, type SeatPresetId } from '../../state/seatPresets';
import { useSeatInventory } from '../../state/seatInventory';
import { SLOT_ORDER, configuredSlotCount, planFromSlots, plansEqual, useSlotSeatsStore } from '../../state/slotSeats';
// M1-F01：nodes.css 已移出入口；向导复用 .np-empty / .np-status / .np-confirm* 规则，按原层叠顺序先于 policy.css 引入
import '../../styles/nodes.css';
import '../../styles/policy.css';
import '../../styles/onboarding.css';

const CustomDriverWizard = lazy(() =>
  import('../nodes/CustomDriverWizard').then((mod) => ({ default: mod.CustomDriverWizard })),
);

export const ONBOARDING_STEPS = ['授权范围', '检测结果', '安全策略', '协作方案'] as const;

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

/**
 * 本机工具的统一 4 态（纯函数）：检测中 / 可用 / 需设置 / 未安装。
 * localAllowed = 放置规则对该工具的本机判定（true 允许 / false 禁止 / null 策略未就绪，只看后端状态）。
 */
export function toolTone(status: CliStatus, probing: boolean, localAllowed: boolean | null = null): ToolTone {
  if (probing) return 'run';
  if (isLocallyLocked(status, null, localAllowed)) return 'warn';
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
export function toolHint(status: CliStatus, tone: ToolTone, localAllowed: boolean | null = null): string {
  switch (tone) {
    case 'run':
      return '正在检测，请稍候…';
    case 'ok':
      return `已找到 ${status.display}${status.version ? `（${status.version}）` : ''}，可以直接使用。`;
    case 'warn':
      if (localAllowed === false || !status.localEnabled || status.state === 'unknown') {
        return '当前安全策略的放置规则未允许在本机运行：可在下一步选择标准模式，或稍后在「设备与模型 → 安全策略」中调整规则。';
      }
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

/** 本机工具结果卡：按放置规则判定该工具能否在本机运行。 */
function ToolItem({ status, probing }: { status: CliStatus; probing: boolean }) {
  const localAllowed = useLocalExecutableAllowed(status.executable);
  const tone = toolTone(status, probing, localAllowed);
  const hint = toolHint(status, tone, localAllowed);
  return (
    <li className="onb-tool" data-tool={status.executable} data-tone={tone} title={hint}>
      <span className={`dot ${tone === 'run' ? 'run pulse' : tone}`} aria-hidden="true" />
      <span className="onb-tool-name">{status.display}</span>
      <span className="onb-tool-state">{TOOL_TONE_LABEL[tone]}</span>
      <span className="sr-only">{hint}</span>
    </li>
  );
}

type WizardPreset = 'standard' | 'strict' | 'custom';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** 放置确认面板中的操作对象：探测范围 + 工具名（只列工具 ID，不含路径、参数或任何凭据）。 */
function probeTargetText(mode: ProbeMode, executables: readonly string[]): string {
  const where = mode === 'live-remote' ? '本机与远端设备' : '本机';
  return executables.length > 0 ? `${where} · ${executables.join('、')}` : `${where}工具`;
}

/**
 * 向导卸载（关闭 / 完成 / 跳过）时收敛探针放置确认（M02）：仍有挂起的挑战或在途探测时撤销槽位所有权并清空确认状态，
 * 迟到的挑战不会在「设备与模型」页残留弹出；保留最近一次探测结果。
 */
function releaseProbePlacement(scanned: { readonly current: boolean }): void {
  const { placement, running, last } = useProbeStore.getState();
  // 只收敛本向导发起的探测（从未进入第 2 步时不触碰「设备与模型」页自己的确认）
  if (!scanned.current || (placement === null && running === null)) return;
  resetProbeStore();
  useProbeStore.setState({ last });
}

/** 第 4 步「协作方案」的提交句柄（由向导底栏的完成按钮调用）。 */
export interface PlanStepHandle {
  /**
   * 提交所选方案：不需要写入时返回 null（「自定义」或与已保存配置一致），向导立即完成；
   * 需要写入时返回保存结果（两段确认在本步内完成；取消 / 冲突 / 失败为 false，向导停留在本步）。
   */
  commit(): Promise<boolean> | null;
}

/**
 * 第 4 步「协作方案」（FE-N5）：复用 seatPresets 生成的方案卡片与「角色与席位」页的两段确认。
 * 只在第 4 步挂载——进入本步才读取设备库存与当前席位配置，前 3 步不发起这些请求。
 */
function PlanStep({ handleRef, autoSummary }: { handleRef: Ref<PlanStepHandle>; autoSummary: ReactNode }) {
  const inventory = useSeatInventory();
  const snapshot = useAliasesStore((state) => state.snapshot);
  const view = useSlotSeatsStore((state) => state.view);
  const loadSeats = useSlotSeatsStore((state) => state.load);
  const saving = useSlotSeatsStore((state) => state.saving);
  const saveError = useSlotSeatsStore((state) => state.saveError);
  const conflict = useSlotSeatsStore((state) => state.conflict);
  const clearFeedback = useSlotSeatsStore((state) => state.clearFeedback);
  const busy = useSlotSeatsStore((state) => state.saving || state.pendingConfirm !== null);
  const [choice, setChoice] = useState<SeatPresetId>('custom');

  useEffect(() => {
    void loadSeats({ force: true });
  }, [loadSeats]);
  // 离开本步（返回上一步 / 关闭向导）时放弃挂起的确认，配置保持原样
  useEffect(() => () => useSlotSeatsStore.getState().cancelPending(), []);

  const saved = useMemo(() => planFromSlots(view?.slots), [view]);
  const configured = view ? configuredSlotCount(saved) : 0;
  const presets = useMemo<SeatPreset[]>(() => {
    const built = buildSeatPresets({ inventory, aliases: snapshot ? snapshot.aliases : null, executables: snapshot?.executables ?? null });
    return built.map((preset) =>
      preset.id !== 'custom'
        ? preset
        : {
            ...preset,
            description:
              configured > 0
                ? `保留当前的席位配置（已指定 ${configured} 个槽位），之后可在「设备与模型 → 角色与席位」中调整`
                : '暂不指定，六个槽位按自动匹配；之后可在「设备与模型 → 角色与席位」中逐个指定',
          },
    );
  }, [inventory, snapshot, configured]);
  // 所选方案因库存刷新变得不可用时，回到「自定义」
  const selected = presets.find((preset) => preset.id === choice && preset.available) ?? presets.find((preset) => preset.id === 'custom');
  const effective: SeatPresetId = selected?.id ?? 'custom';
  const current = view && configured > 0 ? matchSeatPreset(saved, presets) : null;
  const plan = selected ? presetPlan(selected) : null;

  useImperativeHandle(
    handleRef,
    () => ({
      commit() {
        if (plan === null || (view !== null && plansEqual(plan, saved))) return null;
        return useSlotSeatsStore
          .getState()
          .save(plan)
          .then((outcome) => outcome === 'saved');
      },
    }),
    [plan, view, saved],
  );

  return (
    <div className="onb-plan" data-plan={effective}>
      <SeatPresetPicker
        presets={presets}
        value={effective}
        current={current}
        disabled={busy}
        onSelect={(preset) => {
          clearFeedback();
          setChoice(preset.id);
        }}
      />
      {selected?.note && (
        <p className="np-status" role="note">
          {selected.note}
        </p>
      )}
      {plan === null ? (
        autoSummary
      ) : (
        <ul className="onb-roles" aria-label="方案预览">
          {SLOT_ORDER.map((slot) => {
            const seats = plan[slot];
            return (
              <li key={slot} className="onb-role" data-slot={slot} data-tone="ok">
                <span className="dot ok" aria-hidden="true" />
                <span className="onb-role-name">{ROLE_SLOT_LABEL[slot]}</span>
                <span className="onb-role-tool">{seats.length > 0 ? seatText(seats[0], inventory) : '自动匹配'}</span>
                <span className="onb-tool-state">{seats.length > 1 ? `另 ${seats.length - 1} 个备选` : '主席位'}</span>
              </li>
            );
          })}
        </ul>
      )}
      <SlotSeatsConfirmGate inventory={inventory} className="onb-policy-confirm" />
      {conflict && (
        <p className="onb-error" role="alert">
          席位配置已在别处被修改，已重新读取最新配置；请再次点击完成，在最新版本上保存所选方案。
        </p>
      )}
      {saveError && !saving && (
        <p className="onb-error" role="alert">
          协作方案没有保存成功，请稍后重试，或选择「自定义」先完成向导。
        </p>
      )}
    </div>
  );
}

export function OnboardingWizard() {
  const base = useId();
  const titleId = `${base}-title`;
  const boxRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scannedRef = useRef(false);
  const planRef = useRef<PlanStepHandle>(null);
  const seatsBusy = useSlotSeatsStore((state) => state.saving || state.pendingConfirm !== null);
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [selection, setSelection] = useState<Record<ConsentScope, boolean>>({ ...RECOMMENDED_CONSENTS });
  const [preset, setPreset] = useState<WizardPreset>('standard');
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
  // M02：放置规则要求确认期间（挑战 / 已失效 / 携票在途）重新检测与实测一律占用，避免覆盖挂起的挑战
  const placement = useProbeStore((state) => state.placement);
  const placementOpen = isPlacementOpen(placement);
  const lockTitle = placementOpen ? '请先在确认区中确认或放弃' : undefined;
  const drivers = useCustomDriversStore((state) => state.drivers);
  const driverProbes = useCustomDriversStore((state) => state.probes);
  const loadDrivers = useCustomDriversStore((state) => state.load);
  const snapshot = useAliasesStore((state) => state.snapshot);
  const loadAliases = useAliasesStore((state) => state.load);
  const profile = usePolicyStore((state) => state.profile);
  const saving = usePolicyStore((state) => state.saving);
  const saveError = usePolicyStore((state) => state.saveError);
  const confirmingPolicy = usePolicyStore((state) => state.pendingConfirm !== null);
  const policyBusy = saving || confirmingPolicy;
  const setPolicyPreset = usePolicyStore((state) => state.setPreset);
  const access = useLocalPlacementResolver();
  const nodeStatus = useCliStatusStore((state) => state.nodes);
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
  // M02：向导卸载时收敛本向导发起的探针放置确认（不残留挂起的确认面板，迟到的挑战静默丢弃）
  useEffect(() => () => releaseProbePlacement(scannedRef), []);
  // 确认面板只在第 2 步呈现：离开第 2 步即放弃挂起的挑战（携票在途时由结果自然收敛）
  useEffect(() => {
    if (step !== 2 && scannedRef.current) useProbeStore.getState().placement?.dismiss();
  }, [step]);
  // 已有策略时以其为准：严格隔离 → 预选严格隔离；自定义规则 → 预选「保留当前自定义规则」（规则在「设备与模型」中调整）
  const profileId = profile?.id ?? null;
  const customRuleCount = profile?.id === 'custom' ? profile.rules.placementRules.length : 0;
  useEffect(() => {
    if (profileId === 'strict') setPreset('strict');
    else if (profileId === 'custom') setPreset('custom');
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
  // 远端传输（通道）在 cli_status 中以通道行出现：不算本机工具，单独以中立的传输方式呈现
  const transportIds = useMemo(() => remoteTransportIds(snapshot?.runners, nodeStatus), [snapshot, nodeStatus]);
  const tools = useMemo(
    () => (cli ?? []).filter((item) => !transportIds.has(item.executable) && !customIds.has(item.executable)),
    [cli, customIds, transportIds],
  );
  const transports = useMemo(() => (cli ?? []).filter((item) => transportIds.has(item.executable)), [cli, transportIds]);
  const liveTargets = useMemo(
    () => liveProbeTargets('local', cli, snapshot?.executables ?? null, snapshot?.runners ?? null, access),
    [cli, snapshot, access],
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
      const remote = isRemoteRunner(node?.runner);
      const status = executable ? cli?.find((item) => item.executable === executable) : undefined;
      // 远端节点：所在传输通道自检就绪，或节点上报在线，即视为可用
      const remoteReady =
        remote &&
        (cli?.some((item) => item.executable === node?.runner && item.state === 'ready') === true ||
          nodeStatus?.some((item) => item.id === node?.id && item.online === true) === true);
      const tone: ToolTone = remote
        ? remoteReady
          ? 'ok'
          : 'warn'
        : status
          ? toolTone(status, false, access(status.executable))
          : 'idle';
      return {
        id: role.id,
        label: ROLE_LABEL[role.id] ?? role.display,
        tool: `${alias?.display ?? role.default.alias}${remote ? ` · 远端 ${node?.display ?? role.default.node}` : ' · 本机'}`,
        tone,
      };
    });
  }, [snapshot, cli, nodeStatus, access]);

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
    if (policyBusy) return;
    // 「保留当前自定义规则」不提交任何变更
    if (preset !== 'custom' && (profile?.id !== preset || profile === null)) {
      const saved = await setPolicyPreset(preset);
      if (!saved) {
        // 两段确认被取消（没有保存错误）：回到当前生效的策略，用户可重新选择或返回上一步
        const current = usePolicyStore.getState();
        if (current.saveError === null && current.profile !== null) {
          setPreset(current.profile.id);
        }
        return;
      }
    }
    setStep(4);
  };

  const finish = (toCanvas: boolean): void => {
    if (seatsBusy) return;
    const done = (): void => {
      close();
      if (toCanvas) setView('canvas');
    };
    // 第 4 步选择了需要写入的协作方案：先保存（两段确认在本步内完成），成功后才完成向导；其余情况立即完成
    const pendingSave = step === 4 ? (planRef.current?.commit() ?? null) : null;
    if (pendingSave === null) {
      done();
      return;
    }
    void pendingSave.then((ok) => {
      if (ok) done();
    });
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
        {tools.map((item) => (
          <ToolItem key={item.executable} status={item} probing={scanning} />
        ))}
        {transports.map((item) => {
          const ready = item.state === 'ready';
          return (
            <li
              key={item.executable}
              className="onb-tool onb-transport"
              data-tool={item.executable}
              data-transport="true"
              data-tone={ready ? 'ok' : 'idle'}
            >
              <span className={`dot ${scanning ? 'run pulse' : ready ? 'ok' : 'idle'}`} aria-hidden="true" />
              <span className="onb-tool-name">远端通道 · {transportKindLabel(item.executable)}</span>
              <span className="onb-tool-state">{ready ? '可用' : '未连接'}</span>
            </li>
          );
        })}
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
          <button type="button" className="btn-subtle btn-sm" disabled={scanning || placementOpen} title={lockTitle} onClick={() => void probePassive()}>
            重新检测
          </button>
        )}
        {consents.live_probe === true && (
          <button
            type="button"
            className="btn-subtle btn-sm"
            disabled={running !== null || placementOpen || liveTargets.length === 0}
            title={lockTitle}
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
          {/* NEW-M02：整批实测中免确认工具在放置拦截前可能已被调用一次，确认重发整批会再次调用（与算力池确认区同文） */}
          <p className="np-confirm-detail" data-testid="live-probe-mixed">
            {LIVE_PROBE_MIXED_NOTE}
          </p>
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
      {placement && (
        <Suspense fallback={null}>
          <PlacementConfirmPanel
            state={placement}
            action={PROBE_MODE_LABEL[placement.mode]}
            target={probeTargetText(placement.mode, placement.executables)}
            liveBatch={placement.mode !== 'passive'}
          />
        </Suspense>
      )}
    </div>
  );

  const stepPolicy = (
    <div className="onb-step" data-onboarding-step="policy">
      <p className="onb-lead">
        选择安全策略。之后随时可以在「设备与模型 → 安全策略」中修改，或添加放置规则限制工具可以在哪些设备上运行。
      </p>
      <div className="pol-presets" role="radiogroup" aria-label="安全策略" aria-busy={policyBusy || undefined}>
        {(
          [
            {
              id: 'standard',
              title: '标准模式（推荐）',
              desc: '使用已配置的命令行工具；凭据默认过滤，可按工具显式配置透传。',
              icon: ShieldCheck,
            },
            {
              id: 'strict',
              title: '严格隔离模式',
              desc: '使用已配置的命令行工具，不透传已过滤的凭据变量。',
              icon: Shield,
            },
            ...(profileId === 'custom'
              ? [
                  {
                    id: 'custom',
                    title: '保留当前自定义规则',
                    desc:
                      customRuleCount > 0
                        ? `保留已配置的 ${customRuleCount} 条放置规则与透传白名单，不做任何修改。`
                        : '保留当前的自定义策略与透传白名单，不做任何修改。',
                    icon: SlidersHorizontal,
                  } as const,
                ]
              : []),
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={preset === item.id}
            className={`pol-preset${preset === item.id ? ' is-selected' : ''}`}
            data-preset={item.id}
            disabled={policyBusy}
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
      {preset !== 'custom' && customRuleCount > 0 && (
        <p className="pol-warn" data-testid="onboarding-clears-rules">
          标准模式与严格隔离不带放置规则：应用后当前 {customRuleCount} 条放置规则将被清除。
        </p>
      )}
      <PolicyConfirmGate className="onb-policy-confirm" />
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
          <strong>准备就绪 · 选择协作方案</strong>
          <p className="onb-lead">
            协作方案决定六个逻辑槽位（中控、规划、审查、综合、执行、验证）由哪些工具、在哪台设备上担任。缺少工具的方案会置灰并说明原因；
            选择「自定义」则暂不改动，之后可在「设备与模型 → 角色与席位」中随时调整。
          </p>
        </div>
      </div>
      {step === 4 && (
        <PlanStep
          handleRef={planRef}
          autoSummary={
            roleSummary.length === 0 ? (
              <p className="np-empty">角色配置尚未读取，完成后可在「设备与模型 → 角色与席位」中查看。</p>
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
            )
          }
        />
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
            <p>四步完成授权、检测、安全设置与协作方案，然后就可以发起第一次编排。</p>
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
              <button
                type="button"
                className="btn-subtle btn-sm"
                onClick={() => setStep(step === 4 ? 3 : step === 3 ? 2 : 1)}
                disabled={policyBusy || seatsBusy}
              >
                <Icon icon={ArrowLeft} size="xs" />
                上一步
              </button>
              {step === 2 && (
                <button type="button" className="btn-ink btn-sm" onClick={() => setStep(3)}>
                  下一步
                  <Icon icon={ArrowRight} size="xs" />
                </button>
              )}
              {step === 3 && (
                <button type="button" className="btn-ink btn-sm" onClick={() => void applyPolicy()} disabled={policyBusy}>
                  {saving ? '正在保存…' : confirmingPolicy ? '等待确认…' : '应用并继续'}
                  <Icon icon={ArrowRight} size="xs" />
                </button>
              )}
              {step === 4 && (
                <>
                  <button type="button" className="btn-subtle btn-sm" disabled={seatsBusy} onClick={() => finish(false)}>
                    留在工作台
                  </button>
                  <button type="button" className="btn-ink btn-sm" disabled={seatsBusy} onClick={() => finish(true)}>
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
