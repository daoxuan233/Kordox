/**
 * companion ·「设备与模型」第 5 页签「手机远程」（'nodes-modal.tab'，原型 D1；懒块预算 companionTab ≤ 18,000 B gzip，
 * 含 qr.ts 与 companion.css）。
 *
 * ① 网关开关 + 防休眠状态（明示「合盖仍会睡眠」）；② 路径：LAN / Tailnet WSS / 中继（默认关；首次开启须在官方 /
 * 自托管二选一并确认中继可见的元数据，M2-UD-06；网关未配备官方中继地址时官方选项置灰并引导改用自托管）；③ 添加
 * 手机：120 s 二维码 → 双端 6 位 SAS 并排比对 → 授权表单（项目白名单、档位上限（t3_full 收在「高级」）、是否允许
 * 下发新任务、单任务预算封顶、四项危险能力逐项风险明示与知情勾选；默认最小权限 t1 / 不允许下发 / 仅命令审批 /
 * 200,000 tokens）；④ 设备列表（最近路径、在线、通行密钥、计数器回退标红、编辑 / 吊销 / 一键吊销全部，后者按
 * 已配对设备数（含离线）展示）；⑤ require_webauthn_t2 置灰并标注「M2 强制开启」；⑥ 演示模式：地址与设备 ID 掩码；
 * ⑦ 页脚网关版本与提交短哈希。
 *
 * 数据与写操作全部经 ./api（UI-5：档位 / 权限 / 设备状态以服务端为准）；确认文案复用 CONFIRM_REASON_COPY。
 * 网关未下发的设备授权（`policyKnown: false`）显示为「未知」，编辑时明示整体覆盖。新设备授权：网关回传设备 ID 时
 * 写入所选授权，写入失败立即吊销该设备再报错（绝不把所选受限授权静默留成默认授权）；未回传时不写授权，提交前
 * 即明示先按默认最小权限接入，所选授权与默认不同时完成后给出告警。
 */

import './companion.css';
import { useCallback, useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { CONFIRM_REASON_COPY } from '../../components/common/confirmationCopy';
import { AppError, toAppError } from '../../ipc/errors';
import type { SlotExtensionProps } from '../../kernel/slotContexts';
import { useWorkspaceStore } from '../../state/projects';
import {
  DEFAULT_DEVICE_GRANTS,
  RELAY_METADATA_NOTE,
  RISKY_GRANTS,
  companionErrorText as errorText,
  companionDeviceRevoke,
  companionDeviceUpdate,
  companionDevicesList,
  companionDevicesRevokeAll,
  companionGatewaySet,
  companionPairAbort,
  companionPairConfirm,
  companionPairStart,
  companionSettingsSet,
  companionStatus,
  subscribeCompanionStatus,
  type CompanionDeviceGrants,
  type CompanionDeviceView,
  type CompanionGrant,
  type CompanionPairBeginRes,
  type CompanionPath,
  type CompanionStatus,
  type DeviceTier,
  type RelayKind,
} from './api';
import { encodeQr, qrSvgPath } from './qr';

export { RELAY_METADATA_NOTE };
export const COMPANION_TAB_LABEL = '手机远程';
export const LID_SLEEP_NOTE = '合盖仍会睡眠';
export const WEBAUTHN_FORCED_LABEL = 'M2 强制开启';
/** 网关未回传新设备 ID 且所选授权即默认最小权限：所选授权无法写给确定的设备，不做猜测。 */
export const PAIRED_DEFAULT_POLICY_NOTE =
  '已添加手机。网关未返回新设备 ID，所选授权尚未写入：该手机暂按默认最小权限接入，上线后可在「已配对的手机」中编辑授权。';
/** 网关未回传新设备 ID 且所选授权与默认最小权限不同（如降级到 T0）：所选授权未生效，以告警明示。 */
export const PAIRED_GRANTS_DEFERRED_NOTE =
  '注意：所选授权尚未生效。网关未返回新设备 ID，这台手机目前按默认最小权限接入，与你所选的授权不同；请在它首次上线后于「已配对的手机」中点击「编辑」写入所选授权。';
/** 配对授权表单提交前的说明（网关可能不回传新设备 ID）。 */
export const PAIR_GRANTS_PENDING_HINT =
  '网关未返回新设备 ID 时，确认后将先按默认最小权限接入，自定义授权在设备首次上线后于列表点击编辑写入。';
/** 新设备授权写入失败，已吊销刚配对的手机。 */
export const PAIR_GRANTS_FAILED_REVOKED = '所选授权写入失败，已吊销刚配对的手机，请重新添加';
/** 新设备授权写入失败且吊销也失败：该手机仍按默认授权接入，须立即手动吊销。 */
export const PAIR_GRANTS_FAILED_NOT_REVOKED =
  '所选授权写入失败，且未能吊销刚配对的手机：它仍按默认授权接入，请立即在「已配对的手机」中吊销';
/** 网关未配备官方中继地址：官方中继必然开启失败，引导改用自托管中继。 */
export const OFFICIAL_RELAY_UNAVAILABLE_NOTE = '当前构建未配备官方中继服务地址，请选用自托管中继（wss://）。';
const POLICY_UNKNOWN_NOTE = '网关暂未提供这台手机当前的授权；保存后将以下方设置整体覆盖。';

const PATH_NAME: Readonly<Record<CompanionPath, string>> = { lan: 'LAN', tailnet: 'Tailnet', relay: '中继' };

const TIER_LABEL: Readonly<Record<DeviceTier, string>> = {
  t0: 'T0 · 只读',
  t1: 'T1 · 常规确认',
  t2: 'T2 · 敏感操作（需通行密钥）',
  t3_guarded: 'T3 · 部分高风险（需屏幕确认码）',
  t3_full: 'T3 · 全部高风险',
};
const BASIC_TIERS: readonly DeviceTier[] = ['t0', 't1', 't2', 't3_guarded'];

/** 四项危险能力：标题与风险说明优先复用确认文案（CONFIRM_REASON_COPY），只补充与手机授权相关的一句。 */
const RISK_COPY: Readonly<Record<(typeof RISKY_GRANTS)[number], { title: string; risk: string }>> = {
  direct_write_dispatch: {
    title: `允许${CONFIRM_REASON_COPY.unsandboxed_write.title}派发`,
    risk: `${CONFIRM_REASON_COPY.unsandboxed_write.detail}该手机可直接发起这类任务。`,
  },
  discard_without_snapshot: {
    title: `允许${CONFIRM_REASON_COPY.discard_worktree.title}且不建快照`,
    risk: `${CONFIRM_REASON_COPY.discard_worktree.detail}不建快照意味着丢弃后无法回滚。`,
  },
  force_out_of_scope_merge: {
    title: `允许强制${CONFIRM_REASON_COPY.out_of_scope_merge.title}`,
    risk: `${CONFIRM_REASON_COPY.out_of_scope_merge.detail}强制合入时由该手机确认越界路径。`,
  },
  budget_override: {
    title: '允许提高运行预算',
    risk: '运行超出预算时，该手机可直接提高预算上限，任务会继续消耗 tokens。',
  },
};

/** 演示模式掩码：保留前 3 个字符，其余以圆点代替（最多 8 个）。 */
export function maskText(text: string, on: boolean): string {
  if (!on) return text;
  return text.length <= 3 ? '•••' : `${text.slice(0, 3)}${'•'.repeat(Math.min(8, text.length - 3))}`;
}

/** 两组授权是否等价（项目与能力按集合比较）。 */
function sameGrants(a: CompanionDeviceGrants, b: CompanionDeviceGrants): boolean {
  const sameSet = (x: readonly string[], y: readonly string[]) => {
    const set = new Set(x);
    return set.size === new Set(y).size && y.every((item) => set.has(item));
  };
  return (
    a.tierMax === b.tierMax &&
    a.allowTaskDispatch === b.allowTaskDispatch &&
    a.maxTaskBudgetTokens === b.maxTaskBudgetTokens &&
    sameSet(a.grants, b.grants) &&
    sameSet(a.scopes, b.scopes)
  );
}

/**
 * 写入新配对设备的授权。写入失败时立即吊销该设备再抛出（绝不把所选受限授权静默留成默认授权）；吊销也失败时明示
 * 该手机仍按默认授权接入、须手动吊销。沿用写入失败的原始错误码（错误目录标题不变），说明里附网关原始信息。
 */
async function writePairedGrants(deviceId: string, grants: CompanionDeviceGrants): Promise<void> {
  try {
    await companionDeviceUpdate({ deviceId, ...grants });
  } catch (error) {
    let revoked = true;
    try {
      await companionDeviceRevoke(deviceId);
    } catch {
      revoked = false;
    }
    const cause = toAppError(error);
    const lead = revoked ? PAIR_GRANTS_FAILED_REVOKED : PAIR_GRANTS_FAILED_NOT_REVOKED;
    throw new AppError(cause.code, cause.message ? `${lead}（${cause.message}）` : lead, { detail: cause.detail, cause });
  }
}

const isWarning = (value: unknown): value is { readonly warn: string } =>
  typeof value === 'object' && value !== null && typeof (value as { warn?: unknown }).warn === 'string';

function Switch(props: { label: ReactNode; checked: boolean; disabled?: boolean; onChange: (next: boolean) => void; testId?: string }) {
  return (
    <label className="cmp-switch">
      <input
        type="checkbox"
        role="switch"
        checked={props.checked}
        disabled={props.disabled}
        data-testid={props.testId}
        onChange={(event) => props.onChange(event.target.checked)}
      />
      <span>{props.label}</span>
    </label>
  );
}

/* ───────────── 授权表单（新增手机 / 编辑设备共用） ───────────── */

interface GrantsFormProps {
  initial: CompanionDeviceGrants;
  busy: boolean;
  submitLabel: string;
  onSubmit: (grants: CompanionDeviceGrants) => void;
  onCancel: () => void;
}

export function GrantsForm({ initial, busy, submitLabel, onSubmit, onCancel }: GrantsFormProps) {
  const projects = useWorkspaceStore((state) => state.projects);
  const [scopes, setScopes] = useState<readonly string[]>(initial.scopes);
  const [tierMax, setTierMax] = useState<DeviceTier>(initial.tierMax);
  const [allowTaskDispatch, setAllowTaskDispatch] = useState(initial.allowTaskDispatch);
  const [budget, setBudget] = useState(String(initial.maxTaskBudgetTokens));
  const [grants, setGrants] = useState<readonly CompanionGrant[]>(initial.grants);
  const [acks, setAcks] = useState<readonly CompanionGrant[]>(initial.grants);
  const tierName = useId();

  const budgetValue = /^\d{1,12}$/.test(budget.trim()) ? Number(budget.trim()) : null;
  const unacked = RISKY_GRANTS.filter((grant) => grants.includes(grant) && !acks.includes(grant));
  const toggle = (list: readonly CompanionGrant[], grant: CompanionGrant, on: boolean) =>
    on ? [...list.filter((item) => item !== grant), grant] : list.filter((item) => item !== grant);

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (busy || budgetValue === null || unacked.length > 0) return;
    onSubmit({ scopes, tierMax, grants, allowTaskDispatch, maxTaskBudgetTokens: budgetValue });
  };

  const tierRadio = (tier: DeviceTier) => (
    <label key={tier} className="cmp-choice">
      <input type="radio" name={tierName} value={tier} checked={tierMax === tier} onChange={() => setTierMax(tier)} />
      <span>{TIER_LABEL[tier]}</span>
    </label>
  );

  return (
    <form className="cmp-form" aria-label="手机授权" data-testid="companion-grants-form" onSubmit={submit}>
      <fieldset>
        <legend>可访问的项目</legend>
        {projects.length === 0 && <p className="cmp-muted">当前没有项目。</p>}
        {projects.map((project) => (
          <label key={project.id} className="cmp-choice">
            <input
              type="checkbox"
              checked={scopes.includes(project.id)}
              onChange={(event) =>
                setScopes(event.target.checked ? [...scopes, project.id] : scopes.filter((id) => id !== project.id))
              }
            />
            <span>{project.name}</span>
          </label>
        ))}
      </fieldset>

      <fieldset>
        <legend>最高操作档位</legend>
        {BASIC_TIERS.map(tierRadio)}
        <details className="cmp-advanced" open={tierMax === 't3_full'}>
          <summary>高级</summary>
          {tierRadio('t3_full')}
          <p className="cmp-warn">全部高风险操作都可以从手机发起，请只授予你完全信任且由你本人保管的手机。</p>
        </details>
      </fieldset>

      <fieldset>
        <legend>任务与预算</legend>
        <label className="cmp-choice">
          <input
            type="checkbox"
            name="allowTaskDispatch"
            checked={allowTaskDispatch}
            onChange={(event) => setAllowTaskDispatch(event.target.checked)}
          />
          <span>允许该手机下发新任务</span>
        </label>
        <label className="cmp-field">
          <span>单任务预算封顶（tokens，0 = 不限）</span>
          <input
            name="maxTaskBudgetTokens"
            inputMode="numeric"
            value={budget}
            aria-invalid={budgetValue === null}
            onChange={(event) => setBudget(event.target.value)}
          />
        </label>
        {budgetValue === 0 && (
          <p className="cmp-warn" role="note">
            不限预算：该手机下发的任务不受单任务预算封顶约束，可能持续消耗大量 tokens。
          </p>
        )}
      </fieldset>

      <fieldset>
        <legend>能力</legend>
        <label className="cmp-choice">
          <input
            type="checkbox"
            name="command_approval"
            checked={grants.includes('command_approval')}
            onChange={(event) => setGrants(toggle(grants, 'command_approval', event.target.checked))}
          />
          <span>审批命令与决策（基础能力）</span>
        </label>
        {RISKY_GRANTS.map((grant) => {
          const on = grants.includes(grant);
          return (
            <div key={grant} className="cmp-risk" data-grant={grant}>
              <label className="cmp-choice">
                <input
                  type="checkbox"
                  name={grant}
                  checked={on}
                  onChange={(event) => {
                    setGrants(toggle(grants, grant, event.target.checked));
                    setAcks(toggle(acks, grant, false));
                  }}
                />
                <span>{RISK_COPY[grant].title}</span>
              </label>
              <p className="cmp-warn">{RISK_COPY[grant].risk}</p>
              {on && (
                <label className="cmp-choice">
                  <input
                    type="checkbox"
                    name={`${grant}-ack`}
                    checked={acks.includes(grant)}
                    onChange={(event) => setAcks(toggle(acks, grant, event.target.checked))}
                  />
                  <span>我已了解上述风险，仍授予该能力</span>
                </label>
              )}
            </div>
          );
        })}
        <label className="cmp-choice cmp-locked" title="M2 中所有 T2 操作都必须经通行密钥验证，不可关闭">
          <input type="checkbox" name="require_webauthn_t2" checked disabled aria-disabled="true" readOnly />
          <span>T2 操作需通行密钥验证</span>
          <span className="cmp-badge">{WEBAUTHN_FORCED_LABEL}</span>
        </label>
      </fieldset>

      {unacked.length > 0 && <p className="cmp-warn">请先逐项勾选已授予危险能力的风险确认。</p>}
      <div className="cmp-actions">
        <button type="button" className="btn-subtle btn-sm" onClick={onCancel} disabled={busy}>
          取消
        </button>
        <button type="submit" className="btn-solid btn-sm" disabled={busy || budgetValue === null || unacked.length > 0}>
          {submitLabel}
        </button>
      </div>
    </form>
  );
}

/* ───────────── 二维码 ───────────── */

function PairingQr({ payload }: { payload: string }) {
  const code = useMemo(() => encodeQr(payload, { ecc: 'M' }), [payload]);
  const dim = code.size + 8;
  return (
    <div className="cmp-qr" data-theme="light" data-qr-version={code.version}>
      <svg viewBox={`0 0 ${dim} ${dim}`} role="img" aria-label="配对二维码" shapeRendering="crispEdges">
        <path d={qrSvgPath(code)} />
      </svg>
    </div>
  );
}

/* ───────────── 页签面板 ───────────── */

type PairStep = { kind: 'idle' } | { kind: 'qr'; begin: CompanionPairBeginRes } | { kind: 'grants'; begin: CompanionPairBeginRes };

function CompanionPanel({ projectId }: { projectId: string }) {
  const [status, setStatus] = useState<CompanionStatus | null>(null);
  const [devices, setDevices] = useState<readonly CompanionDeviceView[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; warn: boolean } | null>(null);
  const [demo, setDemo] = useState(false);
  const [pair, setPair] = useState<PairStep>({ kind: 'idle' });
  const [now, setNow] = useState(() => Date.now());
  const [relayDraft, setRelayDraft] = useState<{ kind: RelayKind | null; url: string; ack: boolean } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | 'all' | null>(null);

  const reloadDevices = useCallback(async (): Promise<void> => {
    try {
      setDevices(await companionDevicesList());
    } catch (err) {
      setError(errorText(err));
    }
  }, []);

  useEffect(() => {
    let alive = true;
    const off = subscribeCompanionStatus((next) => {
      if (alive) setStatus(next);
    });
    companionStatus().then(
      (next) => {
        if (alive) setStatus(next);
      },
      (err: unknown) => {
        if (alive) setError(errorText(err));
      },
    );
    return () => {
      alive = false;
      off();
    };
  }, []);

  // 挂载时与设备数 / 在线会话数 / 当前路径变化（配对、吊销、上线下线、切换路径）时刷新设备列表
  const deviceCount = status?.devices ?? 0;
  const sessionCount = status?.sessions ?? 0;
  const activePath = status?.activePath ?? null;
  useEffect(() => {
    void reloadDevices();
  }, [deviceCount, sessionCount, activePath, reloadDevices]);

  useEffect(() => {
    if (pair.kind !== 'qr') return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pair.kind]);

  /** 执行写操作；action 返回字符串（或 `{ warn }` 告警）时以其作为完成提示（覆盖 done）。 */
  const run = async (action: () => Promise<unknown>, done?: string): Promise<boolean> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await action();
      if (isWarning(result)) setNotice({ text: result.warn, warn: true });
      else if (typeof result === 'string') setNotice({ text: result, warn: false });
      else if (done) setNotice({ text: done, warn: false });
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (status === null) {
    return (
      <p className="np-status" role="status" aria-busy="true">
        {error ?? '正在读取手机网关状态…'}
      </p>
    );
  }

  const { settings } = status;
  const pairing = pair.kind === 'idle' ? null : status.pairing?.pairingId === pair.begin.pairingId ? status.pairing : null;
  const remaining = pair.kind === 'qr' ? Math.max(0, Math.ceil((pair.begin.expiresAt - now) / 1000)) : 0;
  const expired = pair.kind === 'qr' && (remaining === 0 || pairing?.state === 'expired');
  const sas = pair.kind === 'qr' && pairing?.state === 'handshaken' ? pairing.sas : null;
  const live = devices.filter((device) => device.revokedAt === null);

  const startPairing = (): void => {
    void run(async () => {
      const begin = await companionPairStart();
      setNow(Date.now());
      setPair({ kind: 'qr', begin });
    });
  };
  const abortPairing = (): void => {
    if (pair.kind === 'idle') return;
    const { pairingId } = pair.begin;
    setPair({ kind: 'idle' });
    void run(() => companionPairAbort(pairingId));
  };
  const finishPairing = (grants: CompanionDeviceGrants): void => {
    if (pair.kind !== 'grants') return;
    const { pairingId } = pair.begin;
    void run(async () => {
      const { deviceId } = await companionPairConfirm({ pairingId, sasMatches: true });
      // 配对已确认（配对 ID 随之失效）：无论授权写入结果如何都回到初始态
      setPair({ kind: 'idle' });
      try {
        if (deviceId) await writePairedGrants(deviceId, grants);
      } finally {
        await reloadDevices();
      }
      if (deviceId) return undefined;
      return sameGrants(grants, DEFAULT_DEVICE_GRANTS) ? PAIRED_DEFAULT_POLICY_NOTE : { warn: PAIRED_GRANTS_DEFERRED_NOTE };
    }, '已添加手机');
  };

  const setRelay = (on: boolean): void => {
    if (on && settings.relayConsentedAt === null) {
      setRelayDraft({ kind: null, url: '', ack: false });
      return;
    }
    void run(() => companionSettingsSet({ relayEnabled: on }));
  };
  const relayUrl = relayDraft?.url.trim() ?? '';
  const relayUrlOk = /^wss:\/\/[^\s]+$/i.test(relayUrl) && new TextEncoder().encode(relayUrl).length <= 512;
  // 官方中继地址由网关下发；未下发时开启官方中继必然失败，官方选项置灰（两个选项仍展示）
  const officialRelayUrl = settings.relayKind === 'official' && settings.relayUrl ? settings.relayUrl : null;
  const relayReady =
    relayDraft !== null &&
    relayDraft.ack &&
    ((relayDraft.kind === 'official' && officialRelayUrl !== null) || (relayDraft.kind === 'self_hosted' && relayUrlOk));
  const unlisted = Math.max(0, status.devices - live.length);

  return (
    <div className="cmp-tab" data-testid="companion-tab" data-demo={demo ? 'true' : undefined}>
      <section className="np-section" aria-label="网关">
        <div className="np-section-head">
          <h3>网关</h3>
          <Switch label="演示模式（地址与设备 ID 掩码显示）" checked={demo} onChange={setDemo} testId="companion-demo" />
        </div>
        <Switch
          label="允许手机连接本机"
          checked={status.gatewayEnabled}
          disabled={busy}
          testId="companion-gateway"
          onChange={(on) => void run(() => companionGatewaySet({ enabled: on }))}
        />
        <p className="cmp-muted" data-testid="companion-keepawake">
          防休眠：{status.keepAwake.held ? `已持有（${status.keepAwake.reason ?? '网关在线'}）` : '未持有'}。
          <strong>{LID_SLEEP_NOTE}</strong>：防休眠只阻止系统空闲睡眠，合上笔记本盖子后电脑仍会睡眠，手机将无法连接。
        </p>
      </section>

      <section className="np-section" aria-label="连接路径">
        <div className="np-section-head">
          <h3>连接路径</h3>
        </div>
        <dl className="cmp-paths">
          {(['lan', 'tailnet', 'relay'] as const).map((path) => (
            <div key={path} data-path={path}>
              <dt>{path === 'tailnet' ? 'Tailnet WSS' : PATH_NAME[path]}</dt>
              <dd>
                {status.paths[path].available ? '可用' : '未启用'}
                {status.paths[path].address && <code> {maskText(status.paths[path].address ?? '', demo)}</code>}
              </dd>
            </div>
          ))}
        </dl>
        <Switch
          label="通过 Tailnet WSS 连接"
          checked={settings.tailnetWssEnabled}
          disabled={busy}
          onChange={(on) => void run(() => companionSettingsSet({ tailnetWssEnabled: on }))}
        />
        <Switch
          label="通过中继连接（默认关闭）"
          checked={settings.relayEnabled}
          disabled={busy || relayDraft !== null}
          testId="companion-relay"
          onChange={setRelay}
        />
        {relayDraft && (
          <div className="cmp-panel" role="group" aria-label="首次开启中继" data-testid="companion-relay-consent">
            <p>首次开启中继，请先选择要使用的中继：</p>
            {(['official', 'self_hosted'] as const).map((kind) => (
              <label key={kind} className="cmp-choice">
                <input
                  type="radio"
                  name="relayKind"
                  value={kind}
                  checked={relayDraft.kind === kind}
                  disabled={kind === 'official' && officialRelayUrl === null}
                  onChange={() => setRelayDraft({ ...relayDraft, kind })}
                />
                <span>{kind === 'official' ? '官方中继' : '自托管中继（填写 wss:// 地址）'}</span>
              </label>
            ))}
            {officialRelayUrl === null && (
              <p className="cmp-muted" role="note" data-testid="companion-relay-official-unavailable">
                {OFFICIAL_RELAY_UNAVAILABLE_NOTE}
              </p>
            )}
            {relayDraft.kind === 'self_hosted' && (
              <label className="cmp-field">
                <span>中继地址</span>
                <input
                  name="relayUrl"
                  value={relayDraft.url}
                  placeholder="wss://"
                  aria-invalid={relayDraft.url !== '' && !relayUrlOk}
                  onChange={(event) => setRelayDraft({ ...relayDraft, url: event.target.value })}
                />
              </label>
            )}
            <p className="cmp-warn">{RELAY_METADATA_NOTE}</p>
            <label className="cmp-choice">
              <input
                type="checkbox"
                name="relayAck"
                checked={relayDraft.ack}
                onChange={(event) => setRelayDraft({ ...relayDraft, ack: event.target.checked })}
              />
              <span>我已了解中继可见上述元数据</span>
            </label>
            <div className="cmp-actions">
              <button type="button" className="btn-subtle btn-sm" onClick={() => setRelayDraft(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn-solid btn-sm"
                disabled={!relayReady || busy}
                onClick={() => {
                  const kind = relayDraft.kind as RelayKind;
                  void run(async () => {
                    await companionSettingsSet({
                      relayEnabled: true,
                      relayKind: kind,
                      relayUrl: kind === 'self_hosted' ? relayUrl : officialRelayUrl,
                      relayConsent: true,
                    });
                    setRelayDraft(null);
                  }, '中继已开启');
                }}
              >
                开启中继
              </button>
            </div>
          </div>
        )}
      </section>

      <section className="np-section" aria-label="添加手机">
        <div className="np-section-head">
          <h3>添加手机</h3>
        </div>
        {pair.kind === 'idle' && (
          <button type="button" className="btn-solid btn-sm" disabled={busy || !status.gatewayEnabled} onClick={startPairing}>
            添加手机
          </button>
        )}
        {pair.kind === 'idle' && !status.gatewayEnabled && <p className="cmp-muted">先打开网关，才能添加手机。</p>}
        {pair.kind === 'qr' && sas === null && (
          <div className="cmp-pair" data-testid="companion-pair-qr">
            {expired ? (
              <p className="cmp-warn" role="status">
                二维码已过期，请重新生成。
              </p>
            ) : (
              <>
                <PairingQr payload={pair.begin.qrPayload} />
                <p className="cmp-muted" role="timer" aria-live="off">
                  用手机扫描二维码，{remaining} 秒内有效。
                </p>
              </>
            )}
            <div className="cmp-actions">
              {expired && (
                <button type="button" className="btn-solid btn-sm" onClick={startPairing} disabled={busy}>
                  重新生成
                </button>
              )}
              <button type="button" className="btn-subtle btn-sm" onClick={abortPairing}>
                取消
              </button>
            </div>
          </div>
        )}
        {pair.kind === 'qr' && sas !== null && (
          <div className="cmp-pair" data-testid="companion-pair-sas">
            <p>请核对手机上显示的 6 位数字是否与电脑上的完全一致：</p>
            <div className="cmp-sas">
              <span>电脑</span>
              <strong data-testid="companion-sas">{`${sas.slice(0, 3)} ${sas.slice(3)}`}</strong>
              <span>手机</span>
              <strong aria-hidden="true">请看手机屏幕</strong>
            </div>
            <div className="cmp-actions">
              <button type="button" className="btn-subtle btn-sm" onClick={abortPairing}>
                不一致，取消配对
              </button>
              <button type="button" className="btn-solid btn-sm" onClick={() => setPair({ kind: 'grants', begin: pair.begin })}>
                一致，继续授权
              </button>
            </div>
          </div>
        )}
        {pair.kind === 'grants' && (
          <>
            <p className="cmp-warn" role="note" data-testid="companion-pair-grants-hint">
              {PAIR_GRANTS_PENDING_HINT}
            </p>
            <GrantsForm
              initial={{ ...DEFAULT_DEVICE_GRANTS, scopes: projectId ? [projectId] : [] }}
              busy={busy}
              submitLabel="完成配对"
              onSubmit={finishPairing}
              onCancel={abortPairing}
            />
          </>
        )}
      </section>

      <section className="np-section" aria-label="已配对的手机">
        <div className="np-section-head">
          <h3>已配对的手机</h3>
          {status.devices > 0 && (
            <button type="button" className="btn-danger btn-sm" disabled={busy} onClick={() => setRevoking('all')}>
              一键吊销全部
            </button>
          )}
        </div>
        {revoking !== null && (
          <div className="cmp-panel" role="alertdialog" aria-label={CONFIRM_REASON_COPY.consent_change.title} data-testid="companion-revoke-confirm">
            <p>
              <strong>{CONFIRM_REASON_COPY.consent_change.title}</strong>：
              {revoking === 'all' ? `吊销全部 ${status.devices} 台手机` : `吊销 ${maskText(revoking, demo)}`}。
              {CONFIRM_REASON_COPY.consent_change.detail}
            </p>
            <div className="cmp-actions">
              <button type="button" className="btn-subtle btn-sm" onClick={() => setRevoking(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn-danger btn-sm"
                disabled={busy}
                onClick={() => {
                  const target = revoking;
                  setRevoking(null);
                  void run(async () => {
                    await (target === 'all' ? companionDevicesRevokeAll() : companionDeviceRevoke(target));
                    await reloadDevices();
                  }, '已吊销');
                }}
              >
                确认吊销
              </button>
            </div>
          </div>
        )}
        {unlisted > 0 && (
          <p className="cmp-muted" data-testid="companion-unlisted">
            {unlisted} 台已配对的手机当前离线，暂未列出（上线后显示）；「一键吊销全部」会一并吊销。
          </p>
        )}
        {devices.length === 0 ? (
          unlisted === 0 && <p className="np-empty">还没有配对的手机。</p>
        ) : (
          <ul className="cmp-devices" aria-label="手机列表">
            {devices.map((device) => {
              const regressed = device.revokeReason === 'counter_regressed';
              const known = device.policyKnown !== false;
              return (
                <li key={device.deviceId} data-device-id={device.deviceId} data-regressed={regressed ? 'true' : undefined}>
                  <div className="cmp-device-head">
                    <span className={`dot ${device.online ? 'ok' : 'idle'}`} aria-hidden="true" />
                    <strong>{device.displayName}</strong>
                    <code data-testid="companion-device-id">{maskText(device.deviceId, demo)}</code>
                    <span>{device.revokedAt !== null ? '已吊销' : device.online ? '在线' : '离线'}</span>
                  </div>
                  <dl className="cmp-facts">
                    <div>
                      <dt>最近路径</dt>
                      <dd>{device.lastPath ? PATH_NAME[device.lastPath] : '—'}</dd>
                    </div>
                    <div>
                      <dt>通行密钥</dt>
                      <dd>{known ? (device.webauthnRegistered ? '已注册' : '未注册') : '未知'}</dd>
                    </div>
                    <div>
                      <dt>档位上限</dt>
                      <dd data-tier={known ? device.tierMax : undefined}>{known ? (TIER_LABEL[device.tierMax] ?? device.tierMax) : '未知'}</dd>
                    </div>
                  </dl>
                  {regressed && (
                    <p className="cmp-danger" role="alert">
                      签名计数器回退：这台手机的通行密钥可能被复制，已自动吊销。
                    </p>
                  )}
                  {device.revokedAt === null && editing !== device.deviceId && (
                    <div className="cmp-actions">
                      <button type="button" className="btn-subtle btn-sm" disabled={busy} onClick={() => setEditing(device.deviceId)}>
                        编辑
                      </button>
                      <button type="button" className="btn-danger btn-sm" disabled={busy} onClick={() => setRevoking(device.deviceId)}>
                        吊销
                      </button>
                    </div>
                  )}
                  {editing === device.deviceId && !known && (
                    <p className="cmp-warn" role="note" data-testid="companion-policy-unknown">
                      {POLICY_UNKNOWN_NOTE}
                    </p>
                  )}
                  {editing === device.deviceId && (
                    <GrantsForm
                      initial={device}
                      busy={busy}
                      submitLabel="保存授权"
                      onCancel={() => setEditing(null)}
                      onSubmit={(grants) =>
                        void run(async () => {
                          await companionDeviceUpdate({ deviceId: device.deviceId, ...grants });
                          setEditing(null);
                          await reloadDevices();
                        }, '授权已更新')
                      }
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {error && (
        <p className="cmp-danger" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p
          className={notice.warn ? 'cmp-warn' : 'np-status'}
          role={notice.warn ? 'alert' : 'status'}
          data-testid="companion-notice"
          data-tone={notice.warn ? 'warn' : undefined}
        >
          {notice.text}
        </p>
      )}
      <footer className="cmp-footer" data-testid="companion-footer">
        网关版本 {status.gatewayVersion ?? '未知'} · 提交 {status.gatewayCommit ?? '—'}
      </footer>
    </div>
  );
}

export default function CompanionTab({ ctx }: SlotExtensionProps<'nodes-modal.tab'>) {
  if (ctx.part === 'label') return <>{COMPANION_TAB_LABEL}</>;
  return <CompanionPanel projectId={ctx.projectId} />;
}
