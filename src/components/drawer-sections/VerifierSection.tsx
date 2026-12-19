/**
 * 节点属性 · 验证要求（懒加载小节）。
 *
 * - 必须通过 / 仅提示 / 跳过验证；只读预览当前项目的验证配置：检查清单、信任状态与自动修复上限
 *   （ipc.verifyProfileGet({ projectId, runId })）。
 * - 运行中的任务卡切到「跳过验证」走服务端两段确认（approval/service.rs · ModeOverride → accept_unverified）：
 *   首次提交冻结 { requestId, runId, taskCardId, rev, mode: 'skip' } 并不附票发送；收到 CONFIRMATION_REQUIRED 时用
 *   ConfirmGate 展示服务端挑战，用户确认后以同一冻结请求（同一 requestId）附 { confirm: { reason, digest } } 重发一次。
 *   携票重发收到新的挑战 → 旧票作废、等待用户重新确认；收到 CONFIRM_DIGEST_MISMATCH（或无法识别的确认要求）→ 转
 *   「确认已失效」，绝不自动发出无票请求，只有用户点击「重新提交以获取最新确认」才以同一冻结请求不附票发送一次。
 * - 没有任务卡（模板编辑中）时只记录选择，跳过验证前给出本地知情确认，不发出任何请求。
 * - 覆写成功后的修订号（R3 · M08）：服务端每次覆写成功令该卡 rev + 1（approval/service.rs），而同一 run.rev 的运行快照会被
 *   applyRunEvent 拒收——成功后立即把编排 store 中该卡的 verifyMode / rev 原位同步为本次生效值（syncCardVerifyMode，本懒加载
 *   分包内完成，入口零增长），本小节同时跟踪当前生效的修订号并随卡片快照（initialMode / card.rev）更新：同一打开周期内连续覆写、
 *   或收起后重开再覆写，都展示最新模式并携带递增后的 rev。
 */

import { useEffect, useRef, useState } from 'react';
import type { CardVerifyOverrideReq, VerifyMode, VerifyProfileView } from '../../ipc/types';
import { ipc } from '../../ipc/client';
import { toAppError } from '../../ipc/errors';
import { useOrchestrationStore } from '../../state/orchestration';
import { ConfirmGate } from '../common/ConfirmGate';
import { confirmationCopy, readConfirmChallenge, type ConfirmChallenge } from '../common/confirmationCopy';
import './drawerSections.css';

export const VERIFY_MODES: readonly VerifyMode[] = ['required', 'advisory', 'skip'];

export const VERIFY_MODE_LABEL: Readonly<Record<VerifyMode, string>> = {
  required: '必须通过',
  advisory: '仅提示',
  skip: '跳过验证',
};

export const VERIFY_INVALIDATED_TITLE = { expired: '确认已过期', changed: '确认内容已变化' } as const;
export const VERIFY_REISSUE_LABEL = '重新提交以获取最新确认';

export interface VerifyPreview {
  checks: string[];
  trusted: boolean;
  selfHealMax: number | null;
}

/** 从验证配置文本中提取检查项与自动修复上限（只读预览，不做完整解析）。 */
export function readVerifyPreview(profile: Pick<VerifyProfileView, 'configToml' | 'trustedAt'>): VerifyPreview {
  const checks = [...profile.configToml.matchAll(/^\s*id\s*=\s*"([^"\n]+)"/gm)].map((match) => match[1]);
  const heal = /^\s*self_heal_max\s*=\s*(\d+)/m.exec(profile.configToml);
  return { checks, trusted: profile.trustedAt !== null, selfHealMax: heal ? Number(heal[1]) : null };
}

export interface VerifyCardTarget {
  runId: string;
  taskCardId: string;
  rev: number;
}

export interface VerifierSectionProps {
  projectId?: string | null;
  runId?: string | null;
  card?: VerifyCardTarget | null;
  initialMode?: VerifyMode;
}

/** 跳过验证的确认流程：本地知情确认（无任务卡）/ 服务端挑战 / 携票重发后确认已失效。 */
type SkipFlow =
  | { kind: 'local' }
  | { kind: 'challenge'; challenge: ConfirmChallenge }
  | { kind: 'invalidated'; previous: ConfirmChallenge; expired: boolean };

function newRequestId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const FAILED_TEXT = '未能更新验证要求，请稍后重试。';

/**
 * 验证覆写成功后同步编排 store 中该任务卡的快照（纯本地映射替换）：verifyMode 与 rev 换成本次生效值；只增不减（已收到
 * 更新的运行快照时不回退），运行或任务卡不在 store 中时不做任何事（不触发订阅）。
 */
export function syncCardVerifyMode(runId: string, taskCardId: string, mode: VerifyMode, rev: number): void {
  useOrchestrationStore.setState((state) => {
    const run = Object.hasOwn(state.runs, runId) ? state.runs[runId] : undefined;
    const target = run?.taskCards.find((item) => item.id === taskCardId);
    if (!run || !target || target.rev >= rev) return state;
    const taskCards = run.taskCards.map((item) => (item === target ? { ...item, verifyMode: mode, rev } : item));
    return { runs: { ...state.runs, [runId]: { ...run, taskCards } } };
  });
}

export default function VerifierSection({ projectId = null, runId = null, card = null, initialMode = 'required' }: VerifierSectionProps) {
  const [mode, setMode] = useState<VerifyMode>(initialMode);
  const [flow, setFlow] = useState<SkipFlow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<VerifyPreview | null>(null);
  /** 首次提交时冻结的跳过验证请求（携票重发与重新提交都只用它）。 */
  const frozenRef = useRef<Readonly<CardVerifyOverrideReq> | null>(null);
  /** 已用过的挑战摘要：同一挑战只发一次。 */
  const usedRef = useRef(new Set<string>());
  /** 当前已生效的任务卡修订号：下一次覆写携带它；覆写成功后递增，卡片快照更新时以快照为准。 */
  const revRef = useRef(card?.rev ?? 0);
  const cardRev = card?.rev ?? null;

  // 卡片快照（验证要求 / 修订号）更新：展示与下一次覆写都跟随最新值（含本地同步后的快照、收起后重开）
  useEffect(() => {
    setMode(initialMode);
    if (cardRev !== null) revRef.current = cardRev;
  }, [initialMode, cardRev]);

  /** 覆写成功：服务端已令该卡 rev + 1——本小节与编排 store 中的任务卡同步为本次生效的模式与修订号。 */
  const applied = (next: VerifyMode, usedRev: number): void => {
    setMode(next);
    if (!card) return;
    revRef.current = Math.max(revRef.current, usedRev + 1);
    syncCardVerifyMode(card.runId, card.taskCardId, next, usedRev + 1);
  };

  useEffect(() => {
    if (!projectId) return undefined;
    let alive = true;
    Promise.resolve()
      .then(() => ipc.verifyProfileGet({ projectId, runId }))
      .then((profile) => {
        if (alive && profile) setPreview(readVerifyPreview(profile));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [projectId, runId]);

  /** 非跳过的模式：直接提交（服务端不要求确认，也不接受确认票据）。 */
  const apply = async (next: VerifyMode): Promise<void> => {
    setError(null);
    if (!card) {
      setMode(next);
      return;
    }
    const rev = revRef.current;
    setBusy(true);
    try {
      await ipc.cardVerifyOverride({ requestId: newRequestId(), runId: card.runId, taskCardId: card.taskCardId, rev, mode: next });
    } catch {
      setError(FAILED_TEXT);
      return;
    } finally {
      setBusy(false);
    }
    applied(next, rev);
  };

  /** 发送冻结的跳过验证请求：challenge = 本次所附确认（缺省不附票）。 */
  const sendSkip = async (challenge: ConfirmChallenge | null): Promise<void> => {
    const frozen = frozenRef.current;
    if (!frozen) return;
    setBusy(true);
    setError(null);
    try {
      await ipc.cardVerifyOverride(challenge ? { ...frozen, confirm: { reason: challenge.gate.reason, digest: challenge.gate.digest } } : frozen);
      frozenRef.current = null;
      setFlow(null);
      applied('skip', frozen.rev);
    } catch (raw) {
      const failure = toAppError(raw);
      const next = readConfirmChallenge(failure, 'accept_unverified');
      if (next) {
        // 首次挑战，或携票重发换来新挑战：旧票作废，等待用户确认（不自动组票重发）
        setFlow({ kind: 'challenge', challenge: next });
      } else if (challenge && failure.is('CONFIRM_DIGEST_MISMATCH', 'CONFIRMATION_REQUIRED')) {
        const detail: unknown = failure.detail;
        setFlow({ kind: 'invalidated', previous: challenge, expired: isRecord(detail) && detail.diagnostic === 'expired' });
      } else {
        frozenRef.current = null;
        setFlow(null);
        setError(FAILED_TEXT);
      }
    } finally {
      setBusy(false);
    }
  };

  const startSkip = (): void => {
    setError(null);
    if (!card) {
      setFlow({ kind: 'local' });
      return;
    }
    usedRef.current = new Set();
    frozenRef.current = Object.freeze({ requestId: newRequestId(), runId: card.runId, taskCardId: card.taskCardId, rev: revRef.current, mode: 'skip' });
    void sendSkip(null);
  };

  const confirmChallenge = async (): Promise<void> => {
    if (busy || flow?.kind !== 'challenge') return;
    const { challenge } = flow;
    if (usedRef.current.has(challenge.gate.digest)) return;
    usedRef.current.add(challenge.gate.digest);
    await sendSkip(challenge);
  };

  const reissue = async (): Promise<void> => {
    if (busy || flow?.kind !== 'invalidated') return;
    await sendSkip(null);
  };

  const dismiss = (): void => {
    if (busy) return;
    frozenRef.current = null;
    setFlow(null);
  };

  const target = card ? card.taskCardId : '当前节点';

  return (
    <section className="dsx-section" aria-label="验证要求">
      <div className="wfe-field">
        <span className="wfe-label">验证要求</span>
        <div className="wfe-seg" role="radiogroup" aria-label="验证要求">
          {VERIFY_MODES.map((item) => (
            <button
              key={item}
              type="button"
              role="radio"
              aria-checked={mode === item}
              className={`wfe-seg-opt${mode === item ? ' is-on' : ''}`}
              disabled={busy || flow !== null}
              onClick={() => {
                if (item === mode) return;
                if (item === 'skip') startSkip();
                else void apply(item);
              }}
            >
              {VERIFY_MODE_LABEL[item]}
            </button>
          ))}
        </div>
        {!card && <p className="dsx-note">运行时对每张任务卡生效。</p>}
        {error && (
          <p className="dsx-note" role="alert">
            {error}
          </p>
        )}
      </div>

      {flow?.kind === 'local' && (
        <ConfirmGate
          action="跳过验证"
          target={target}
          impact="产出将不经验证进入后续流程，并标记为未验证。"
          reasonCopy={{ title: '接受未验证的产出', detail: '跳过验证后，产出不会因此变为已验证。' }}
          tier="t2"
          busy={false}
          onCancel={() => setFlow(null)}
          onConfirm={async () => {
            setMode('skip');
            setFlow(null);
          }}
        />
      )}

      {flow?.kind === 'challenge' && (
        <ConfirmGate
          key={`challenge:${flow.challenge.gate.digest}`}
          action="跳过验证"
          target={target}
          impact="产出将不经验证进入后续流程，任务卡标记为未验证。确认后以发起时的同一份请求附上服务端签发的确认重新提交。"
          challenge={flow.challenge}
          busy={busy}
          onCancel={dismiss}
          onConfirm={confirmChallenge}
        >
          {flow.challenge.summary && (
            <p className="confirm-gate-note" data-testid="verify-summary">
              服务端说明：{confirmationCopy(flow.challenge.summary)}
            </p>
          )}
        </ConfirmGate>
      )}

      {flow?.kind === 'invalidated' && (
        <ConfirmGate
          key={`void:${flow.previous.gate.digest}`}
          action="跳过验证"
          target={target}
          impact="服务端已不再接受之前的确认。是否重新提交由你决定，不会自动发出任何请求。"
          challenge={flow.previous}
          invalidated={flow.expired ? VERIFY_INVALIDATED_TITLE.expired : VERIFY_INVALIDATED_TITLE.changed}
          busy={busy}
          confirmLabel={VERIFY_REISSUE_LABEL}
          cancelLabel="放弃"
          onCancel={dismiss}
          onConfirm={reissue}
        />
      )}

      {preview && (
        <div className="wfe-field" data-testid="verify-preview">
          <span className="wfe-label">验证配置</span>
          <p className="dsx-note">
            {preview.trusted ? '已信任' : '尚未信任'}
            {' · '}
            {preview.selfHealMax === null ? '自动修复上限未设置' : preview.selfHealMax === 0 ? '自动修复不设上限' : `自动修复最多 ${preview.selfHealMax} 轮`}
          </p>
          {preview.checks.length > 0 ? (
            <ul className="dsx-checks" aria-label="检查清单">
              {preview.checks.map((check) => (
                <li key={check}>
                  <code>{check}</code>
                </li>
              ))}
            </ul>
          ) : (
            <p className="dsx-note">未读取到检查清单。</p>
          )}
        </div>
      )}
    </section>
  );
}
