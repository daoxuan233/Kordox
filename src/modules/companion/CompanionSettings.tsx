/**
 * companion · 设置区段「手机远程」（'settings.section'，设置页签尾部）。
 *
 * - 中继地址（只在当前端点已完成知情确认后可改；首次开启在「手机远程」页签中完成二选一与元数据确认，M2-UD-06）、
 *   Tailnet WSS、常驻防休眠、推送（只读展示 VAPID 公钥，私钥从不离开网关）。
 * - 知情确认绑定「类型 + 地址」：中继开启时更换地址须重新勾选元数据确认（随请求上送 relayConsent）；中继关闭时
 *   更换地址会清除原确认，下次开启时在页签中重新确认。
 * - 全部写操作只经 ./api 的 companionSettingsSet（桌面 T3 审计）；宿主 readOnly 时只展示不修改。
 */

import './companion.css';
import { useEffect, useId, useState, type FormEvent } from 'react';
import type { SlotExtensionProps } from '../../kernel/slotContexts';
import {
  RELAY_METADATA_NOTE,
  companionErrorText,
  companionSettingsSet,
  companionStatus,
  subscribeCompanionStatus,
  type CompanionStatus,
} from './api';

export const COMPANION_SETTINGS_TITLE = '手机远程';

const RELAY_KIND_LABEL = { official: '官方中继', self_hosted: '自托管中继' } as const;

export default function CompanionSettings({ ctx }: SlotExtensionProps<'settings.section'>) {
  const titleId = useId();
  const [status, setStatus] = useState<CompanionStatus | null>(null);
  const [relayUrl, setRelayUrl] = useState('');
  const [relayAck, setRelayAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    // 只在服务端的中继地址变化时同步输入框（其余状态推送不覆盖正在编辑的内容）
    let serverUrl: string | null | undefined;
    const apply = (next: CompanionStatus): void => {
      if (!alive) return;
      setStatus(next);
      if (next.settings.relayUrl !== serverUrl) {
        serverUrl = next.settings.relayUrl;
        setRelayUrl(serverUrl ?? '');
        setRelayAck(false);
      }
    };
    const off = subscribeCompanionStatus(apply);
    companionStatus().then(apply, (err: unknown) => {
      if (alive) setError(companionErrorText(err));
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  if (status === null) {
    return error ? (
      <p className="np-status" role="alert">
        {error}
      </p>
    ) : null;
  }

  const { settings } = status;
  const locked = ctx.readOnly || busy;
  const save = async (patch: Parameters<typeof companionSettingsSet>[0]): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await companionSettingsSet(patch);
    } catch (err) {
      setError(companionErrorText(err));
    } finally {
      setBusy(false);
    }
  };
  const url = relayUrl.trim();
  const urlOk = /^wss:\/\/[^\s]+$/i.test(url) && new TextEncoder().encode(url).length <= 512;
  const changed = url !== (settings.relayUrl ?? '');
  // 中继开启中更换端点：须重新确认新中继可见的元数据
  const needsAck = settings.relayEnabled && changed;
  const submitRelay = (event: FormEvent): void => {
    event.preventDefault();
    if (locked || !urlOk || !changed || (needsAck && !relayAck)) return;
    void save({ relayKind: 'self_hosted', relayUrl: url, ...(needsAck ? { relayConsent: true } : {}) });
  };

  return (
    <section
      className="np-section cmp-tab"
      aria-labelledby={titleId}
      data-testid="companion-settings"
      data-readonly={ctx.readOnly ? 'true' : undefined}
    >
      <div className="np-section-head">
        <h3 id={titleId}>{COMPANION_SETTINGS_TITLE}</h3>
      </div>

      {settings.relayConsentedAt === null ? (
        <p className="cmp-muted">中继尚未开启。首次开启请在「设备与模型 · 手机远程」页签中选择中继并确认中继可见的元数据。</p>
      ) : (
        <form className="cmp-field" onSubmit={submitRelay} aria-label="中继地址">
          <span>
            中继：{settings.relayKind ? RELAY_KIND_LABEL[settings.relayKind] : '未选择'}（{settings.relayEnabled ? '已开启' : '已关闭'}）
          </span>
          <input
            name="relayUrl"
            value={relayUrl}
            placeholder="wss://（自托管中继地址）"
            disabled={locked}
            aria-invalid={url !== '' && !urlOk}
            onChange={(event) => setRelayUrl(event.target.value)}
          />
          {needsAck && urlOk && (
            <div data-testid="companion-relay-reconsent">
              <p className="cmp-warn">{RELAY_METADATA_NOTE}</p>
              <label className="cmp-choice">
                <input
                  type="checkbox"
                  name="relayAck"
                  checked={relayAck}
                  disabled={locked}
                  onChange={(event) => setRelayAck(event.target.checked)}
                />
                <span>我已了解新中继可见上述元数据</span>
              </label>
            </div>
          )}
          {!settings.relayEnabled && changed && urlOk && (
            <p className="cmp-muted">更换地址后，下次开启中继时需在「手机远程」页签中重新确认中继可见的元数据。</p>
          )}
          <div className="cmp-actions">
            <button type="submit" className="btn-subtle btn-sm" disabled={locked || !urlOk || !changed || (needsAck && !relayAck)}>
              保存中继地址
            </button>
          </div>
        </form>
      )}

      <label className="cmp-switch">
        <input
          type="checkbox"
          role="switch"
          name="tailnetWssEnabled"
          checked={settings.tailnetWssEnabled}
          disabled={locked}
          onChange={(event) => void save({ tailnetWssEnabled: event.target.checked })}
        />
        <span>通过 Tailnet WSS 连接</span>
      </label>
      <label className="cmp-switch">
        <input
          type="checkbox"
          role="switch"
          name="keepAwakePinned"
          checked={settings.keepAwakePinned}
          disabled={locked}
          onChange={(event) => void save({ keepAwakePinned: event.target.checked })}
        />
        <span>网关开启时常驻防休眠（合盖仍会睡眠）</span>
      </label>

      <div className="cmp-field">
        <span>推送通知 · VAPID 公钥（只读）</span>
        {settings.vapidPublicKey ? (
          <code className="cmp-vapid" data-testid="companion-vapid">
            {settings.vapidPublicKey}
          </code>
        ) : (
          <span className="cmp-muted">尚未生成（首次开启网关后由网关生成）。</span>
        )}
      </div>

      {error && (
        <p className="cmp-danger" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
