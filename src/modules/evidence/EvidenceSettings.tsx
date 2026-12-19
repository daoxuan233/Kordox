/**
 * evidence · 设置区「证据报告」小节（'settings.section'）。
 *
 * 「证据技术报告」开关：读取 settings_get().features.evidenceReport.enabled，切换时调用
 * feature_setting_set({ key: 'evidence.report', value: { v: 1, enabled } })，以服务端返回的设置为准回显。
 * 后端未下发功能设置时开关不可用（不猜测默认值）；ctx.readOnly 时只展示不修改。
 */

import './evidence.css';
import { useEffect, useId, useState } from 'react';
import { ipc } from '../../ipc/client';
import { toAppError } from '../../ipc/errors';
import type { SlotExtensionProps } from '../../kernel/slotContexts';
import { describeError } from '../../components/common/errorCatalog';
import { publishReportSetting } from './reportSetting';

function errorText(error: unknown): string {
  const { title, body } = describeError(toAppError(error));
  return body ? `${title}：${body}` : title;
}

export default function EvidenceSettings({ ctx }: SlotExtensionProps<'settings.section'>) {
  const titleId = useId();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    ipc.settingsGet().then(
      (settings) => {
        if (!alive) return;
        setEnabled(settings.features?.evidenceReport.enabled ?? null);
        setLoaded(true);
      },
      (reason: unknown) => {
        if (!alive) return;
        setError(errorText(reason));
        setLoaded(true);
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  const toggle = async (next: boolean): Promise<void> => {
    if (busy || ctx.readOnly || enabled === null) return;
    setBusy(true);
    setError(null);
    try {
      const features = await ipc.featureSettingSet({ key: 'evidence.report', value: { v: 1, enabled: next } });
      publishReportSetting(features.evidenceReport.enabled);
      setEnabled(features.evidenceReport.enabled);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="np-section ev-settings"
      aria-labelledby={titleId}
      data-testid="evidence-settings"
      data-readonly={ctx.readOnly ? 'true' : undefined}
    >
      <div className="np-section-head">
        <h3 id={titleId}>证据报告</h3>
      </div>
      <label className="ev-switch">
        <input
          type="checkbox"
          role="switch"
          name="evidenceReport"
          checked={enabled ?? false}
          disabled={ctx.readOnly || busy || enabled === null}
          onChange={(event) => void toggle(event.target.checked)}
        />
        <span>证据技术报告</span>
      </label>
      <p className="np-hint">开启后，合入审阅中会展示完整技术报告，并可复制或导出为 Markdown；关闭时只展示摘要。</p>
      {!loaded && (
        <p className="np-status" role="status">
          正在读取当前设置…
        </p>
      )}
      {loaded && enabled === null && !error && <p className="np-hint">当前版本未提供该设置。</p>}
      {error && (
        <p className="remedy-note tone-warn" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
