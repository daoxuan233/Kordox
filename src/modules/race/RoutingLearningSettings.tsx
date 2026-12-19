/**
 * race · 设置区「路由学习」小节（'settings.section'）。
 *
 * 两个开关写入 feature_setting_set({ key: 'routing.learning', value: { v: 1, suggest, auto } })：
 * - 「按历史战绩给出路由建议」（suggest）；关闭时同时关闭自动采用。
 * - 「自动采用高置信建议」（auto）：suggest 关闭时禁用。
 * 任何情况下都不会发送 { suggest: false, auto: true }（routingLearningValue 统一收口）。
 */

import './race.css';
import { useEffect, useId, useState } from 'react';
import { ipc } from '../../ipc/client';
import type { SlotExtensionProps } from '../../kernel/slotContexts';
import { errorText } from './raceShared';

interface Learning {
  suggest: boolean;
  auto: boolean;
}

/** 唯一的写入值构造：自动采用以路由建议开启为前提。 */
export function routingLearningValue(suggest: boolean, auto: boolean): { v: 1; suggest: boolean; auto: boolean } {
  return { v: 1, suggest, auto: suggest && auto };
}

export default function RoutingLearningSettings({ ctx }: SlotExtensionProps<'settings.section'>) {
  const titleId = useId();
  const [value, setValue] = useState<Learning | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    ipc.settingsGet().then(
      (settings) => {
        if (!alive) return;
        const learning = settings.features?.routingLearning;
        setValue(learning ? { suggest: learning.suggest, auto: learning.suggest && learning.auto } : null);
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

  const save = async (suggest: boolean, auto: boolean): Promise<void> => {
    if (busy || ctx.readOnly || value === null) return;
    setBusy(true);
    setError(null);
    try {
      const features = await ipc.featureSettingSet({ key: 'routing.learning', value: routingLearningValue(suggest, auto) });
      const next = features.routingLearning;
      setValue({ suggest: next.suggest, auto: next.suggest && next.auto });
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  const locked = ctx.readOnly || busy || value === null;

  return (
    <section
      className="np-section rc-settings"
      aria-labelledby={titleId}
      data-testid="routing-learning-settings"
      data-readonly={ctx.readOnly ? 'true' : undefined}
    >
      <div className="np-section-head">
        <h3 id={titleId}>路由学习</h3>
      </div>
      <label className="rc-switch">
        <input
          type="checkbox"
          role="switch"
          name="routingSuggest"
          checked={value?.suggest ?? false}
          disabled={locked}
          onChange={(event) => {
            const suggest = event.target.checked;
            // 关闭建议时一并关闭自动采用
            void save(suggest, suggest ? (value?.auto ?? false) : false);
          }}
        />
        <span>按历史战绩给出路由建议</span>
      </label>
      <label className="rc-switch">
        <input
          type="checkbox"
          role="switch"
          name="routingAuto"
          checked={Boolean(value?.suggest && value.auto)}
          disabled={locked || !value?.suggest}
          onChange={(event) => {
            if (!value?.suggest) return;
            void save(true, event.target.checked);
          }}
        />
        <span>自动采用高置信建议</span>
      </label>
      <p className="np-hint">
        建议会出现在运行中执行节点的属性侧栏里，由你决定是否采用；开启自动采用后，置信度足够的建议会直接生效并留下记录。
        {value && !value.suggest && ' 需先开启路由建议，才能开启自动采用。'}
      </p>
      {!loaded && (
        <p className="np-status" role="status">
          正在读取当前设置…
        </p>
      )}
      {loaded && value === null && !error && <p className="np-hint">当前版本未提供该设置。</p>}
      {error && (
        <p className="remedy-note tone-warn" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
