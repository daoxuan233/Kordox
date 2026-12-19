/**
 * drivers ·「设备与模型」中的「能力实测」页签（'nodes-modal.tab'）。
 *
 * - part = 'label'：页签标题；part = 'panel'：按设备列出各可执行程序的声明 / 实测能力（exe_caps_list）。
 * - 设备筛选与宿主双向联动：宿主的 selectedDeviceId 决定当前筛选；在本页选择设备时经 ctx.selectDevice 回写宿主。
 * - 每张卡片：「读 / 写 / 联网」能力徽章（CapabilityChips）+ 能力事实列：
 *   · 「载体」：沙箱载体类别（原生沙箱 / 包装沙箱 / 未实测 / 弱隔离）与启动方式，判定与能力徽章同源；
 *   · 「联网执行方式」：所选席位的 seat_network_get 视图——后端按载体实时判定的 enforcement 与当前档位；
 *     enforcement = none 必须如实显示「未强制执行（不受控）」，绝不显示为代理受控；
 *   · 其余能力标签与节点属性侧栏的席位徽标统一（免交互编辑 / 隔离沙箱 / 结构化输出 / 工具扩展）。
 * - 席位级联网授权：模型别名（取自别名快照中属于该程序的别名）× 设备即一个席位；4 档下拉 + 白名单主机编辑（1–128 个
 *   精确主机名）→「应用联网档位」。白名单（T2）/ 完全开放（T3）首次提交返回确认挑战后展开 ConfirmGate，确认后以同一
 *   请求标识与相同参数原样回传服务端门票（state/seatNetwork）；取消即丢弃门票、档位不变。
 * - 「重新实测」：exe_caps_probe 实测一次；服务端要求确认（CONFIRMATION_REQUIRED）时展开确认面板，用户确认后以同一
 *   请求标识原样回传服务端签发的门票（前端不自行构造摘要）。失败按统一错误卡说明。
 */

import { useCallback, useEffect, useId, useState } from 'react';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import type { AliasView, ExeCaps, ExeCapsEntry, NetworkLevel, SeatNetworkView, SeatRef } from '../../ipc/types';
import type { SlotExtensionProps } from '../../kernel/slotContexts';
import { ConfirmGate } from '../../components/common/ConfirmGate';
import {
  NETWORK_ACCESS_COPY,
  readConfirmChallenge,
  type ConfirmChallenge,
} from '../../components/common/confirmationCopy';
import { ErrorCard } from '../../components/common/ErrorCard';
import { CAPABILITY_LABEL, CARRIER_LABEL, CapabilityChips, LAUNCH_LABEL, carrierClass } from '../../components/nodes/CapabilityChips';
import { useAliasesStore } from '../../state/aliases';
import {
  DEFAULT_NETWORK_LEVEL,
  NETWORK_ENFORCEMENT_HINT,
  NETWORK_ENFORCEMENT_LABEL,
  NETWORK_HOSTS_MAX,
  NETWORK_LEVELS,
  NETWORK_LEVEL_HINT,
  NETWORK_LEVEL_LABEL,
  NETWORK_LEVEL_TIER,
  checkHostList,
  seatNetworkKey,
  useSeatNetwork,
  useSeatNetworkStore,
  type SeatNetworkEntry,
} from '../../state/seatNetwork';
import './exeCaps.css';

export const EXE_CAPS_TAB_LABEL = '能力实测';
export const REPROBE_LABEL = '重新实测';
export const CARRIER_COLUMN = '载体';
export const NETWORK_COLUMN = '联网执行方式';
export const NETWORK_APPLY_LABEL = '应用联网档位';
export const NETWORK_CONFIRM_ACTION = '变更联网档位';

type BoolCapKey = 'headlessEdit' | 'supportsFreshSession' | 'supportsJsonSchema' | 'supportsMcp' | 'readsAgentsMd';

const BOOL_CAPS: readonly BoolCapKey[] = ['headlessEdit', 'supportsFreshSession', 'supportsJsonSchema', 'supportsMcp', 'readsAgentsMd'];

function verifiedText(verified: boolean): string {
  return verified ? '已实测' : '未实测';
}

function boolCapText(cap: ExeCaps[BoolCapKey]): string {
  if (cap.declared === null) return '未知';
  return `${cap.declared ? '支持' : '不支持'}（${verifiedText(cap.verified !== null)}）`;
}

function sandboxText(cap: ExeCaps['sandbox']): string {
  if (cap.declared === null) return '未知';
  const kind = cap.declared.kind === 'none' ? '无沙箱（弱隔离）' : (CARRIER_LABEL[cap.declared.kind] ?? '其他');
  return `${kind}（${verifiedText(cap.verified !== null)}）`;
}

/** 「载体」列：与「读 / 写」徽章同源的载体分类 + 启动方式。 */
export function carrierText(caps: ExeCaps): string {
  const { value } = carrierClass(caps);
  return caps.launch ? `${value} · ${LAUNCH_LABEL[caps.launch] ?? '其他启动方式'}` : value;
}

/** 「联网执行方式」列的文字（只取后端视图，不推断）。 */
export function networkColumnText(entry: SeatNetworkEntry, hasSeat: boolean): string {
  if (!hasSeat) return '未配置模型别名';
  if (entry.view) return `${NETWORK_ENFORCEMENT_LABEL[entry.view.enforcement]} · ${NETWORK_LEVEL_LABEL[entry.view.level]}`;
  if (entry.status === 'error') return '读取失败';
  return '正在读取…';
}

function deviceLabel(deviceId: string): string {
  return deviceId === 'local' ? '本机' : deviceId;
}

function entryKey(entry: Pick<ExeCapsEntry, 'executableId' | 'deviceId'>): string {
  return JSON.stringify([entry.executableId, entry.deviceId]);
}

function newRequestId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/** 该可执行程序的模型别名：已启用的在前，再按 ID 排序。 */
function aliasesFor(aliases: readonly AliasView[], executableId: string): AliasView[] {
  return aliases
    .filter((alias) => alias.executable === executableId)
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function sameHosts(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((host, index) => host === right[index]);
}

const UNCONTROLLED_RISK = '该席位的载体无法强制执行网络限制（不受控）：所选档位只作为授权记录，实际网络访问不会被拦截。';

/* ───────────────────────── 席位联网授权 ───────────────────────── */

interface NetworkControlProps {
  seat: SeatRef;
  target: string;
  network: SeatNetworkEntry;
}

/** 单个席位的联网档位编辑（按席位挂载：切换模型别名即重置草稿）。 */
function NetworkControl({ seat, target, network }: NetworkControlProps) {
  const levelId = useId();
  const hostsId = useId();
  const hostsHintId = useId();
  const [draftLevel, setDraftLevel] = useState<NetworkLevel | null>(null);
  const [draftHosts, setDraftHosts] = useState<string | null>(null);
  const view: SeatNetworkView | null = network.view;
  const level = draftLevel ?? view?.level ?? DEFAULT_NETWORK_LEVEL;
  const hostsText = draftHosts ?? (view?.hosts ?? []).join('\n');
  const hostCheck = level === 'allowlist' ? checkHostList(hostsText) : null;
  const unchanged =
    view !== null && level === view.level && (level !== 'allowlist' || (hostCheck !== null && sameHosts(hostCheck.hosts, view.hosts)));
  const pending = network.pending;
  const ready = network.status === 'ready' && view !== null;
  const tier = NETWORK_LEVEL_TIER[level];
  // 只在用户编辑过主机列表后提示校验错误（空列表时「应用」按钮本就不可用，不抢先播报）
  const showHostError = hostCheck?.error != null && draftHosts !== null;
  const applyDisabled = !ready || network.saving || pending !== null || unchanged || (hostCheck?.error ?? null) !== null;

  const resetDraft = (): void => {
    setDraftLevel(null);
    setDraftHosts(null);
  };

  const apply = async (): Promise<void> => {
    const outcome = await useSeatNetworkStore.getState().submit(seat, level, level === 'allowlist' ? hostsText : []);
    if (outcome === 'applied') resetDraft();
  };

  const confirm = async (): Promise<void> => {
    const outcome = await useSeatNetworkStore.getState().confirm(seat);
    if (outcome === 'applied') resetDraft();
  };

  if (network.status === 'error' && !view) {
    return (
      <ErrorCard
        compact
        error={network.loadError}
        where="联网授权"
        retryMode="always"
        onRetry={() => void useSeatNetworkStore.getState().load(seat, { force: true })}
      />
    );
  }

  return (
    <>
      <div className="xc-net-row">
        <label className="np-field" htmlFor={levelId}>
          <span className="np-field-label">联网档位</span>
          <select
            id={levelId}
            value={level}
            disabled={!ready || network.saving || pending !== null}
            onChange={(event) => {
              setDraftLevel(event.target.value as NetworkLevel);
              useSeatNetworkStore.getState().dismiss(seat);
            }}
          >
            {NETWORK_LEVELS.map((item) => (
              <option key={item} value={item}>
                {NETWORK_LEVEL_LABEL[item]}
                {NETWORK_LEVEL_TIER[item] ? `（${NETWORK_LEVEL_TIER[item]?.toUpperCase()} 需确认）` : ''}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn-solid btn-sm"
          disabled={applyDisabled}
          aria-label={`${NETWORK_APPLY_LABEL} ${target}`}
          onClick={() => void apply()}
        >
          {network.saving && pending === null ? '正在提交…' : NETWORK_APPLY_LABEL}
        </button>
      </div>
      <p className="np-hint xc-level-hint" data-tier={tier ?? undefined}>
        {NETWORK_LEVEL_HINT[level]}
      </p>

      {level === 'allowlist' && (
        <div className="xc-hosts">
          <label className="np-field-label" htmlFor={hostsId}>
            白名单主机（每行一个精确主机名，1–{NETWORK_HOSTS_MAX} 个）
          </label>
          <textarea
            id={hostsId}
            value={hostsText}
            rows={3}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            placeholder={'例如：\nregistry.npmjs.org\napi.github.com'}
            disabled={network.saving || pending !== null}
            aria-invalid={showHostError || undefined}
            aria-describedby={hostsHintId}
            onChange={(event) => {
              setDraftHosts(event.target.value);
              useSeatNetworkStore.getState().dismiss(seat);
            }}
          />
          <p id={hostsHintId} className={showHostError ? 'xc-error' : 'np-field-hint'} role={showHostError ? 'alert' : undefined}>
            {showHostError
              ? hostCheck?.error
              : `已填写 ${hostCheck?.hosts.length ?? 0} / ${NETWORK_HOSTS_MAX} 个；只填写域名本身，不含协议、端口、路径或通配符。`}
          </p>
        </div>
      )}

      {view?.enforcement === 'none' && (
        <p className="xc-warn" role="note" data-testid="network-uncontrolled">
          {UNCONTROLLED_RISK}
        </p>
      )}

      {pending && (
        <ConfirmGate
          key={pending.challenge.gate.digest}
          action={NETWORK_CONFIRM_ACTION}
          target={target}
          impact={`将把联网档位设为「${NETWORK_LEVEL_LABEL[pending.level]}」${
            pending.level === 'allowlist' ? `，放行 ${pending.hosts.length} 个主机` : ''
          }。确认后以同一请求附上服务端签发的确认重新提交，授权持久生效、可随时撤销。`}
          challenge={pending.challenge}
          reasonCopy={pending.level === 'allowlist' || pending.level === 'open' ? NETWORK_ACCESS_COPY[pending.level] : undefined}
          tier={NETWORK_LEVEL_TIER[pending.level]}
          danger={pending.level === 'open'}
          risk={view?.enforcement === 'none' ? <p>{UNCONTROLLED_RISK}</p> : undefined}
          busy={network.saving}
          onCancel={() => useSeatNetworkStore.getState().cancel(seat)}
          onConfirm={confirm}
        >
          {pending.level === 'allowlist' && (
            <ul className="xc-host-list" aria-label="将放行的主机">
              {pending.hosts.map((host) => (
                <li key={host}>
                  <code>{host}</code>
                </li>
              ))}
            </ul>
          )}
        </ConfirmGate>
      )}

      {network.validation && (
        <p className="xc-error" role="alert">
          {network.validation}
        </p>
      )}
      {network.failure && <ErrorCard compact error={network.failure} where="联网授权" />}
      {network.notice && (
        <p className="np-status" role="status">
          {network.notice}
        </p>
      )}
    </>
  );
}

/* ───────────────────────── 卡片 ───────────────────────── */

interface ExeCapsCardProps {
  entry: ExeCapsEntry;
  aliases: readonly AliasView[];
  aliasesReady: boolean;
  probing: boolean;
  probeDisabled: boolean;
  onProbe: (entry: ExeCapsEntry) => void;
}

function ExeCapsCard({ entry, aliases, aliasesReady, probing, probeDisabled, onProbe }: ExeCapsCardProps) {
  const aliasFieldId = useId();
  const own = aliasesFor(aliases, entry.executableId);
  const [picked, setPicked] = useState<string | null>(null);
  const alias = own.find((item) => item.id === picked) ?? own[0] ?? null;
  const seat: SeatRef | null = alias ? { executableId: entry.executableId, aliasId: alias.id, deviceId: entry.deviceId } : null;
  const network = useSeatNetwork(seat);
  const device = deviceLabel(entry.deviceId);
  const enforcement = network.view?.enforcement;

  return (
    <li className="xc-card" data-executable={entry.executableId} data-device={entry.deviceId}>
      <div className="xc-head">
        <span className="xc-title">
          <strong>{entry.executableId}</strong> · {device}
        </span>
        <CapabilityChips caps={entry.caps} network={network.view} label={`${entry.executableId}（${device}）的隔离能力`} />
      </div>

      <dl className="dd-facts xc-facts">
        <div data-col="carrier">
          <dt>{CARRIER_COLUMN}</dt>
          <dd>{carrierText(entry.caps)}</dd>
        </div>
        <div data-col="network">
          <dt>{NETWORK_COLUMN}</dt>
          <dd
            data-enforcement={enforcement}
            className={enforcement === 'none' ? 'xc-uncontrolled' : undefined}
            title={enforcement ? NETWORK_ENFORCEMENT_HINT[enforcement] : undefined}
          >
            {networkColumnText(network, seat !== null)}
          </dd>
        </div>
        <div>
          <dt>{CAPABILITY_LABEL.sandbox}</dt>
          <dd>{sandboxText(entry.caps.sandbox)}</dd>
        </div>
        {BOOL_CAPS.map((cap) => (
          <div key={cap}>
            <dt>{CAPABILITY_LABEL[cap]}</dt>
            <dd>{boolCapText(entry.caps[cap])}</dd>
          </div>
        ))}
      </dl>

      <fieldset className="xc-net" aria-label={`联网授权 ${entry.executableId}（${device}）`}>
        <legend>席位联网授权</legend>
        {own.length === 0 ? (
          <p className="np-hint">
            {aliasesReady ? '别名快照中没有属于该程序的模型别名，暂不能设置席位联网档位。' : '正在读取模型别名…'}
          </p>
        ) : (
          <>
            <label className="np-field" htmlFor={aliasFieldId}>
              <span className="np-field-label">模型别名（席位）</span>
              <select
                id={aliasFieldId}
                value={alias?.id ?? ''}
                disabled={own.length < 2 || network.saving || network.pending !== null}
                onChange={(event) => setPicked(event.target.value)}
              >
                {own.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.id}
                    {item.enabled ? '' : '（已停用）'}
                  </option>
                ))}
              </select>
            </label>
            {seat && (
              <NetworkControl
                key={seatNetworkKey(seat)}
                seat={seat}
                target={`${entry.executableId} · ${seat.aliasId} @ ${device}`}
                network={network}
              />
            )}
          </>
        )}
      </fieldset>

      <div className="xc-actions">
        <button
          type="button"
          className="btn-subtle btn-sm"
          disabled={probeDisabled}
          aria-label={`${REPROBE_LABEL} ${entry.executableId}（${device}）`}
          onClick={() => onProbe(entry)}
        >
          {probing ? '正在实测…' : REPROBE_LABEL}
        </button>
      </div>
    </li>
  );
}

/* ───────────────────────── 面板 ───────────────────────── */

type ListState = { status: 'loading' } | { status: 'ready'; entries: ExeCapsEntry[] } | { status: 'error'; error: AppError };

interface PendingProbe {
  entry: ExeCapsEntry;
  requestId: string;
  challenge: ConfirmChallenge;
}

const NO_ALIASES: readonly AliasView[] = [];

function ExeCapsPanel({ ctx }: SlotExtensionProps<'nodes-modal.tab'>) {
  const { selectedDeviceId, selectDevice } = ctx;
  const titleId = useId();
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [probing, setProbing] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingProbe | null>(null);
  const [failure, setFailure] = useState<AppError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const aliases = useAliasesStore((state) => state.snapshot?.aliases ?? NO_ALIASES);
  const aliasStatus = useAliasesStore((state) => state.status);

  const load = useCallback(async (): Promise<void> => {
    setList({ status: 'loading' });
    try {
      const result = await Promise.resolve().then(() => ipc.exeCapsList());
      setList({ status: 'ready', entries: Array.isArray(result?.entries) ? result.entries : [] });
    } catch (error) {
      setList({ status: 'error', error: toAppError(error) });
    }
  }, []);

  useEffect(() => {
    void load();
    // 席位联网授权需要模型别名：幂等读取别名快照（已就绪 / 读取中则跳过）
    void useAliasesStore.getState().load();
  }, [load]);

  const probe = async (entry: ExeCapsEntry, ticket: PendingProbe | null): Promise<void> => {
    const key = entryKey(entry);
    const requestId = ticket?.requestId ?? newRequestId();
    setProbing(key);
    setFailure(null);
    setNotice(null);
    try {
      const updated = await ipc.exeCapsProbe({
        requestId,
        executableId: entry.executableId,
        deviceId: entry.deviceId,
        aliasId: null,
        ...(ticket ? { confirm: ticket.challenge.gate } : {}),
      });
      setPending(null);
      setList((current) =>
        current.status === 'ready'
          ? { status: 'ready', entries: current.entries.map((item) => (entryKey(item) === key ? updated : item)) }
          : current,
      );
      setNotice(`已重新实测 ${entry.executableId}（${deviceLabel(entry.deviceId)}）`);
    } catch (raw) {
      const error = toAppError(raw);
      const challenge = ticket ? null : readConfirmChallenge(error);
      if (challenge) {
        setPending({ entry, requestId, challenge });
      } else {
        setPending(null);
        setFailure(error);
      }
    } finally {
      setProbing(null);
    }
  };

  const entries = list.status === 'ready' ? list.entries : [];
  const devices = [...new Set(entries.map((entry) => entry.deviceId))];
  const shown = selectedDeviceId === null ? entries : entries.filter((entry) => entry.deviceId === selectedDeviceId);
  const aliasesReady = aliasStatus === 'ready' || aliasStatus === 'error';

  return (
    <section className="np-section" aria-labelledby={titleId} data-testid="exe-caps-panel">
      <div className="np-section-head">
        <h3 id={titleId}>可执行程序能力</h3>
      </div>
      <p className="np-hint">
        列出每台设备上已发现的可执行程序声明的能力、实测情况与执行载体；「{REPROBE_LABEL}」会在该设备上运行一次能力探测。
        联网档位按席位（模型别名 × 设备）授权，「{NETWORK_COLUMN}」显示后端对该席位的实际执行方式。
      </p>

      {list.status === 'loading' && (
        <p className="np-status" role="status" aria-busy="true">
          正在读取能力记录…
        </p>
      )}
      {list.status === 'error' && (
        <ErrorCard compact error={list.error} where="能力实测" onRetry={() => void load()} retryMode="always" />
      )}

      {list.status === 'ready' && (
        <>
          <div className="remedy-row" role="group" aria-label="按设备筛选">
            <button
              type="button"
              className="btn-subtle btn-sm"
              aria-pressed={selectedDeviceId === null}
              onClick={() => selectDevice(null)}
            >
              全部设备
            </button>
            {devices.map((deviceId) => (
              <button
                key={deviceId}
                type="button"
                className="btn-subtle btn-sm"
                data-device={deviceId}
                aria-pressed={selectedDeviceId === deviceId}
                onClick={() => selectDevice(selectedDeviceId === deviceId ? null : deviceId)}
              >
                {deviceLabel(deviceId)}
              </button>
            ))}
          </div>

          {shown.length === 0 ? (
            <p className="np-empty">
              {selectedDeviceId === null ? '尚未发现任何可执行程序。' : '所选设备上没有已发现的可执行程序。'}
            </p>
          ) : (
            <ul className="xc-list" aria-label="可执行程序能力列表">
              {shown.map((entry) => {
                const key = entryKey(entry);
                return (
                  <ExeCapsCard
                    key={key}
                    entry={entry}
                    aliases={aliases}
                    aliasesReady={aliasesReady}
                    probing={probing === key}
                    probeDisabled={probing !== null || pending !== null}
                    onProbe={(item) => void probe(item, null)}
                  />
                );
              })}
            </ul>
          )}
        </>
      )}

      {pending && (
        <ConfirmGate
          key={pending.challenge.gate.digest}
          action={REPROBE_LABEL}
          target={`${pending.entry.executableId} @ ${deviceLabel(pending.entry.deviceId)}`}
          impact="将在该设备上运行一次能力探测，并更新能力记录。确认后以同一请求附上服务端签发的确认重新提交。"
          challenge={pending.challenge}
          busy={probing !== null}
          onCancel={() => setPending(null)}
          onConfirm={() => probe(pending.entry, pending)}
        />
      )}
      {failure && <ErrorCard compact error={failure} where={REPROBE_LABEL} />}
      {notice && (
        <p className="np-status" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}

export default function ExeCapsTab({ ctx }: SlotExtensionProps<'nodes-modal.tab'>) {
  if (ctx.part === 'label') return <>{EXE_CAPS_TAB_LABEL}</>;
  return <ExeCapsPanel ctx={ctx} />;
}
