/**
 * 「设备状态」页 · 自定义 CLI 列表（V1.1 · ADR-11）。
 *
 * - 由 ComputePoolTab 以 React.lazy 按需加载（独立 chunk，不计入入口 JS，FA-13）。
 * - 列表：每个自定义 CLI 一行——统一 4 态色点（可用 / 需设置 / 未安装 / 检测中）、名称与标识、命令、
 *   最近体检的版本与自报模型；操作：启用 / 停用（开关）、运行体检（零消耗）、编辑（3 步向导）、删除（行内二次确认）。
 * - 「+ 添加自定义 CLI」打开 CustomDriverWizard（再按需加载）。
 * - 数据只经 state/customDrivers.ts；读取失败时只显示轻量说明与重试，不影响页面其余部分。
 */

import { Suspense, lazy, useEffect, useId, useMemo, useState } from 'react';
import { Pencil, Plus, RefreshCw, Terminal, Trash2 } from 'lucide-react';
import { Icon } from '../Icon';
import type { CustomDriver } from '../../ipc/types';
import { useAliasesStore } from '../../state/aliases';
import { driverProbeTone, useCustomDriversStore, type DriverTone } from '../../state/customDrivers';
import { useBootReady } from '../../state/shell';
import { toast } from '../../state/toast';
import '../../styles/policy.css';

const CustomDriverWizard = lazy(() =>
  import('./CustomDriverWizard').then((mod) => ({ default: mod.CustomDriverWizard })),
);

export const DRIVER_TONE_LABEL: Readonly<Record<DriverTone, string>> = {
  ok: '可用',
  warn: '需设置',
  idle: '未安装或未体检',
  run: '检测中',
};

type WizardState = { mode: 'create' } | { mode: 'edit'; driver: CustomDriver };

/** 已被占用的标识：内置工具、模型别名与全部自定义 CLI。 */
export function takenDriverIds(
  executables: readonly { id: string }[] | null | undefined,
  aliases: readonly { id: string }[] | null | undefined,
  drivers: readonly CustomDriver[],
): string[] {
  return [...new Set([...(executables ?? []).map((item) => item.id), ...(aliases ?? []).map((item) => item.id), ...drivers.map((item) => item.spec.id)])];
}

function DriverRow({ driver, onEdit }: { driver: CustomDriver; onEdit: (driver: CustomDriver) => void }) {
  const id = driver.spec.id;
  const probe = useCustomDriversStore((state) => state.probes[id]);
  const probing = useCustomDriversStore((state) => state.probing[id]);
  const busy = useCustomDriversStore((state) => state.busy[id] === true);
  const probeDriver = useCustomDriversStore((state) => state.probe);
  const setEnabled = useCustomDriversStore((state) => state.setEnabled);
  const remove = useCustomDriversStore((state) => state.remove);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const tone = driverProbeTone(probe, probing !== undefined);
  const name = driver.spec.displayName;

  const toggle = async (): Promise<void> => {
    const result = await setEnabled(driver, !driver.enabled);
    if (!result.ok) toast.error('切换启用状态失败', { message: result.error.message, code: result.error.code });
  };

  const doDelete = async (): Promise<void> => {
    const result = await remove(id);
    setConfirmDelete(false);
    if (result.ok) toast.success('已删除自定义 CLI', { message: name });
    else toast.error('删除失败', { message: result.error.message, code: result.error.code });
  };

  return (
    <li className={`cdp-row${driver.enabled ? '' : ' is-disabled'}`} data-driver={id} data-tone={tone}>
      <span className={`dot ${tone === 'run' ? 'run pulse' : tone}`} aria-hidden="true" title={DRIVER_TONE_LABEL[tone]} />
      <div className="cdp-main">
        <div className="cdp-title">
          <span className="cdp-name">{name}</span>
          <code className="cdp-id">{id}</code>
          <span className="sr-only">状态：{DRIVER_TONE_LABEL[tone]}</span>
        </div>
        <div className="cdp-meta">
          <code className="cdp-cmd" title={driver.spec.command}>
            {driver.spec.command}
          </code>
          {probe?.version && <span>· {probe.version}</span>}
          {probe && probe.models.length > 0 && <span>· 模型 {probe.models.slice(0, 3).join(' / ')}{probe.models.length > 3 ? ' …' : ''}</span>}
          {!probe && <span className="np-muted">· 尚未体检</span>}
        </div>
      </div>
      <div className="cdp-actions">
        <button
          type="button"
          role="switch"
          className="pol-switch sm"
          aria-checked={driver.enabled}
          aria-label={`启用 ${name}`}
          disabled={busy}
          onClick={() => void toggle()}
        >
          <span className="pol-switch-thumb" aria-hidden="true" />
        </button>
        <button
          type="button"
          className="btn-subtle btn-sm"
          disabled={probing !== undefined}
          onClick={() => void probeDriver(id, { live: false })}
          title="只执行版本命令与模型列表，不消耗额度"
        >
          <Icon icon={RefreshCw} size="xs" />
          {probing ? '体检中…' : '运行体检'}
        </button>
        <button type="button" className="btn-subtle btn-sm" onClick={() => onEdit(driver)} aria-label={`编辑 ${name}`}>
          <Icon icon={Pencil} size="xs" />
          编辑
        </button>
        {confirmDelete ? (
          <span className="cdp-confirm" role="group" aria-label={`确认删除 ${name}`}>
            <button type="button" className="btn-danger btn-sm" disabled={busy} onClick={() => void doDelete()}>
              确认删除
            </button>
            <button type="button" className="btn-subtle btn-sm" onClick={() => setConfirmDelete(false)}>
              取消
            </button>
          </span>
        ) : (
          <button type="button" className="btn-subtle btn-sm" aria-label={`删除 ${name}`} onClick={() => setConfirmDelete(true)}>
            <Icon icon={Trash2} size="xs" />
            删除
          </button>
        )}
      </div>
    </li>
  );
}

export function CustomDriversPanel() {
  const ready = useBootReady();
  const titleId = useId();
  const status = useCustomDriversStore((state) => state.status);
  const drivers = useCustomDriversStore((state) => state.drivers);
  const load = useCustomDriversStore((state) => state.load);
  const snapshot = useAliasesStore((state) => state.snapshot);
  const [wizard, setWizard] = useState<WizardState | null>(null);

  useEffect(() => {
    if (ready) void load();
  }, [ready, load]);

  const taken = useMemo(
    () => takenDriverIds(snapshot?.executables, snapshot?.aliases, drivers),
    [snapshot, drivers],
  );

  return (
    <section className="np-section cdp" aria-labelledby={titleId} data-testid="custom-drivers">
      <div className="np-section-head">
        <h3 id={titleId}>
          <Icon icon={Terminal} size="xs" />
          自定义 CLI
          {drivers.length > 0 && <span className="np-count">{drivers.length}</span>}
        </h3>
        <button type="button" className="btn-subtle btn-sm" onClick={() => setWizard({ mode: 'create' })}>
          <Icon icon={Plus} size="xs" />
          添加自定义 CLI
        </button>
      </div>
      <p className="np-note">
        接入任何支持命令行调用的订阅工具（如 Aider、OpenCode、Qwen Code、Ollama）。登记后会作为本机工具参与体检、调试直连与编排。
      </p>
      {status === 'error' && drivers.length === 0 ? (
        <p className="np-empty" data-drivers-state="error">
          自定义 CLI 列表暂时无法读取。
          <button type="button" className="ctp-foot-link" onClick={() => void load({ force: true })}>
            重新读取
          </button>
        </p>
      ) : status !== 'ready' && drivers.length === 0 ? (
        <p className="np-status" data-drivers-state="loading">
          正在读取自定义 CLI…
        </p>
      ) : drivers.length === 0 ? (
        <p className="np-empty" data-drivers-state="empty">
          还没有自定义 CLI。点击右上角「添加自定义 CLI」，3 步即可完成接入。
        </p>
      ) : (
        <ul className="cdp-list">
          {drivers.map((driver) => (
            <DriverRow key={driver.spec.id} driver={driver} onEdit={(item) => setWizard({ mode: 'edit', driver: item })} />
          ))}
        </ul>
      )}
      {wizard && (
        <Suspense
          fallback={
            <p className="np-status" role="status">
              正在打开向导…
            </p>
          }
        >
          <CustomDriverWizard
            driver={wizard.mode === 'edit' ? wizard.driver : null}
            takenIds={taken}
            onClose={() => setWizard(null)}
          />
        </Suspense>
      )}
    </section>
  );
}
