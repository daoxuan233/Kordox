// 设置与吊销：推送开关（载荷样例「Kordox：N 项待你处理」）、会话与路径信息、构建哈希（运行期读取 build-info.json）、
// 诊断叠层开关、主题切换、本机退出并吊销。加密中继一律「默认关闭」；不提供任何绕过 Passkey 的开关。
// live 模式（已配对）：推送开关 = 通知权限 → Service Worker 就绪 → 订阅（只用电脑下发的推送公钥）→ push.register，
// 关闭即 push.register{subscription: null} 并退订；会话与路径取 hello.device 与运行时候选路径（路径链路）；
// 未注册 Passkey 时可在此注册（ES256）；「本机退出并吊销」= device.self_revoke + 本机密钥立即擦除并回到配对页。

import { fetchBuildHash } from '../../app/build-info';
import { DEMO_PATHS, DEMO_PUSH_SAMPLE, DEMO_SESSION } from '../../app/demo';
import { liveAuthStore, liveConnectionStore, livePushKeyStore, liveRuntime, liveSessionGen } from '../../app/live';
import {
  disableLivePush,
  enableLivePush,
  livePairStore,
  livePathKind,
  onSessionScrub,
  PUSH_OUTCOME_TEXT,
  registerLivePasskey,
  selfRevokeLive,
  useLiveDevice,
  useLiveMode,
} from '../../app/live-ui';
import { createStore, useStore } from '../../app/store';
import { applyTheme } from '../../app/theme';
import { resetUiState, sessionStore, settingsStore, showToast, type SettingsUiState } from '../../app/ui-state';
import type { ThemeChoice } from '../../app/view';
import { renderPushNotification } from '../../sw';
import { useEffect } from '../../ui/runtime';
import { ChoiceGroup } from '../ui/ChoiceGroup';
import { DEVICE_TIER_LABEL, PATH_LABEL, PROTO_LABEL, shortHex } from '../ui/labels';
import { RouteLink } from '../ui/RouteLink';
import { Screen } from '../ui/Screen';
import { Switch } from '../ui/Switch';

const THEMES: readonly { readonly id: ThemeChoice; readonly label: string }[] = [
  { id: 'system', label: '跟随系统' },
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
];

/** 推送载荷样例渲染出的通知标题（与 Service Worker 同一实现；样例为规范的 {"n": 3}）。 */
export const PUSH_PREVIEW = renderPushNotification(DEMO_PUSH_SAMPLE)?.title ?? '';

const patch = (next: Partial<SettingsUiState>): void => settingsStore.update((state) => ({ ...state, ...next }));

/** 运行期读取 build-info.json 的构建哈希（只读一次）。 */
function useBuildHash(): void {
  useEffect(() => {
    if (settingsStore.get().buildHashState !== 'loading') return undefined;
    let active = true;
    void fetchBuildHash().then((hash) => {
      if (active) patch({ buildHash: hash, buildHashState: hash ? 'ready' : 'unavailable' });
    });
    return () => {
      active = false;
    };
  }, []);
}

function BuildInfoCard({ settings }: { readonly settings: SettingsUiState }) {
  return (
    <section class="card" aria-label="构建信息">
      <h2 class="card-title">构建信息</h2>
      <p class="mono small" data-build-hash={settings.buildHashState}>
        {settings.buildHashState === 'loading'
          ? '正在读取构建哈希…'
          : settings.buildHash
            ? settings.buildHash
            : '无法读取构建哈希（开发模式或离线）'}
      </p>
    </section>
  );
}

function DisplayCard({ settings }: { readonly settings: SettingsUiState }) {
  return (
    <section class="card" aria-label="显示">
      <h2 class="card-title">显示</h2>
      <ChoiceGroup
        label="主题"
        options={THEMES}
        value={settings.theme}
        onSelect={(theme) => {
          applyTheme(theme);
          patch({ theme });
        }}
      />
      <Switch
        label="诊断叠层"
        hint="在各屏上方显示路径、往返时延、事件序号与时间偏移"
        checked={settings.diagnostics}
        onToggle={(diagnostics) => patch({ diagnostics })}
      />
    </section>
  );
}

export function M10Settings() {
  return useLiveMode() ? <LiveSettings /> : <DemoSettings />;
}

function DemoSettings() {
  const settings = useStore(settingsStore, (state) => state);
  const device = useStore(sessionStore, (state) => state.device);
  const connection = useStore(sessionStore, (state) => state.connection);
  useBuildHash();

  return (
    <Screen id="settings">
      <section class="card" aria-label="通知">
        <h2 class="card-title">通知</h2>
        <Switch
          label="推送提醒"
          hint={`通知只显示计数，例如「${PUSH_PREVIEW}」，不含项目或代码内容。`}
          checked={settings.push}
          onToggle={(push) => patch({ push })}
        />
      </section>

      <section class="card" aria-label="会话与路径">
        <h2 class="card-title">会话与路径</h2>
        <dl class="kv">
          <dt>本机</dt>
          <dd class="mono">{device.displayName}</dd>
          <dt>最高档位</dt>
          <dd>{DEVICE_TIER_LABEL[device.tierMax]}</dd>
          <dt>Passkey</dt>
          <dd>{device.webauthnRegistered ? '已注册' : '未注册（本设备最高 T1）'}</dd>
          <dt>会话</dt>
          <dd class="mono">{shortHex(DEMO_SESSION.sessionId)}</dd>
          <dt>电脑</dt>
          <dd class="mono">{connection.hostLabel}</dd>
          <dt>当前路径</dt>
          <dd>{PATH_LABEL[connection.path]}</dd>
          <dt>加密中继</dt>
          <dd>默认关闭（需要时在电脑上开启，可选官方或自托管）</dd>
        </dl>
        <ul class="check-list" aria-label="候选路径">
          {DEMO_PATHS.map((candidate) => (
            <li key={candidate.url}>
              {PROTO_LABEL[candidate.proto] ?? candidate.proto} <span class="mono small">{candidate.url}</span>
            </li>
          ))}
        </ul>
      </section>

      <BuildInfoCard settings={settings} />
      <DisplayCard settings={settings} />

      <section class={`card${settings.revoke === 'idle' ? '' : ' card-danger'}`} aria-label="退出与吊销">
        <h2 class="card-title">退出与吊销</h2>
        {settings.revoke === 'idle' && (
          <button type="button" class="btn btn-danger btn-block" onClick={() => patch({ revoke: 'confirm' })}>
            本机退出并吊销
          </button>
        )}
        {settings.revoke === 'confirm' && (
          <div class="actions" role="alertdialog" aria-label="确认吊销">
            <p>吊销后本机密钥会被擦除，电脑上的授权同步撤销，需要重新扫码才能再次使用。</p>
            <button
              type="button"
              class="btn btn-danger"
              onClick={() => {
                patch({ revoke: 'revoked', push: false, diagnostics: false });
                showToast('本机已退出并吊销');
              }}
            >
              确认吊销
            </button>
            <button type="button" class="btn btn-ghost" onClick={() => patch({ revoke: 'idle' })}>
              取消
            </button>
          </div>
        )}
        {settings.revoke === 'revoked' && (
          <div class="actions" role="status">
            <p>本机已退出，授权已吊销。</p>
            <RouteLink to="pair" class="btn btn-primary" before={resetUiState}>
              重新扫码配对
            </RouteLink>
          </div>
        )}
      </section>
    </Screen>
  );
}

// ── live ────────────────────────────────────────────────────────────────────────

/** 候选路径的传输类型 → 界面说法。 */
const TRANSPORT_LABEL: Readonly<Record<'webrtc' | 'wss' | 'relay', string>> = {
  webrtc: PROTO_LABEL['webrtc-direct'],
  wss: PROTO_LABEL.wss,
  relay: PROTO_LABEL.relay,
};

interface PushUiState {
  readonly enabled: boolean;
  readonly busy: boolean;
  readonly message: string | null;
}

const IDLE_PUSH: PushUiState = { enabled: false, busy: false, message: null };
const pushStore = createStore<PushUiState>(IDLE_PUSH);

interface RevokeUiState {
  readonly step: 'idle' | 'confirm';
}

const IDLE_REVOKE: RevokeUiState = { step: 'idle' };
const revokeStore = createStore<RevokeUiState>(IDLE_REVOKE);

// 撤权 / 自吊销：推送开关与结果态、吊销确认步骤随统一清理入口同步复位（吊销进行中由 liveAuthStore.sealed 呈现）。
onSessionScrub(() => {
  pushStore.set(IDLE_PUSH);
  revokeStore.set(IDLE_REVOKE);
});

function LiveSettings() {
  const settings = useStore(settingsStore, (state) => state);
  const device = useLiveDevice();
  const auth = useStore(liveAuthStore, (state) => state);
  const connection = useStore(liveConnectionStore, (state) => state);
  const pushKey = useStore(livePushKeyStore, (key) => key);
  const push = useStore(pushStore, (state) => state);
  const pair = useStore(livePairStore, (state) => state);
  const revoke = useStore(revokeStore, (state) => state.step);
  useBuildHash();
  const candidates = liveRuntime()?.paths() ?? [];
  const path = livePathKind(connection);
  const relayOn = candidates.some((item) => item.transport === 'relay');
  const connected = connection.phase === 'connected';

  const togglePush = async (next: boolean): Promise<void> => {
    const gen = liveSessionGen();
    pushStore.set({ ...push, busy: true, message: null });
    const outcome = next ? await enableLivePush(pushKey) : await disableLivePush();
    // 期间已撤权 / 自吊销：结果作废，绝不回写已清空的开关状态。
    if (gen !== liveSessionGen()) return;
    const enabled = outcome === 'registered' ? true : outcome === 'unregistered' ? false : push.enabled;
    pushStore.set({ enabled, busy: false, message: PUSH_OUTCOME_TEXT[outcome] });
  };

  return (
    <Screen id="settings">
      <section class="card" aria-label="通知">
        <h2 class="card-title">通知</h2>
        <Switch
          label="推送提醒"
          hint={`通知只显示计数，例如「${PUSH_PREVIEW}」，不含项目或代码内容。`}
          checked={push.enabled}
          disabled={push.busy || !connected}
          onToggle={(next) => {
            void togglePush(next);
          }}
        />
        {push.message && (
          <p class="muted small" role="status">
            {push.message}
          </p>
        )}
      </section>

      <section class="card" aria-label="会话与路径">
        <h2 class="card-title">会话与路径</h2>
        <dl class="kv">
          <dt>本机</dt>
          <dd class="mono">{device?.displayName ?? '—'}</dd>
          <dt>最高档位</dt>
          <dd>{device ? DEVICE_TIER_LABEL[device.tierMax] : '—'}</dd>
          <dt>Passkey</dt>
          <dd>{auth.webauthnRegistered ? '已注册' : '未注册（本设备最高 T1）'}</dd>
          <dt>设备标识</dt>
          <dd class="mono">{auth.deviceId ? shortHex(auth.deviceId, 16) : '—'}</dd>
          <dt>当前路径</dt>
          <dd data-path={path}>{PATH_LABEL[path]}</dd>
          <dt>加密中继</dt>
          <dd>{relayOn ? '已由电脑开启（端到端加密，中继只转发密文）' : '默认关闭（需要时在电脑上开启，可选官方或自托管）'}</dd>
        </dl>
        <ul class="check-list" aria-label="候选路径">
          {candidates.length === 0 ? (
            <li class="muted">暂无候选路径（连上电脑后自动获取）</li>
          ) : (
            candidates.map((item) => (
              <li key={item.candidate.url} data-transport={item.transport}>
                {TRANSPORT_LABEL[item.transport]} <span class="mono small">{item.candidate.url}</span>
              </li>
            ))
          )}
        </ul>
        {!auth.webauthnRegistered && (
          <div class="actions">
            <p class="hint" role="note">
              未注册 Passkey：本设备最高 T1（只能滑动确认低风险事项）。
            </p>
            {pair.message && (
              <p class="hint risk" role="alert">
                {pair.message}
              </p>
            )}
            <button
              type="button"
              class="btn btn-secondary"
              disabled={!connected || pair.step === 'registering'}
              onClick={() => {
                void registerLivePasskey(device?.displayName ?? '');
              }}
            >
              {pair.step === 'registering' ? '正在注册…' : '注册 Passkey'}
            </button>
          </div>
        )}
      </section>

      <BuildInfoCard settings={settings} />
      <DisplayCard settings={settings} />

      <section class={`card${revoke === 'idle' && !auth.sealed ? '' : ' card-danger'}`} aria-label="退出与吊销">
        <h2 class="card-title">退出与吊销</h2>
        {auth.sealed ? (
          <p class="muted" role="status">
            正在擦除本机密钥…
          </p>
        ) : revoke === 'idle' ? (
          <button type="button" class="btn btn-danger btn-block" onClick={() => revokeStore.set({ step: 'confirm' })}>
            本机退出并吊销
          </button>
        ) : (
          <div class="actions" role="alertdialog" aria-label="确认吊销">
            <p>吊销后本机密钥会被擦除，电脑上的授权同步撤销，需要重新扫码才能再次使用。</p>
            <button
              type="button"
              class="btn btn-danger"
              onClick={() => {
                // 确认即同步封禁并清空会话界面（含本屏推送 / 吊销状态），随后限时通知电脑并擦除本机密钥。
                void selfRevokeLive();
              }}
            >
              确认吊销
            </button>
            <button type="button" class="btn btn-ghost" onClick={() => revokeStore.set({ step: 'idle' })}>
              取消
            </button>
          </div>
        )}
      </section>
    </Screen>
  );
}
