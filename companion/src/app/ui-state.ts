// 屏级交互状态：一律经 createStore 持有、屏组件经 useStore 取普通值（不出现 Signal 实例）。
// 初始值来自 ./demo（演示夹具）；resetUiState() 供单测与「重新配对」回到初始状态。
// inboxFeedStore（Stage 1B-1）：收件箱数据源。初值保持演示夹具（mode = 'demo'，与既有屏一致）；
// 进入 live（会话票据就绪）时 enterLiveInbox() 清空演示数据，此后只由 app/live.ts 以 afterSeq 增量写入。

import type { CompanionDevice } from '../ccp/bindings/CompanionDevice';
import type { InboxCard } from '../ccp/bindings/InboxCard';
import type { InboxEvent } from '../ccp/bindings/InboxEvent';
import type { InboxSegment } from '../ccp/bindings/InboxSegment';
import { DEMO_CONNECTION, DEMO_DECISION, DEMO_INBOX, DEMO_INBOX_EVENTS, DEMO_ORCH_DRAFT, DEMO_SESSION } from './demo';
import { createStore, type Store } from './store';
import type { ConnectionView, PathKind, SignCaseId, ThemeChoice } from './view';

export interface SessionState {
  readonly connection: ConnectionView;
  readonly device: CompanionDevice;
}

export type ComposeMode = 'quick' | 'plan' | 'sandbox' | 'race' | 'direct';

export interface ComposeState {
  readonly mode: ComposeMode;
  readonly projectId: string;
  readonly budget: number;
  readonly refs: readonly string[];
  readonly prompt: string;
  readonly seats: readonly string[];
  readonly searching: boolean;
  readonly query: string;
  readonly advanced: boolean;
  readonly sent: boolean;
}

export type PairStep = 'scan' | 'sas' | 'perms' | 'passkey' | 'done';
export type PairFailure = 'expired' | 'mismatch' | 'rejected';

export interface PairState {
  readonly step: PairStep;
  readonly failure: PairFailure | null;
  /** 配对完成前是否已注册 Passkey；未注册时本设备最高 T1。 */
  readonly passkey: boolean;
}

export interface InboxUiState {
  readonly segment: InboxSegment;
}

export type InboxFeedMode = 'demo' | 'live';

/** 收件箱数据源：卡片快照（inbox.list）+ 增量事件（inbox.event，seq 升序去重）。 */
export interface InboxFeedState {
  readonly mode: InboxFeedMode;
  readonly cards: readonly InboxCard[];
  readonly events: readonly InboxEvent[];
  /** 已应用事件的最大 seq（companion.hello / inbox.subscribe 的 afterSeq）。 */
  readonly afterSeq: number;
  /** 游标断档：服务端无法从 afterSeq 续传，需全量刷新。 */
  readonly gap: boolean;
}

export interface DecisionUiState {
  readonly choice: string;
  readonly note: string;
  readonly submitted: boolean;
}

export interface FuseUiState {
  readonly accepted: boolean;
}

export interface BoundaryUiState {
  readonly expanded: boolean;
  readonly acknowledged: boolean;
}

export interface DiffUiState {
  readonly runId: string;
}

export interface SignUiState {
  readonly caseId: SignCaseId;
  readonly page: number;
  readonly code: string;
  readonly tampered: boolean;
  readonly signed: boolean;
}

export interface ResumeUiState {
  readonly refreshed: boolean;
  readonly switches: number;
}

export type RevokeStep = 'idle' | 'confirm' | 'revoked';
export type BuildHashState = 'loading' | 'ready' | 'unavailable';

export interface SettingsUiState {
  readonly push: boolean;
  readonly theme: ThemeChoice;
  readonly diagnostics: boolean;
  readonly revoke: RevokeStep;
  readonly buildHash: string | null;
  readonly buildHashState: BuildHashState;
}

export interface ToastState {
  readonly message: string | null;
}

const recommended = DEMO_DECISION.options.find((option) => option.recommended) ?? DEMO_DECISION.options[0];

const INITIAL = {
  session: { connection: DEMO_CONNECTION, device: DEMO_SESSION.device } as SessionState,
  compose: {
    mode: 'sandbox',
    projectId: DEMO_ORCH_DRAFT.projectId,
    budget: DEMO_ORCH_DRAFT.maxBudgetTokens,
    refs: DEMO_ORCH_DRAFT.refs,
    prompt: DEMO_ORCH_DRAFT.prompt,
    seats: ['seat-1', 'seat-2'],
    searching: false,
    query: '',
    advanced: false,
    sent: false,
  } as ComposeState,
  pair: { step: 'scan', failure: null, passkey: false } as PairState,
  inbox: { segment: 'all' } as InboxUiState,
  inboxFeed: {
    mode: 'demo',
    cards: DEMO_INBOX.cards,
    events: DEMO_INBOX_EVENTS,
    afterSeq: DEMO_INBOX_EVENTS.reduce((max, event) => Math.max(max, event.seq), 0),
    gap: false,
  } as InboxFeedState,
  decision: { choice: recommended.id, note: '', submitted: false } as DecisionUiState,
  fuse: { accepted: false } as FuseUiState,
  boundary: { expanded: false, acknowledged: false } as BoundaryUiState,
  diff: { runId: 'run-merge-1' } as DiffUiState,
  sign: { caseId: 'merge', page: 0, code: '', tampered: false, signed: false } as SignUiState,
  resume: { refreshed: false, switches: 0 } as ResumeUiState,
  settings: {
    push: true,
    theme: 'system',
    diagnostics: false,
    revoke: 'idle',
    buildHash: null,
    buildHashState: 'loading',
  } as SettingsUiState,
  toast: { message: null } as ToastState,
} as const;

export const sessionStore: Store<SessionState> = createStore(INITIAL.session);
export const composeStore: Store<ComposeState> = createStore(INITIAL.compose);
export const pairStore: Store<PairState> = createStore(INITIAL.pair);
export const inboxStore: Store<InboxUiState> = createStore(INITIAL.inbox);
export const inboxFeedStore: Store<InboxFeedState> = createStore(INITIAL.inboxFeed);
export const decisionStore: Store<DecisionUiState> = createStore(INITIAL.decision);
export const fuseStore: Store<FuseUiState> = createStore(INITIAL.fuse);
export const boundaryStore: Store<BoundaryUiState> = createStore(INITIAL.boundary);
export const diffStore: Store<DiffUiState> = createStore(INITIAL.diff);
export const signStore: Store<SignUiState> = createStore(INITIAL.sign);
export const resumeStore: Store<ResumeUiState> = createStore(INITIAL.resume);
export const settingsStore: Store<SettingsUiState> = createStore(INITIAL.settings);
export const toastStore: Store<ToastState> = createStore(INITIAL.toast);

/** 回到演示初始状态（单测隔离、吊销后重新配对）。 */
export function resetUiState(): void {
  sessionStore.set(INITIAL.session);
  composeStore.set(INITIAL.compose);
  pairStore.set(INITIAL.pair);
  inboxStore.set(INITIAL.inbox);
  inboxFeedStore.set(INITIAL.inboxFeed);
  decisionStore.set(INITIAL.decision);
  fuseStore.set(INITIAL.fuse);
  boundaryStore.set(INITIAL.boundary);
  diffStore.set(INITIAL.diff);
  signStore.set(INITIAL.sign);
  resumeStore.set(INITIAL.resume);
  settingsStore.set(INITIAL.settings);
  toastStore.set(INITIAL.toast);
}

/** 进入 live：清空演示收件箱（游标归零，等待 inbox.list 快照与 inbox.event 增量）。幂等。 */
export function enterLiveInbox(): void {
  if (inboxFeedStore.get().mode === 'live') return;
  inboxFeedStore.set({ mode: 'live', cards: [], events: [], afterSeq: 0, gap: false });
}

export function showToast(message: string): void {
  toastStore.set({ message });
}

export function dismissToast(): void {
  toastStore.set({ message: null });
}

/** 进入所见即所签屏前选定待签对象（翻页、确认码与签名状态一并复位）。 */
export function prepareSign(caseId: SignCaseId): void {
  signStore.set({ ...INITIAL.sign, caseId });
}

const PATH_CYCLE: readonly PathKind[] = ['lan', 'relay', 'offline', 'tailnet'];
const RTT_BY_PATH: Readonly<Record<PathKind, number | null>> = { lan: 18, tailnet: 46, relay: 120, offline: null };

/** 演示换路径：局域网 → 中继 → 重连中 → Tailnet → 局域网（换路径即新会话，seq 保持单调）。 */
export function cyclePath(): PathKind {
  const current = sessionStore.get().connection.path;
  const next = PATH_CYCLE[(PATH_CYCLE.indexOf(current) + 1) % PATH_CYCLE.length];
  sessionStore.update((state) => ({
    ...state,
    connection: { ...state.connection, path: next, rttMs: RTT_BY_PATH[next] },
  }));
  resumeStore.update((state) => ({ ...state, switches: state.switches + 1 }));
  return next;
}
