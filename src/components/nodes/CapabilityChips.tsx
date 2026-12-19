/**
 * 能力徽章（FE-N3）：统一渲染席位的「读 / 写 / 联网」隔离能力，并集中维护能力标签文案（与节点属性侧栏的
 * 「槽位与执行席位」徽标一致：免交互编辑 / 隔离沙箱 / 结构化输出 / 工具扩展）。
 *
 * 分类只取自既有数据，不推断、不虚报：
 * - 读 / 写：取自 exe_caps 的沙箱声明与实测（ExeCaps.sandbox；写入另看免交互编辑能力）——
 *   · 原生沙箱：工具自带操作系统级沙箱，且已在该设备上实测；
 *   · 包装沙箱：由 Kordox 以操作系统沙箱包裹运行，且已实测；
 *   · 未实测：声明了沙箱但尚未在该设备上实测（调度时按未验证处理，写入前需实测或席位授权）；
 *   · 弱隔离：没有可用的沙箱——读取不受隔离限制，写入需席位级授权且运行期标记弱隔离；
 *   · 不支持（仅写）：工具声明不支持免交互编辑；没有能力记录或声明缺失时为「未知」。
 * - 联网：取自 seat_network_get 的 enforcement（后端按载体实时判定）——
 *   · 代理受控（proxy）：流量经 Kordox 代理按档位放行 / 拒绝并审计；
 *   · 原生开关（native-flag）：由工具自身的联网开关限制，Kordox 不核验流量；
 *   · 不受控（none）：未强制执行，所选档位只作授权记录；未知取值同样按不受控展示（宁可示弱，绝不虚报）；
 *   · 未读取：尚未读取或尚未选定席位（模型别名）。
 * 样式复用全局 `.pill-badge`（ok / warn / err / sig）与「设备与模型」的 `.np-chips` 排列。
 */

import type { ExeCaps, LaunchKind, NetworkEnforcement, NetworkLevel, SandboxCap, SeatNetworkView } from '../../ipc/types';

/* ───────────────────────── 统一文案 ───────────────────────── */

/** 席位能力的统一标签（「能力实测」页签与席位徽标共用同一套用词）。 */
export const CAPABILITY_LABEL = {
  headlessEdit: '免交互编辑',
  sandbox: '隔离沙箱',
  supportsFreshSession: '全新会话',
  supportsJsonSchema: '结构化输出',
  supportsMcp: '工具扩展',
  readsAgentsMd: '读取项目说明文件',
} as const satisfies Readonly<Record<Exclude<keyof ExeCaps, 'deliveries' | 'launch'>, string>>;

/** 沙箱载体类别（ExeCaps.sandbox.declared.kind）。 */
export const CARRIER_LABEL: Readonly<Record<SandboxCap['kind'], string>> = {
  native: '原生沙箱',
  wrappable: '包装沙箱',
  none: '弱隔离',
};

/** 启动方式（ExeCaps.launch；不含任何路径）。 */
export const LAUNCH_LABEL: Readonly<Record<LaunchKind, string>> = {
  direct: '直接启动',
  nodeScript: 'Node 脚本启动',
  batchFallback: '批处理回退启动',
};

/** 联网执行方式（SeatNetworkView.enforcement）的徽章用词。 */
export const ENFORCEMENT_CHIP_LABEL: Readonly<Record<NetworkEnforcement, string>> = {
  proxy: '代理受控',
  'native-flag': '原生开关',
  none: '不受控',
};

/* ───────────────────────── 分类 ───────────────────────── */

export type CapabilityChipKey = 'read' | 'write' | 'network';

export type CapabilityClass =
  | 'native'
  | 'wrapped'
  | 'unverified'
  | 'weak'
  | 'unsupported'
  | 'proxy'
  | 'native-flag'
  | 'uncontrolled'
  | 'unknown';

export type CapabilityTone = 'ok' | 'warn' | 'err' | 'sig' | 'muted';

export interface CapabilityChip {
  key: CapabilityChipKey;
  /** 「读」「写」「联网」。 */
  label: string;
  /** 分类用词（如「原生沙箱」「包装沙箱（未实测）」「不受控」）。 */
  value: string;
  kind: CapabilityClass;
  tone: CapabilityTone;
  /** 一句话说明（悬停提示与读屏）。 */
  hint: string;
}

const CHIP_LABEL: Readonly<Record<CapabilityChipKey, string>> = { read: '读', write: '写', network: '联网' };

const KNOWN_ENFORCEMENT: readonly NetworkEnforcement[] = ['proxy', 'native-flag', 'none'];

/** 沙箱载体分类（读 / 写共用的判定；不含免交互编辑）。 */
export function carrierClass(caps: ExeCaps | null): { kind: CapabilityClass; value: string } {
  const declared = caps?.sandbox.declared ?? null;
  if (declared === null) return { kind: 'unknown', value: '未知' };
  if (declared.kind === 'none') return { kind: 'weak', value: CARRIER_LABEL.none };
  const label = CARRIER_LABEL[declared.kind] ?? '其他沙箱';
  if (caps?.sandbox.verified == null) return { kind: 'unverified', value: `${label}（未实测）` };
  return { kind: declared.kind === 'native' ? 'native' : 'wrapped', value: label };
}

const CARRIER_TONE: Readonly<Partial<Record<CapabilityClass, CapabilityTone>>> = {
  native: 'ok',
  wrapped: 'ok',
  unverified: 'warn',
  weak: 'err',
};

const READ_HINT: Readonly<Partial<Record<CapabilityClass, string>>> = {
  native: '只读运行由工具自带的操作系统沙箱限制，已在该设备上实测。',
  wrapped: '只读运行由 Kordox 以操作系统沙箱包裹，已在该设备上实测。',
  unverified: '声明了沙箱，但尚未在该设备上实测。',
  weak: '没有可用的沙箱：只读运行时进程仍可读取本机其他文件。',
  unknown: '没有该设备上的能力记录。',
};

const WRITE_HINT: Readonly<Partial<Record<CapabilityClass, string>>> = {
  native: '写入在工具自带的操作系统沙箱中进行，已在该设备上实测。',
  wrapped: '写入由 Kordox 以操作系统沙箱包裹，已在该设备上实测。',
  unverified: '声明了沙箱，但尚未实测：写入前需先实测或经席位授权。',
  weak: '没有可用的沙箱：写入需席位级授权，运行期标记为弱隔离。',
  unsupported: '该工具声明不支持免交互编辑，不能承担写入任务。',
  unknown: '没有该设备上的能力记录。',
};

/** 「读」徽章。 */
export function readChip(caps: ExeCaps | null): CapabilityChip {
  const { kind, value } = carrierClass(caps);
  return { key: 'read', label: CHIP_LABEL.read, value, kind, tone: CARRIER_TONE[kind] ?? 'muted', hint: READ_HINT[kind] ?? '' };
}

/** 「写」徽章：工具声明不支持免交互编辑时为「不支持」，否则按沙箱载体分类。 */
export function writeChip(caps: ExeCaps | null): CapabilityChip {
  if (caps?.headlessEdit.declared === false) {
    return { key: 'write', label: CHIP_LABEL.write, value: '不支持', kind: 'unsupported', tone: 'muted', hint: WRITE_HINT.unsupported ?? '' };
  }
  const { kind, value } = carrierClass(caps);
  return { key: 'write', label: CHIP_LABEL.write, value, kind, tone: CARRIER_TONE[kind] ?? 'muted', hint: WRITE_HINT[kind] ?? '' };
}

const LEVEL_WORD: Readonly<Record<NetworkLevel, string>> = {
  off: '禁止联网',
  api: '仅模型接口',
  allowlist: '白名单主机',
  open: '完全开放',
};

/** 「联网」徽章：只按后端判定的 enforcement 分类；none 与未知取值一律如实显示「不受控」。 */
export function networkChip(network: Pick<SeatNetworkView, 'enforcement' | 'level'> | null | undefined): CapabilityChip {
  if (!network) {
    return { key: 'network', label: CHIP_LABEL.network, value: '未读取', kind: 'unknown', tone: 'muted', hint: '尚未读取该席位的联网策略。' };
  }
  const enforcement: NetworkEnforcement = KNOWN_ENFORCEMENT.includes(network.enforcement) ? network.enforcement : 'none';
  const level = LEVEL_WORD[network.level] ?? network.level;
  if (enforcement === 'proxy') {
    return {
      key: 'network', label: CHIP_LABEL.network, value: ENFORCEMENT_CHIP_LABEL.proxy, kind: 'proxy', tone: 'ok',
      hint: `当前档位「${level}」：网络流量经 Kordox 代理放行或拒绝，并记录审计。`,
    };
  }
  if (enforcement === 'native-flag') {
    return {
      key: 'network', label: CHIP_LABEL.network, value: ENFORCEMENT_CHIP_LABEL['native-flag'], kind: 'native-flag', tone: 'sig',
      hint: `当前档位「${level}」：由工具自身的联网开关限制，Kordox 不核验实际流量。`,
    };
  }
  return {
    key: 'network', label: CHIP_LABEL.network, value: ENFORCEMENT_CHIP_LABEL.none, kind: 'uncontrolled', tone: 'err',
    hint: `未强制执行：该载体无法限制网络，当前档位「${level}」只作授权记录，实际网络访问不受控。`,
  };
}

/** 三枚徽章（顺序固定：读 → 写 → 联网）。 */
export function capabilityChips(caps: ExeCaps | null, network?: Pick<SeatNetworkView, 'enforcement' | 'level'> | null): CapabilityChip[] {
  return [readChip(caps), writeChip(caps), networkChip(network)];
}

/* ───────────────────────── 组件 ───────────────────────── */

const TONE_CLASS: Readonly<Record<CapabilityTone, string>> = {
  ok: ' ok',
  warn: ' warn',
  err: ' err',
  sig: ' sig',
  muted: '',
};

export interface CapabilityChipsProps {
  /** 该（可执行程序, 设备）的能力记录；null = 没有记录。 */
  caps: ExeCaps | null;
  /** 席位的联网视图；缺省 / null = 未读取。 */
  network?: Pick<SeatNetworkView, 'enforcement' | 'level'> | null;
  /** 只渲染部分徽章（缺省三枚全部）。 */
  only?: readonly CapabilityChipKey[];
  /** 列表的无障碍名称。 */
  label?: string;
  className?: string;
}

export function CapabilityChips({ caps, network = null, only, label = '隔离能力', className }: CapabilityChipsProps) {
  const chips = capabilityChips(caps, network).filter((chip) => !only || only.includes(chip.key));
  return (
    <span className={`np-chips cap-chips${className ? ` ${className}` : ''}`} role="list" aria-label={label} data-testid="capability-chips">
      {chips.map((chip) => (
        <span
          key={chip.key}
          role="listitem"
          className={`pill-badge cap-chip${TONE_CLASS[chip.tone]}`}
          data-cap={chip.key}
          data-kind={chip.kind}
          title={chip.hint}
        >
          <span className="cap-chip-key">{chip.label}</span>
          <span className="sr-only">：</span>
          <span className="cap-chip-value">{chip.value}</span>
        </span>
      ))}
    </span>
  );
}

export default CapabilityChips;
