// 扫码配对：取景占位 → 6 位核对码（以 sas.json 样例握手哈希在本机实时重算）+「请在电脑上确认」→ 权限公示 →
// Passkey 注册说明；另有二维码过期 / 核对码不一致 / 电脑拒绝三种失败态。未注册 Passkey 时明示「本设备最高 T1」。
// live 模式（live 运行时已启动）：相机扫码（浏览器支持条码识别时）或粘贴配对码 → Noise XXpsk3 三条握手 → 6 位核对码
// 人工比对 → 电脑确认后写入设备密钥与会话票据并开始连接 → 注册 ES256（alg = -7）Passkey 或暂不注册（本设备最高 T1）。

import { DEMO_PAIRING } from '../../app/demo';
import { liveConnectionStore } from '../../app/live';
import {
  beginLivePairing,
  confirmLivePairing,
  DEFAULT_DEVICE_NAME,
  livePairStore,
  onSessionScrub,
  registerLivePasskey,
  rejectLivePairing,
  restartLivePairing,
  skipLivePasskey,
  useLiveBooted,
  type LivePairFailure,
  type LivePairStep,
} from '../../app/live-ui';
import { createStore, useStore } from '../../app/store';
import { pairStore, type PairFailure, type PairStep } from '../../app/ui-state';
import { fromHex } from '../../crypto/bytes';
import { formatSas, sasCode } from '../../crypto/sas';
import { useEffect, useRef } from '../../ui/runtime';
import { RouteLink } from '../ui/RouteLink';
import { Screen } from '../ui/Screen';

/** 本机实时重算的核对码（与电脑端独立计算，必须一致）。 */
export const PAIRING_SAS = sasCode(fromHex(DEMO_PAIRING.handshakeHashHex));

const STEPS: readonly { readonly id: PairStep; readonly label: string }[] = [
  { id: 'scan', label: '扫码' },
  { id: 'sas', label: '核对' },
  { id: 'perms', label: '权限' },
  { id: 'passkey', label: '通行密钥' },
  { id: 'done', label: '完成' },
];

const FAILURES: Readonly<Record<PairFailure, { readonly title: string; readonly detail: string }>> = {
  expired: { title: '二维码已过期', detail: '请在电脑上刷新配对二维码后重新扫描。' },
  mismatch: { title: '核对码不一致，配对已中止', detail: '可能有设备在冒充你的电脑。请回到电脑重新发起配对。' },
  rejected: { title: '电脑拒绝了本次配对', detail: '如果这是你的手机，请在电脑上重新发起并点按「确认」。' },
};

const PERMISSIONS: readonly string[] = [
  '审批 T0–T2 操作，以及带快照与确认码的部分 T3 操作',
  '只对电脑上已授权的项目下发任务',
  '不能新增电脑上的项目目录，也不能放宽电脑的全局策略',
  '加密中继默认关闭，需要时在电脑上开启',
];

const patch = (next: Partial<{ step: PairStep; failure: PairFailure | null; passkey: boolean }>): void =>
  pairStore.update((state) => ({ ...state, ...next }));

const restart = (): void => pairStore.set({ step: 'scan', failure: null, passkey: false });

export function M1Pair() {
  return useLiveBooted() ? <LivePair /> : <DemoPair />;
}

function DemoPair() {
  const step = useStore(pairStore, (state) => state.step);
  const failure = useStore(pairStore, (state) => state.failure);
  const passkey = useStore(pairStore, (state) => state.passkey);

  return (
    <Screen id="pair" back="settings">
      <ol class="steps" aria-label="配对进度">
        {STEPS.map((item) => (
          <li key={item.id} aria-current={item.id === step ? 'step' : undefined}>
            {item.label}
          </li>
        ))}
      </ol>

      {failure ? (
        <section class="card card-danger" role="alert">
          <h2 class="card-title">{FAILURES[failure].title}</h2>
          <p class="muted">{FAILURES[failure].detail}</p>
          <button type="button" class="btn btn-primary" onClick={restart}>
            重新扫码
          </button>
        </section>
      ) : step === 'scan' ? (
        <section class="card">
          <h2 class="card-title">扫描电脑上的配对二维码</h2>
          <div class="viewfinder" role="img" aria-label="相机取景框">
            将二维码放入框内
          </div>
          <button type="button" class="btn btn-primary btn-block" onClick={() => patch({ step: 'sas' })}>
            模拟扫到二维码
          </button>
        </section>
      ) : step === 'sas' ? (
        <section class="card">
          <h2 class="card-title">核对 6 位配对码</h2>
          <p class="sas" aria-label="配对核对码">
            {formatSas(PAIRING_SAS)}
          </p>
          <p>请在电脑上确认两边显示的号码一致。</p>
          <div class="actions">
            <button type="button" class="btn btn-primary" onClick={() => patch({ step: 'perms' })}>
              电脑已确认，继续
            </button>
            <button type="button" class="btn btn-ghost" onClick={() => patch({ failure: 'expired' })}>
              演示：二维码过期
            </button>
            <button type="button" class="btn btn-ghost" onClick={() => patch({ failure: 'mismatch' })}>
              演示：核对码不一致
            </button>
            <button type="button" class="btn btn-ghost" onClick={() => patch({ failure: 'rejected' })}>
              演示：电脑拒绝
            </button>
          </div>
        </section>
      ) : step === 'perms' ? (
        <section class="card">
          <h2 class="card-title">本机将获得的权限</h2>
          <ul class="bullets">
            {PERMISSIONS.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          <button type="button" class="btn btn-primary btn-block" onClick={() => patch({ step: 'passkey' })}>
            同意并继续
          </button>
        </section>
      ) : step === 'passkey' ? (
        <section class="card">
          <h2 class="card-title">注册通行密钥（Passkey）</h2>
          <p>注册后，合入、追加预算等 T2 操作用面容或指纹确认；部分 T3 操作还需输入电脑上显示的确认码。</p>
          <p class="hint" role="note">
            未注册 Passkey：本设备最高 T1（只能滑动确认低风险事项）。
          </p>
          <div class="actions">
            <button type="button" class="btn btn-primary" onClick={() => patch({ step: 'done', passkey: true })}>
              注册 Passkey（演示）
            </button>
            <button type="button" class="btn btn-ghost" onClick={() => patch({ step: 'done', passkey: false })}>
              暂不注册
            </button>
          </div>
        </section>
      ) : (
        <section class="card receipt" role="status">
          <h2 class="card-title">配对完成</h2>
          <p>{passkey ? '已注册 Passkey，本设备最高可审批 T3（部分）。' : '尚未注册 Passkey：本设备最高 T1。'}</p>
          <RouteLink to="today" class="btn btn-primary">
            进入今天
          </RouteLink>
        </section>
      )}
    </Screen>
  );
}

// ── live ────────────────────────────────────────────────────────────────────────

type VisibleStep = 'scan' | 'sas' | 'passkey' | 'done';

const LIVE_STEPS: readonly { readonly id: VisibleStep; readonly label: string }[] = [
  { id: 'scan', label: '扫码' },
  { id: 'sas', label: '核对' },
  { id: 'passkey', label: '通行密钥' },
  { id: 'done', label: '完成' },
];

const VISIBLE_STEP: Readonly<Record<LivePairStep, VisibleStep>> = {
  scan: 'scan',
  connecting: 'scan',
  sas: 'sas',
  waiting: 'sas',
  passkey: 'passkey',
  registering: 'passkey',
  done: 'done',
};

const LIVE_FAILURES: Readonly<Record<LivePairFailure, { readonly title: string; readonly detail: string }>> = {
  ...FAILURES,
  invalid: { title: '无法识别的配对码', detail: '请确认扫描的是电脑上「配对新手机」显示的二维码，或重新复制完整的配对码。' },
  timeout: { title: '等待电脑确认超时', detail: '请在电脑上重新发起配对后再扫描。' },
  failed: { title: '配对未完成', detail: '请确认手机与电脑在同一网络（或电脑已开启 Tailnet），然后重新扫码。' },
};

/** 设备名按 UTF-8 计不超过 64 B（中文每字 3 B）。 */
const NAME_MAX_CHARS = 20;
const SCAN_INTERVAL_MS = 300;

interface ScanUiState {
  readonly name: string;
  readonly code: string;
  readonly camera: 'off' | 'on' | 'error';
}

const INITIAL_SCAN: ScanUiState = { name: DEFAULT_DEVICE_NAME, code: '', camera: 'off' };
const scanStore = createStore<ScanUiState>(INITIAL_SCAN);
// 撤权 / 自吊销：粘贴框中的配对码（含 psk）、本机名称与相机状态随统一清理入口同步清空。
onSessionScrub(() => scanStore.set(INITIAL_SCAN));

interface DetectedCode {
  readonly rawValue: string;
}

interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<readonly DetectedCode[]>;
}

type BarcodeDetectorCtor = new (options: { readonly formats: readonly string[] }) => BarcodeDetectorLike;

/** 浏览器原生条码识别（Shape Detection API）与相机均可用时返回构造器。 */
function barcodeDetector(): BarcodeDetectorCtor | null {
  const ctor = (globalThis as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  return typeof ctor === 'function' && typeof globalThis.navigator?.mediaDevices?.getUserMedia === 'function' ? ctor : null;
}

function onScanned(text: string): void {
  scanStore.update((state) => ({ ...state, camera: 'off' }));
  void beginLivePairing(text, scanStore.get().name);
}

/** 相机取景 + 每 300 ms 识别一次二维码；离开本步骤即关闭相机。 */
function QrScanner() {
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const Detector = barcodeDetector();
    if (!Detector) return undefined;
    const detector = new Detector({ formats: ['qr_code'] });
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const tick = async (): Promise<void> => {
      const video = videoRef.current;
      if (stopped || !video) return;
      try {
        const hit = (await detector.detect(video)).find((code) => code.rawValue.length > 0);
        if (hit && !stopped) {
          onScanned(hit.rawValue);
          return;
        }
      } catch {
        // 画面尚未就绪：下一拍再识别。
      }
      if (!stopped) timer = setTimeout(() => void tick(), SCAN_INTERVAL_MS);
    };
    globalThis.navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }).then(
      (media) => {
        if (stopped) {
          for (const track of media.getTracks()) track.stop();
          return;
        }
        stream = media;
        const video = videoRef.current;
        if (video) {
          video.srcObject = media;
          void video.play().catch(() => undefined);
        }
        void tick();
      },
      () => scanStore.update((state) => ({ ...state, camera: 'error' })),
    );
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      for (const track of stream?.getTracks() ?? []) track.stop();
    };
  }, []);
  return <video ref={videoRef} class="viewfinder" muted playsInline aria-label="相机取景框" />;
}

function LivePair() {
  const pair = useStore(livePairStore, (state) => state);
  const scan = useStore(scanStore, (state) => state);
  const connected = useStore(liveConnectionStore, (state) => state.phase === 'connected');
  const visible = VISIBLE_STEP[pair.step];
  const registering = pair.step === 'registering';

  return (
    <Screen id="pair" back="settings">
      <ol class="steps" aria-label="配对进度">
        {LIVE_STEPS.map((item) => (
          <li key={item.id} aria-current={item.id === visible ? 'step' : undefined}>
            {item.label}
          </li>
        ))}
      </ol>

      {pair.failure ? (
        <section class="card card-danger" role="alert" data-pair-failure={pair.failure}>
          <h2 class="card-title">{LIVE_FAILURES[pair.failure].title}</h2>
          <p class="muted">{LIVE_FAILURES[pair.failure].detail}</p>
          <button type="button" class="btn btn-primary" onClick={restartLivePairing}>
            重新扫码
          </button>
        </section>
      ) : pair.step === 'scan' ? (
        <section class="card">
          <h2 class="card-title">扫描电脑上的配对二维码</h2>
          <label class="form-field">
            <span>本机名称（显示在电脑的设备列表中）</span>
            <input
              value={scan.name}
              maxLength={NAME_MAX_CHARS}
              onInput={(event) => {
                const name = event.currentTarget.value;
                scanStore.update((state) => ({ ...state, name }));
              }}
            />
          </label>
          {scan.camera === 'on' ? (
            <QrScanner />
          ) : (
            <div class="viewfinder" role="img" aria-label="相机取景框">
              将二维码放入框内
            </div>
          )}
          {barcodeDetector() && scan.camera !== 'on' && (
            <button
              type="button"
              class="btn btn-primary btn-block"
              onClick={() => scanStore.update((state) => ({ ...state, camera: 'on' }))}
            >
              打开相机扫码
            </button>
          )}
          {scan.camera === 'error' && (
            <p class="hint" role="alert">
              无法打开相机，请改用下方的配对码。
            </p>
          )}
          <label class="form-field">
            <span>或粘贴电脑上显示的配对码</span>
            <textarea
              rows={3}
              value={scan.code}
              onInput={(event) => {
                const code = event.currentTarget.value;
                scanStore.update((state) => ({ ...state, code }));
              }}
            />
          </label>
          <button
            type="button"
            class="btn btn-secondary btn-block"
            disabled={scan.code.trim() === ''}
            onClick={() => {
              void beginLivePairing(scan.code, scan.name);
            }}
          >
            开始配对
          </button>
        </section>
      ) : pair.step === 'connecting' ? (
        <section class="card" role="status">
          <h2 class="card-title">正在连接电脑</h2>
          <p class="muted">正在与电脑完成加密握手…</p>
        </section>
      ) : visible === 'sas' ? (
        <section class="card">
          <h2 class="card-title">核对 6 位配对码</h2>
          <p class="sas" aria-label="配对核对码">
            {formatSas(pair.sas ?? '')}
          </p>
          <p>请在电脑上确认两边显示的号码一致。</p>
          {pair.step === 'waiting' ? (
            <p class="muted" role="status">
              等待电脑确认…
            </p>
          ) : (
            <div class="actions">
              <button
                type="button"
                class="btn btn-primary"
                onClick={() => {
                  void confirmLivePairing();
                }}
              >
                两边一致，继续
              </button>
              <button type="button" class="btn btn-ghost" onClick={rejectLivePairing}>
                号码不一致，中止配对
              </button>
            </div>
          )}
        </section>
      ) : visible === 'passkey' ? (
        <>
          <section class="card">
            <h2 class="card-title">本机已获得的权限</h2>
            <ul class="bullets">
              {PERMISSIONS.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </section>
          <section class="card">
            <h2 class="card-title">注册通行密钥（Passkey）</h2>
            <p>注册后，合入、追加预算等 T2 操作用面容或指纹确认；部分 T3 操作还需输入电脑上显示的确认码。</p>
            <p class="hint" role="note">
              未注册 Passkey：本设备最高 T1（只能滑动确认低风险事项）。
            </p>
            {pair.message && (
              <p class="hint risk" role="alert">
                {pair.message}
              </p>
            )}
            <div class="actions">
              <button
                type="button"
                class="btn btn-primary"
                disabled={!connected || registering}
                onClick={() => {
                  void registerLivePasskey(scan.name);
                }}
              >
                {registering ? '正在注册…' : connected ? '注册 Passkey' : '正在连接电脑…'}
              </button>
              <button type="button" class="btn btn-ghost" disabled={registering} onClick={skipLivePasskey}>
                暂不注册
              </button>
            </div>
          </section>
        </>
      ) : (
        <section class="card receipt" role="status">
          <h2 class="card-title">配对完成</h2>
          <p>{pair.passkey ? '已注册 Passkey，本设备最高可审批 T3（部分）。' : '尚未注册 Passkey：本设备最高 T1。'}</p>
          <RouteLink to="today" class="btn btn-primary" before={restartLivePairing}>
            进入今天
          </RouteLink>
        </section>
      )}
    </Screen>
  );
}
