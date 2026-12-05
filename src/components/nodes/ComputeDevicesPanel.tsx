/**
 * 「设备状态」页 · 跨端算力设备 + 共享本机算力（V1.2）。
 *
 * - 由 ComputePoolTab 以 React.lazy 按需加载（独立 chunk，与 AddDeviceWizard、state/devices.ts 一起不计入入口 JS，FA-13）。
 * - 跨端算力设备：本机 + 已接入的远端设备（名称、系统、接入方式、已探活的 CLI 执行器与版本）；远端设备可移除
 *   （行内二次确认，防误触）；「添加算力设备」打开三合一接入向导。
 * - 共享本机算力：读取 / 切换本机共享；开启后显示本机服务地址、一次性 6 位配对码（大号等宽 + 一键复制）、
 *   节点指纹（前 16 位，完整值见悬停提示并可复制）与已配对主控数。
 * - 设备列表与共享状态都读取失败（后端较旧等）时不渲染任何内容，不影响页面其余部分。颜色只来自 tokens（FA-01）。
 */

import { useEffect, useId, useState } from 'react';
import { Copy, Monitor, Network, Plus, Server, Share2, Trash2 } from 'lucide-react';
import { Icon } from '../Icon';
import type { DeviceView } from '../../ipc/types';
import {
  LOCAL_DEVICE_ID,
  copyText,
  describeDeviceError,
  deviceName,
  executorText,
  osLabel,
  shortFingerprint,
  transportLabel,
  useDevicesStore,
} from '../../state/devices';
import { toast } from '../../state/toast';
import { AddDeviceWizard } from './AddDeviceWizard';
import '../../styles/policy.css';
import '../../styles/devices.css';

/** 接入地址的简短说明（本机不显示）。 */
export function endpointText(device: Pick<DeviceView, 'endpoint'>): string | null {
  const endpoint = device.endpoint;
  if (endpoint.kind === 'ssh') {
    const mode = endpoint.mode === 'direct' ? '直连命令' : '轻节点服务';
    return `${endpoint.target}${endpoint.port === null ? '' : `:${endpoint.port}`} · ${mode}`;
  }
  if (endpoint.kind === 'lan') return endpoint.address;
  return null;
}

async function copyWithToast(text: string, what: string): Promise<void> {
  if (await copyText(text)) toast.success(`已复制${what}`);
  else toast.warn('无法访问剪贴板', { message: '请手动选择文本复制。' });
}

function DeviceRow({ device }: { device: DeviceView }) {
  const remove = useDevicesStore((state) => state.remove);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const local = device.id === LOCAL_DEVICE_ID;
  const name = deviceName(device);
  const where = endpointText(device);
  const count = device.executors.length;

  const doRemove = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    const result = await remove(device.id);
    setBusy(false);
    if (result.ok) {
      toast.success('已移除算力设备', { message: name });
      return;
    }
    setConfirm(false);
    setError(describeDeviceError(result.error, 'remove'));
  };

  return (
    <li
      className={`cdv-row${local ? ' is-local' : ''}`}
      data-device={device.id}
      data-transport={device.transportKind}
      data-os={device.os}
    >
      <span className="cdv-ico" aria-hidden="true">
        <Icon icon={local ? Monitor : Server} size="xs" />
      </span>
      <div className="cdv-main">
        <div className="cdv-title">
          <span className="cdv-name">{name}</span>
          <span className="pill-badge">{osLabel(device.os)}</span>
          <span className={`pill-badge ${local ? '' : 'sig'}`.trim()}>{transportLabel(device.transportKind)}</span>
          {!device.enabled && <span className="pill-badge warn">未启用</span>}
        </div>
        <div className="cdv-meta">
          {where && (
            <span className="cdv-endpoint" title={where}>
              {where}
            </span>
          )}
          <span data-executors={count}>{count > 0 ? `已探活 ${count} 个 CLI 执行器` : '尚未探测到可用的 CLI 执行器'}</span>
        </div>
        {count > 0 && (
          <span className="np-chips" role="list" aria-label={`${name} 的 CLI 执行器`}>
            {device.executors.map((executor) => (
              <code key={executor.driverId} className="np-chip" role="listitem" title={executor.resolvedPath || undefined}>
                {executorText(executor)}
              </code>
            ))}
          </span>
        )}
        {error && (
          <span className="cdw-error" role="alert">
            {error}
          </span>
        )}
      </div>
      <div className="cdv-actions">
        {local ? (
          <span className="np-muted">内置</span>
        ) : confirm ? (
          <span className="cdp-confirm" role="group" aria-label={`确认移除 ${name}`}>
            <button type="button" className="btn-danger btn-sm" disabled={busy} onClick={() => void doRemove()}>
              确认移除
            </button>
            <button type="button" className="btn-subtle btn-sm" disabled={busy} onClick={() => setConfirm(false)}>
              取消
            </button>
          </span>
        ) : (
          <button type="button" className="btn-subtle btn-sm" aria-label={`移除 ${name}`} onClick={() => setConfirm(true)}>
            <Icon icon={Trash2} size="xs" />
            移除
          </button>
        )}
      </div>
    </li>
  );
}

function DevicesSection() {
  const titleId = useId();
  const devices = useDevicesStore((state) => state.devices);
  const status = useDevicesStore((state) => state.listStatus);
  const load = useDevicesStore((state) => state.load);
  const [wizard, setWizard] = useState(false);
  const local = devices.filter(({ id }) => id === LOCAL_DEVICE_ID);
  const remote = devices.filter(({ id }) => id !== LOCAL_DEVICE_ID);

  return (
    <section className="np-section cdv" aria-labelledby={titleId} data-testid="compute-devices" data-devices={status}>
      <div className="np-section-head">
        <h3 id={titleId}>
          <Icon icon={Network} size="xs" />
          跨端算力设备
          {remote.length > 0 && <span className="np-count">{remote.length}</span>}
        </h3>
        <button type="button" className="btn-subtle btn-sm" aria-haspopup="dialog" onClick={() => setWizard(true)}>
          <Icon icon={Plus} size="xs" />
          添加算力设备
        </button>
      </div>
      <p className="np-note">通过 SSH 或局域网配对，把其他电脑上已安装的 CLI 工具接入算力池，统一分配给协作角色。</p>
      {status === 'error' ? (
        <p className="np-empty">
          跨端设备列表暂时无法读取。
          <button type="button" className="ctp-foot-link" onClick={() => void load()}>
            重新读取
          </button>
        </p>
      ) : (
        <>
          <ul className="cdv-list" aria-label="跨端算力设备列表">
            {[...local, ...remote].map((device) => (
              <DeviceRow key={device.id} device={device} />
            ))}
          </ul>
          {remote.length === 0 && (
            <p className="np-empty" data-devices-empty="true">
              还没有接入其他设备。点击「添加算力设备」，通过 SSH 主机或局域网配对码即可接入。
            </p>
          )}
        </>
      )}
      {wizard && <AddDeviceWizard onClose={() => setWizard(false)} />}
    </section>
  );
}

function LocalShareCard() {
  const titleId = useId();
  const share = useDevicesStore((state) => state.share);
  const status = useDevicesStore((state) => state.shareStatus);
  const busy = useDevicesStore((state) => state.shareBusy);
  const error = useDevicesStore((state) => state.shareError);
  const toggleShare = useDevicesStore((state) => state.toggleShare);
  const load = useDevicesStore((state) => state.load);
  const on = share?.enabled === true;

  return (
    <section className="np-section cdv-share" aria-labelledby={titleId} data-testid="local-share" data-share={on ? 'on' : 'off'}>
      <div className="np-section-head">
        <h3 id={titleId}>
          <Icon icon={Share2} size="xs" />
          共享本机算力
        </h3>
        {share && (
          <span className="cdv-share-head">
            <span className={`pill-badge ${on ? 'ok' : ''}`.trim()}>{busy ? '切换中…' : on ? '共享中' : '未开启'}</span>
            <button
              type="button"
              role="switch"
              className="pol-switch"
              aria-checked={on}
              aria-label="共享本机算力"
              disabled={busy}
              onClick={() => void toggleShare(!on)}
            >
              <span className="pol-switch-thumb" aria-hidden="true" />
            </button>
          </span>
        )}
      </div>
      <p className="np-note">
        开启后，同一局域网内的另一台电脑可以用一次性 6 位配对码接入本机，调用本机已安装的 CLI 工具；关闭后立即停止共享。
      </p>
      {error && (
        <p className="cdw-error" role="alert">
          {describeDeviceError(error, 'share')}
        </p>
      )}
      {status === 'error' && !share ? (
        <p className="np-empty">
          本机共享状态暂时无法读取。
          <button type="button" className="ctp-foot-link" onClick={() => void load()}>
            重新读取
          </button>
        </p>
      ) : on && share ? (
        <dl className="cdv-share-grid" aria-label="本机共享信息">
          <div className="cdv-share-item">
            <dt>本机服务地址</dt>
            <dd>
              <code className="mono" data-testid="share-address">{share.address ?? '—'}</code>
            </dd>
          </div>
          <div className="cdv-share-item">
            <dt>一次性配对码</dt>
            <dd>
              <span className="cdv-code" data-testid="pair-code">
                {share.pairCode ?? '—'}
              </span>
              {share.pairCode && (
                <button
                  type="button"
                  className="btn-subtle btn-sm"
                  aria-label="复制配对码"
                  onClick={() => void copyWithToast(share.pairCode ?? '', '配对码')}
                >
                  <Icon icon={Copy} size="xs" />
                  复制
                </button>
              )}
            </dd>
          </div>
          <div className="cdv-share-item">
            <dt>节点指纹</dt>
            <dd>
              <span className="cdv-fp" data-testid="fingerprint" title={share.fingerprint ?? undefined}>
                {shortFingerprint(share.fingerprint)}
              </span>
              {share.fingerprint && (
                <button
                  type="button"
                  className="btn-subtle btn-sm"
                  aria-label="复制节点指纹"
                  onClick={() => void copyWithToast(share.fingerprint ?? '', '节点指纹')}
                >
                  <Icon icon={Copy} size="xs" />
                  复制
                </button>
              )}
            </dd>
          </div>
          <div className="cdv-share-item">
            <dt>已配对主控</dt>
            <dd data-testid="paired-controllers">{share.pairedControllers} 台</dd>
          </div>
        </dl>
      ) : share ? (
        <p className="np-empty" data-share-note="off">
          未开启：其他设备无法发现或连接本机。
          {share.pairedControllers > 0 && ` 已配对过 ${share.pairedControllers} 台主控，重新开启后可继续使用。`}
        </p>
      ) : (
        <p className="np-status">正在读取本机共享状态…</p>
      )}
    </section>
  );
}

export function ComputeDevicesPanel() {
  const listStatus = useDevicesStore((state) => state.listStatus);
  const shareStatus = useDevicesStore((state) => state.shareStatus);
  const load = useDevicesStore((state) => state.load);

  useEffect(() => {
    void load();
  }, [load]);

  // 两侧都还没有读到数据（读取中 / 都失败）时不渲染：旧后端或命令缺失时静默降级
  if (listStatus !== 'ready' && shareStatus !== 'ready') return null;
  return (
    <>
      <DevicesSection />
      <LocalShareCard />
    </>
  );
}

/** ComputePoolTab 以 `lazy(() => import('./ComputeDevicesPanel'))` 加载默认导出。 */
export default ComputeDevicesPanel;
