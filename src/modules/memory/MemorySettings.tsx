/**
 * memory · 设置区「结构规则检查」小节（'settings.section'）：ast-grep 来源。
 *
 * - 可选来源取自 ast_grep_probe：随应用附带的版本，以及本机探测到的外部安装。
 * - 外部安装只有在「主.次」版本号与附带版本一致时可选；不一致时单选项禁用并说明原因。
 * - 选择外部安装先打开 ConfirmGate，完整复述路径、版本与 SHA-256，确认后调用
 *   feature_setting_set({ key: 'memory.astGrep', value: { v: 1, source: 'external', path, sha256, version, confirmedAt } })；
 *   切回附带版本直接写入 { v: 1, source: 'bundled' }。以服务端返回的设置为准回显。
 */

import './memory.css';
import { useEffect, useId, useState } from 'react';
import { ipc } from '../../ipc/client';
import type { AstGrepProbeView, ExternalAstGrep, FeatureSettings } from '../../ipc/types';
import type { SlotExtensionProps } from '../../kernel/slotContexts';
import { ConfirmGate } from '../../components/common/ConfirmGate';
import { errorText, majorMinor } from './memoryShared';

type AstGrepSetting = FeatureSettings['astGrep'];

export function externalSelectable(external: Pick<ExternalAstGrep, 'version'>, bundledVersion: string): boolean {
  const bundled = majorMinor(bundledVersion);
  return bundled !== null && majorMinor(external.version) === bundled;
}

export default function MemorySettings({ ctx }: SlotExtensionProps<'settings.section'>) {
  const titleId = useId();
  const [probe, setProbe] = useState<AstGrepProbeView | null>(null);
  const [current, setCurrent] = useState<AstGrepSetting | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pending, setPending] = useState<ExternalAstGrep | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    Promise.all([ipc.astGrepProbe(), ipc.settingsGet()]).then(
      ([probed, settings]) => {
        if (!alive) return;
        setProbe(probed);
        setCurrent(settings.features?.astGrep ?? null);
      },
      (reason: unknown) => {
        if (alive) setLoadError(errorText(reason));
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  const locked = ctx.readOnly || busy || current === null;
  const bundledVersion = probe?.bundled.version ?? '';
  const bundledMajorMinor = majorMinor(bundledVersion);

  const write = async (value: Record<string, unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const features = await ipc.featureSettingSet({ key: 'memory.astGrep', value });
      setCurrent(features.astGrep);
      return true;
    } catch (reason) {
      setError(errorText(reason));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const chooseBundled = (): void => {
    if (locked || current?.source === 'bundled') return;
    void write({ v: 1, source: 'bundled' });
  };

  const confirmExternal = async (): Promise<void> => {
    if (!pending || !probe || !externalSelectable(pending, probe.bundled.version)) return;
    const ok = await write({
      v: 1,
      source: 'external',
      path: pending.path,
      sha256: pending.sha256,
      version: pending.version,
      confirmedAt: Date.now(),
    });
    if (ok) setPending(null);
  };

  const isCurrent = (external: ExternalAstGrep): boolean =>
    current?.source === 'external' && current.path === external.path && current.sha256 === external.sha256;
  const currentListed = current?.source !== 'external' || (probe?.external ?? []).some(isCurrent);

  return (
    <section
      className="np-section mem-settings"
      aria-labelledby={titleId}
      data-testid="memory-settings"
      data-readonly={ctx.readOnly ? 'true' : undefined}
    >
      <div className="np-section-head">
        <h3 id={titleId}>结构规则检查</h3>
      </div>
      <p className="np-hint">
        记忆中的结构规则由 ast-grep 检查。默认使用随应用附带的版本；也可以改用本机已安装、且主次版本号与附带版本一致的外部版本。
      </p>
      {!probe && !loadError && (
        <p className="np-status" role="status">
          正在探测可用的 ast-grep…
        </p>
      )}
      {loadError && (
        <p className="remedy-note tone-warn" role="alert">
          暂时无法读取：{loadError}
        </p>
      )}
      {probe && (
        <fieldset className="mem-sources" disabled={pending !== null}>
          <legend>ast-grep 来源</legend>
          <label className="mem-source">
            <input
              type="radio"
              name="astGrepSource"
              value="bundled"
              checked={current?.source === 'bundled'}
              disabled={locked}
              onChange={chooseBundled}
            />
            <span>
              随应用附带 · v{probe.bundled.version}
              {!probe.bundled.ok && '（自检未通过，结构规则可能暂不可用）'}
            </span>
          </label>
          {probe.external.map((external) => {
            const selectable = externalSelectable(external, probe.bundled.version);
            const own = majorMinor(external.version) ?? '无法识别';
            return (
              <label
                key={`${external.path}|${external.sha256}`}
                className="mem-source"
                data-selectable={selectable ? 'true' : 'false'}
              >
                <input
                  type="radio"
                  name="astGrepSource"
                  value={external.path}
                  checked={isCurrent(external)}
                  disabled={locked || !selectable}
                  onChange={() => {
                    if (!selectable || locked) return;
                    setError(null);
                    setPending(external);
                  }}
                />
                <span>
                  外部安装 · <code>{external.path}</code> · v{external.version}
                </span>
                {!selectable && (
                  <span className="np-hint mem-reason">
                    主次版本号 {own} 与附带版本 {bundledMajorMinor ?? '无法识别'} 不一致，不可选用。
                  </span>
                )}
              </label>
            );
          })}
          {probe.external.length === 0 && <p className="np-hint">本机未探测到外部安装的 ast-grep。</p>}
        </fieldset>
      )}
      {current?.source === 'external' && !currentListed && (
        <p className="remedy-note tone-info">
          当前使用外部安装 <code>{current.path}</code>（v{current.version}），本次探测未找到该文件，请核对后重新选择。
        </p>
      )}
      {pending && probe && (
        <ConfirmGate
          action="改用外部 ast-grep"
          target={pending.path}
          impact="之后的结构规则检查将调用这个可执行文件。请逐项核对路径、版本与 SHA-256 与你本机安装的一致。"
          busy={busy}
          onCancel={() => setPending(null)}
          onConfirm={confirmExternal}
        >
          <dl className="dd-facts" data-testid="ast-grep-confirm-facts">
            <div>
              <dt>路径</dt>
              <dd>
                <code data-testid="ast-grep-confirm-path">{pending.path}</code>
              </dd>
            </div>
            <div>
              <dt>版本</dt>
              <dd>
                <code data-testid="ast-grep-confirm-version">{pending.version}</code>
              </dd>
            </div>
            <div>
              <dt>SHA-256</dt>
              <dd>
                <code className="mem-digest" data-testid="ast-grep-confirm-sha256">
                  {pending.sha256}
                </code>
              </dd>
            </div>
          </dl>
          {error && (
            <p className="remedy-note tone-warn" role="alert">
              {error}
            </p>
          )}
        </ConfirmGate>
      )}
      {!pending && error && (
        <p className="remedy-note tone-warn" role="alert">
          {error}
        </p>
      )}
      {probe && current === null && !loadError && <p className="np-hint">当前版本未提供该设置。</p>}
    </section>
  );
}
