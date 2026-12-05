/**
 * 「添加算力设备」向导（V1.2 · 三合一接入）。
 *
 *   ① SSH 主机：目标主机 · 可选端口 · 显示名称 · 连接模式（轻节点服务模式 / 直连命令模式）· 暂不立即探测 →
 *      device_add_ssh；成功即时回显探测到的远端 CLI 与模型，失败给出自然中文的排查建议。
 *   ② 局域网配对码：远端服务地址 · 一次性 6 位配对码 · 可选节点指纹（核验对方身份，防止被冒充）→ device_pair_lan。
 *   ③ 更多外部通道：读取可选扩展插件状态；有已加载的外部通道时引导使用，未安装时给出温和说明。
 *
 * - 只由 ComputeDevicesPanel 引用（同属按需加载的独立 chunk，不计入入口 JS，FA-13）；以 portal 渲染为独立模态：
 *   role="dialog" + aria-modal，Tab 在向导内循环，Esc 关闭，按键不冒泡到外层「设备与模型」。
 * - 数据只经 state/devices.ts / state/plugins.ts；颜色只来自 tokens（FA-01）。
 */

import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Network, Plus, Puzzle, Server, X } from 'lucide-react';
import { Icon } from '../Icon';
import type { AppError } from '../../ipc/errors';
import type { DeviceView } from '../../ipc/types';
import {
  SSH_MODES,
  SSH_MODE_TEXT,
  deviceName,
  describeDeviceError,
  emptyLanDraft,
  emptySshDraft,
  executorText,
  lanRequest,
  osLabel,
  sshRequest,
  useDevicesStore,
  validateLanDraft,
  validateSshDraft,
  type DeviceAction,
  type FormErrors,
  type LanDraft,
  type SshDraft,
} from '../../state/devices';
import { PLUGIN_STATE_LABEL, PLUGIN_STATE_TONE, loadPlugins, pluginLabel, type PluginsSummary } from '../../state/plugins';
import '../../styles/policy.css';
import '../../styles/devices.css';

export type AddDeviceTab = 'ssh' | 'lan' | 'external';

export const ADD_DEVICE_TABS: ReadonlyArray<{ id: AddDeviceTab; label: string }> = [
  { id: 'ssh', label: 'SSH 主机' },
  { id: 'lan', label: '局域网配对码' },
  { id: 'external', label: '更多外部通道' },
];

/** 未安装任何外部通道时的说明（单测断言此文案）。 */
export const EXTERNAL_NONE_NOTE =
  '内置已完整支持 SSH 与局域网跨设备互联；如需广域网穿透等扩展能力，可按需接入对应外部插件。';

const TAB_ICON = { ssh: Server, lan: Network, external: Puzzle } as const;

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface FieldProps {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  optional?: boolean;
  children: ReactNode;
}

function Field({ id, label, hint, error, optional = false, children }: FieldProps) {
  return (
    <div className={`cdw-field${error ? ' has-error' : ''}`}>
      <label className="cdw-label" htmlFor={id}>
        {label}
        {optional && <span className="cdw-optional">可选</span>}
      </label>
      {children}
      {error ? (
        <span className="cdw-error" id={`${id}-msg`} role="alert">
          {error}
        </span>
      ) : hint ? (
        <span className="cdw-hint" id={`${id}-msg`}>
          {hint}
        </span>
      ) : null}
    </div>
  );
}

function inputA11y(id: string, error: string | undefined) {
  return { id, 'aria-invalid': error ? true : undefined, 'aria-describedby': `${id}-msg` };
}

/** 添加成功后的回显：设备、接入方式与探测到的执行器 / 模型。 */
function AddedResult({ device }: { device: DeviceView }) {
  const name = deviceName(device);
  return (
    <div className="adw-result" role="status" data-testid="device-added" data-device={device.id}>
      <strong>已添加「{name}」</strong>
      <span>
        {osLabel(device.os)} · {device.executors.length > 0 ? `探测到 ${device.executors.length} 个可用 CLI` : '已保存，尚未探测远端 CLI'}
      </span>
      {device.executors.length > 0 ? (
        <ul className="adw-exec-list" aria-label="探测到的远端 CLI">
          {device.executors.map((executor) => (
            <li key={executor.driverId} data-executor={executor.driverId}>
              <code className="np-chip">{executorText(executor)}</code>
              {executor.models.length > 0 && (
                <span className="np-muted">模型：{executor.models.join(' / ')}</span>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <span className="np-muted">稍后可在「免费体检」中重新检测这台设备。</span>
      )}
    </div>
  );
}

function ExternalChannels({ onPick }: { onPick: (tab: AddDeviceTab) => void }) {
  const [summary, setSummary] = useState<PluginsSummary | null | undefined>(undefined);

  useEffect(() => {
    let alive = true;
    void loadPlugins().then((next) => {
      if (alive) setSummary(next);
    });
    return () => {
      alive = false;
    };
  }, []);

  if (summary === undefined) {
    return (
      <p className="np-status" role="status">
        正在读取外部扩展通道…
      </p>
    );
  }
  const plugins = summary?.plugins ?? [];
  const loaded = plugins.filter(({ state }) => state === 'loaded');
  if (loaded.length === 0) {
    return (
      <div className="adw-panel" data-external="none">
        <p className="np-note">{EXTERNAL_NONE_NOTE}</p>
        <div className="cdw-probe-actions">
          <button type="button" className="btn-subtle btn-sm" onClick={() => onPick('ssh')}>
            改用 SSH 主机
          </button>
          <button type="button" className="btn-subtle btn-sm" onClick={() => onPick('lan')}>
            改用局域网配对码
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="adw-panel" data-external="loaded">
      <p className="np-note">
        已检测到 {loaded.length} 个可用的外部扩展通道。它们由对应插件提供、已自动接入算力池，可在「设备状态」页的算力节点列表中查看与启用。
      </p>
      <ul className="adw-plugins" aria-label="外部扩展通道">
        {plugins.map((plugin) => (
          <li key={plugin.id} data-plugin={plugin.id} data-plugin-state={plugin.state}>
            <span className="node-name">{pluginLabel(plugin)}</span>
            <span className={`pill-badge ${PLUGIN_STATE_TONE[plugin.state]}`.trim()}>{PLUGIN_STATE_LABEL[plugin.state]}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface AddDeviceWizardProps {
  onClose: () => void;
  /** 缺省打开的接入方式。 */
  initialTab?: AddDeviceTab;
  onAdded?: (device: DeviceView) => void;
}

export function AddDeviceWizard({ onClose, initialTab = 'ssh', onAdded }: AddDeviceWizardProps) {
  const base = useId();
  const titleId = `${base}-title`;
  const fid = (name: string): string => `${base}-${name}`;
  const boxRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Record<AddDeviceTab, HTMLButtonElement | null>>({ ssh: null, lan: null, external: null });
  const [tab, setTab] = useState<AddDeviceTab>(initialTab);
  const [ssh, setSsh] = useState<SshDraft>(emptySshDraft);
  const [lan, setLan] = useState<LanDraft>(emptyLanDraft);
  const [sshErrors, setSshErrors] = useState<FormErrors<'target' | 'port'>>({});
  const [lanErrors, setLanErrors] = useState<FormErrors<'address' | 'pairCode' | 'fingerprint'>>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ action: DeviceAction; error: AppError } | null>(null);
  const [added, setAdded] = useState<DeviceView | null>(null);
  const [restoreTarget] = useState<HTMLElement | null>(() =>
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const addSsh = useDevicesStore((state) => state.addSsh);
  const pairLan = useDevicesStore((state) => state.pairLan);

  // 打开 / 切换页签 / 回显结果后聚焦面板内第一个可操作元素；关闭后焦点回到触发按钮
  useEffect(() => {
    bodyRef.current?.querySelector<HTMLElement>('input, button')?.focus();
  }, [tab, added]);
  useEffect(
    () => () => {
      if (restoreTarget && restoreTarget.isConnected) restoreTarget.focus();
    },
    [restoreTarget],
  );

  const switchTab = (next: AddDeviceTab): void => {
    if (busy) return;
    setTab(next);
    setFailure(null);
    setAdded(null);
  };

  const focusLater = (id: string): void => {
    setTimeout(() => document.getElementById(id)?.focus(), 0);
  };

  const submitSsh = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const found = validateSshDraft(ssh);
    setSshErrors(found);
    if (found.target || found.port) {
      focusLater(fid(found.target ? 'target' : 'port'));
      return;
    }
    setBusy(true);
    setFailure(null);
    const result = await addSsh(sshRequest(ssh));
    setBusy(false);
    if (!result.ok) {
      setFailure({ action: 'ssh', error: result.error });
      return;
    }
    setAdded(result.value);
    setSsh(emptySshDraft());
    onAdded?.(result.value);
  };

  const submitLan = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const found = validateLanDraft(lan);
    setLanErrors(found);
    const first = (['address', 'pairCode', 'fingerprint'] as const).find((key) => found[key]);
    if (first) {
      focusLater(fid(first));
      return;
    }
    setBusy(true);
    setFailure(null);
    const result = await pairLan(lanRequest(lan));
    setBusy(false);
    if (!result.ok) {
      setFailure({ action: 'lan', error: result.error });
      return;
    }
    setAdded(result.value);
    setLan(emptyLanDraft());
    onAdded?.(result.value);
  };

  const updateSsh = <K extends keyof SshDraft>(key: K, value: SshDraft[K]): void => {
    setSsh((current) => ({ ...current, [key]: value }));
    if (key === 'target' || key === 'port') setSshErrors((current) => ({ ...current, [key]: undefined }));
  };

  const updateLan = <K extends keyof LanDraft>(key: K, value: LanDraft[K]): void => {
    setLan((current) => ({ ...current, [key]: value }));
    setLanErrors((current) => ({ ...current, [key]: undefined }));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // 向导是独立模态：按键不再冒泡到外层「设备与模型」
    event.stopPropagation();
    if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.preventDefault();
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

  const handleTabKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    const index = ADD_DEVICE_TABS.findIndex(({ id }) => id === tab);
    let next = -1;
    if (event.key === 'ArrowRight') next = (index + 1) % ADD_DEVICE_TABS.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + ADD_DEVICE_TABS.length) % ADD_DEVICE_TABS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = ADD_DEVICE_TABS.length - 1;
    if (next < 0) return;
    event.preventDefault();
    const id = ADD_DEVICE_TABS[next].id;
    switchTab(id);
    tabRefs.current[id]?.focus();
  };

  const failureText = failure ? describeDeviceError(failure.error, failure.action) : null;
  const failureBox = failureText && (
    <div className="cdw-save-error" role="alert" data-testid="device-add-error" data-error-code={failure?.error.code}>
      <strong>{failure?.action === 'lan' ? '配对没有成功' : '添加没有成功'}</strong>
      <p>{failureText}</p>
    </div>
  );

  const sshPanel = (
    <form className="adw-panel" onSubmit={(event) => void submitSsh(event)} noValidate aria-label="通过 SSH 添加主机">
      <div className="cdw-grid">
        <Field id={fid('target')} label="目标主机" hint="填写「用户名@主机名」，例如 dev@mac-studio.local；需已配置免密码 SSH 登录" error={sshErrors.target}>
          <input
            {...inputA11y(fid('target'), sshErrors.target)}
            className="pol-input mono"
            placeholder="dev@mac-studio.local"
            autoComplete="off"
            spellCheck={false}
            value={ssh.target}
            onChange={(event) => updateSsh('target', event.target.value)}
          />
        </Field>
        <Field id={fid('port')} label="端口" hint="缺省为 22" error={sshErrors.port} optional>
          <input
            {...inputA11y(fid('port'), sshErrors.port)}
            className="pol-input mono"
            inputMode="numeric"
            placeholder="22"
            value={ssh.port}
            onChange={(event) => updateSsh('port', event.target.value)}
          />
        </Field>
        <Field id={fid('name')} label="显示名称" hint="在设备列表与角色分配中显示；留空则使用主机名" optional>
          <input
            {...inputA11y(fid('name'), undefined)}
            className="pol-input"
            placeholder="例如：工作室 Mac"
            value={ssh.displayName}
            onChange={(event) => updateSsh('displayName', event.target.value)}
          />
        </Field>
      </div>
      <fieldset className="adw-modes">
        <legend>连接模式</legend>
        {SSH_MODES.map((mode) => (
          <label key={mode} className={`adw-mode${ssh.mode === mode ? ' is-on' : ''}`} data-mode={mode}>
            <input
              type="radio"
              name={fid('mode')}
              checked={ssh.mode === mode}
              onChange={() => updateSsh('mode', mode)}
            />
            <span className="adw-mode-text">
              <span className="adw-mode-title">{SSH_MODE_TEXT[mode].label}</span>
              <span className="adw-mode-desc">{SSH_MODE_TEXT[mode].desc}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <label className="adw-check">
        <input type="checkbox" checked={ssh.skipProbe} onChange={(event) => updateSsh('skipProbe', event.target.checked)} />
        暂不立即探测（先保存设备，稍后再检测远端 CLI）
      </label>
      {failureBox}
      <div className="cdw-probe-actions">
        <button type="submit" className="btn-ink btn-sm" disabled={busy} aria-busy={busy || undefined}>
          <Icon icon={Plus} size="xs" />
          {busy ? '正在连接并探测…' : ssh.skipProbe ? '保存设备' : '添加并探测'}
        </button>
      </div>
    </form>
  );

  const lanPanel = (
    <form className="adw-panel" onSubmit={(event) => void submitLan(event)} noValidate aria-label="通过局域网配对码添加设备">
      <p className="np-note">
        在另一台电脑的「设备状态」页开启「共享本机算力」，即可看到它的服务地址与一次性 6 位配对码。
      </p>
      <div className="cdw-grid">
        <Field id={fid('address')} label="远端服务地址" hint="格式为「主机:端口」" error={lanErrors.address}>
          <input
            {...inputA11y(fid('address'), lanErrors.address)}
            className="pol-input mono"
            placeholder="192.168.1.88:49210"
            autoComplete="off"
            spellCheck={false}
            value={lan.address}
            onChange={(event) => updateLan('address', event.target.value)}
          />
        </Field>
        <Field id={fid('pairCode')} label="一次性配对码" hint="远端显示的 6 位数字，使用一次后失效" error={lanErrors.pairCode}>
          <input
            {...inputA11y(fid('pairCode'), lanErrors.pairCode)}
            className="pol-input adw-code-input"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            placeholder="6 位数字"
            value={lan.pairCode}
            onChange={(event) => updateLan('pairCode', event.target.value.replace(/\D/g, ''))}
          />
        </Field>
      </div>
      <Field
        id={fid('fingerprint')}
        label="节点指纹"
        hint="填写后会核验对方身份，防止连接到被冒充的设备；可在远端「共享本机算力」卡片中复制"
        error={lanErrors.fingerprint}
        optional
      >
        <input
          {...inputA11y(fid('fingerprint'), lanErrors.fingerprint)}
          className="pol-input mono"
          autoComplete="off"
          spellCheck={false}
          placeholder="64 位十六进制字符"
          value={lan.fingerprint}
          onChange={(event) => updateLan('fingerprint', event.target.value)}
        />
      </Field>
      {failureBox}
      <div className="cdw-probe-actions">
        <button type="submit" className="btn-ink btn-sm" disabled={busy} aria-busy={busy || undefined}>
          <Icon icon={Network} size="xs" />
          {busy ? '正在配对…' : '配对并添加'}
        </button>
      </div>
    </form>
  );

  const content = (
    <div
      className="modal-backdrop cdw-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        ref={boxRef}
        className="modal-box cdw-box"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="add-device-wizard"
        data-tab={tab}
        onKeyDown={handleKeyDown}
      >
        <div className="modal-head">
          <div>
            <h2 id={titleId}>
              <Icon icon={Plus} size="sm" />
              添加算力设备
            </h2>
            <p>把其他电脑上已安装的 CLI 工具接入算力池：选择 SSH 主机、局域网配对码，或已安装的外部扩展通道。</p>
          </div>
          <button type="button" className="icon-btn sm" aria-label="关闭添加算力设备向导（Esc）" onClick={onClose}>
            <Icon icon={X} size="sm" />
          </button>
        </div>

        <div className="adw-tabs" role="tablist" aria-label="接入方式" onKeyDown={handleTabKey}>
          {ADD_DEVICE_TABS.map(({ id, label }) => (
            <button
              key={id}
              ref={(node) => {
                tabRefs.current[id] = node;
              }}
              type="button"
              role="tab"
              id={fid(`tab-${id}`)}
              className="adw-tab"
              aria-selected={tab === id}
              aria-controls={fid('panel')}
              tabIndex={tab === id ? 0 : -1}
              onClick={() => switchTab(id)}
            >
              <Icon icon={TAB_ICON[id]} size="xs" />
              {label}
            </button>
          ))}
        </div>

        <div ref={bodyRef} className="cdw-body" role="tabpanel" id={fid('panel')} aria-labelledby={fid(`tab-${tab}`)}>
          {added ? (
            <AddedResult device={added} />
          ) : tab === 'ssh' ? (
            sshPanel
          ) : tab === 'lan' ? (
            lanPanel
          ) : (
            <ExternalChannels onPick={switchTab} />
          )}
        </div>

        <div className="modal-foot">
          <span className="modal-summary">内置支持 SSH 与局域网配对，连接信息只保存在本机。</span>
          <div className="modal-actions">
            {added ? (
              <>
                <button type="button" className="btn-subtle btn-sm" onClick={() => setAdded(null)}>
                  继续添加
                </button>
                <button type="button" className="btn-ink btn-sm" onClick={onClose}>
                  完成
                </button>
              </>
            ) : (
              <button type="button" className="btn-subtle btn-sm" onClick={onClose} disabled={busy}>
                取消
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document === 'undefined' ? content : createPortal(content, document.body);
}
