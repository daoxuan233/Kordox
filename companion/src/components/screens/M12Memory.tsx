// 记忆沉淀（#/memory，M4-M01 §8.5）：
// - memory.candidates.list 逐页跟随 nextCursor 拉齐（上限 MAX_PAGES 页，超出即提示在桌面查看其余候选）；
//   available === false →「记忆模块未装配」；-32601 →「桌面端版本过旧，暂不支持记忆沉淀」（特性探测，不重试）；
// - 每条合规候选三选一：沉淀到本目录（dir）/ 沉淀到全仓（repo）/ 不沉淀（none）→ memory.candidate.resolve
//   （T1：会话签名，无 WebAuthn）；
// - idempotencyKey 在一次用户操作内只生成一次：同一去向失败后的「重试」复用同一 idempotencyKey（网络重试不重复沉淀），
//   改选其他去向才是新的操作；
// - 回执 syncState === 'pending_sync' 且候选为回归测试 →「待同步」（落盘由桌面完成）；
// - 手机端不提供任何设置写路径（evidence.report / routing.learning / memory.astGrep）。

import {
  liveIssueText,
  liveSigned,
  newIdempotencyKey,
  onSessionScrub,
  runLiveQuery,
  useLiveMode,
  useLiveQuery,
} from '../../app/live-ui';
import { createStore, useStore } from '../../app/store';
import type { MemoryCandidateKind } from '../../ccp/bindings/MemoryCandidateKind';
import type { MemoryCandidateResolveResult } from '../../ccp/bindings/MemoryCandidateResolveResult';
import type { MemoryCandidatesListResult } from '../../ccp/bindings/MemoryCandidatesListResult';
import type { MemoryCandidateView } from '../../ccp/bindings/MemoryCandidateView';
import type { MemoryScope } from '../../ccp/bindings/MemoryScope';
import { useEffect } from '../../ui/runtime';
import { isMethodMissing, outdatedDesktopText } from '../ui/LiveBits';
import { Screen } from '../ui/Screen';
import { TierBadge } from '../ui/TierBadge';

const LIST_KEY = 'memory.candidates';
/** 候选分页上限（页）：超过即只展示已取得的部分并提示在桌面查看其余候选。 */
const MAX_PAGES = 20;

const KIND_LABEL: Readonly<Record<MemoryCandidateKind, string>> = {
  regression_test: '回归测试',
  ast_grep_rule: '结构检查规则',
  soft_rule: '软规则',
};

interface MemoryData {
  /** 桌面端尚无 memory.candidates.list（-32601）。 */
  readonly unsupported: boolean;
  readonly available: boolean;
  readonly items: readonly MemoryCandidateView[];
  /** 已达分页上限而仍有后续页。 */
  readonly more: boolean;
}

interface ResolveOp {
  readonly scope: MemoryScope;
  readonly idempotencyKey: string;
  readonly status: 'pending' | 'done' | 'error';
  readonly message: string | null;
  readonly result: MemoryCandidateResolveResult | null;
}

const opsStore = createStore<Readonly<Record<string, ResolveOp>>>({});
// 撤权 / 自吊销：沉淀进度与回执随统一清理入口同步清空。
onSessionScrub(() => opsStore.set({}));

/** 合规候选：标识与标题非空、类型属已知三类（其余一律不提供选择）。 */
function compliant(item: MemoryCandidateView): boolean {
  return (
    typeof item.candidateId === 'string' &&
    item.candidateId !== '' &&
    typeof item.title === 'string' &&
    item.title !== '' &&
    Object.hasOwn(KIND_LABEL, item.kind)
  );
}

async function resolveCandidate(candidate: MemoryCandidateView, scope: MemoryScope): Promise<void> {
  const id = candidate.candidateId;
  const previous = opsStore.get()[id];
  if (previous?.status === 'pending' || previous?.status === 'done') return;
  // 一次用户操作 = 选定一个去向；同一去向失败后的重试复用同一幂等键。
  const idempotencyKey =
    previous?.status === 'error' && previous.scope === scope ? previous.idempotencyKey : newIdempotencyKey();
  const set = (op: ResolveOp): void => opsStore.update((ops) => ({ ...ops, [id]: op }));
  set({ scope, idempotencyKey, status: 'pending', message: null, result: null });
  try {
    const result = await liveSigned('memory.candidate.resolve', { candidateId: id, scope, idempotencyKey });
    set({ scope, idempotencyKey, status: 'done', message: null, result });
  } catch (error) {
    const message = isMethodMissing(error) ? outdatedDesktopText('记忆沉淀') : liveIssueText(error);
    set({ scope, idempotencyKey, status: 'error', message, result: null });
  }
}

export function M12Memory() {
  return useLiveMode() ? <LiveMemory /> : <DemoMemory />;
}

function DemoMemory() {
  return (
    <Screen id="memory" back="inbox">
      <section class="card" aria-label="记忆沉淀">
        <p class="muted">连接电脑后，可在这里决定复盘提炼出的规则与回归测试是否沉淀。</p>
      </section>
    </Screen>
  );
}

function LiveMemory() {
  const query = useLiveQuery<MemoryData>(LIST_KEY);

  useEffect(() => {
    void runLiveQuery(LIST_KEY, async (runtime): Promise<MemoryData> => {
      const items: MemoryCandidateView[] = [];
      let cursor: string | null = null;
      try {
        for (let page = 0; page < MAX_PAGES; page += 1) {
          const result: MemoryCandidatesListResult = await runtime.call(
            'memory.candidates.list',
            cursor === null ? {} : { cursor },
          );
          if (!result.available) return { unsupported: false, available: false, items: [], more: false };
          items.push(...result.items);
          cursor = result.nextCursor;
          if (cursor === null) break;
        }
      } catch (error) {
        if (isMethodMissing(error)) return { unsupported: true, available: false, items: [], more: false };
        throw error;
      }
      return { unsupported: false, available: true, items, more: cursor !== null };
    });
  }, []);

  return (
    <Screen id="memory" back="inbox">
      {query.status === 'error' ? (
        <p class="hint risk" role="alert">
          {query.message}
        </p>
      ) : query.status !== 'ready' ? (
        <p class="muted" role="status">
          正在读取记忆候选…
        </p>
      ) : query.data.unsupported ? (
        <p class="desk-note" role="note">
          {outdatedDesktopText('记忆沉淀')}
        </p>
      ) : !query.data.available ? (
        <p class="desk-note" role="note">
          记忆模块未装配
        </p>
      ) : (
        <MemoryList data={query.data} />
      )}
    </Screen>
  );
}

function MemoryList({ data }: { readonly data: MemoryData }) {
  const items = data.items.filter(compliant);
  if (items.length === 0) {
    return (
      <section class="card" aria-label="记忆候选">
        <p class="muted">暂无待处理的记忆候选。</p>
      </section>
    );
  }
  return (
    <>
      <ul class="memory-list" aria-label="记忆候选">
        {items.map((item) => (
          <MemoryRow key={item.candidateId} item={item} />
        ))}
      </ul>
      {data.more && <p class="muted small">候选较多，其余请在桌面查看。</p>}
    </>
  );
}

const SCOPES: readonly { readonly scope: MemoryScope; readonly label: (item: MemoryCandidateView) => string }[] = [
  { scope: 'dir', label: (item) => `沉淀到本目录（${item.pathPrefix || '根目录'}）` },
  { scope: 'repo', label: () => '沉淀到全仓' },
  { scope: 'none', label: () => '不沉淀' },
];

function receiptText(item: MemoryCandidateView, op: ResolveOp): string {
  if (op.scope === 'none') return '已标记为不沉淀';
  return op.scope === 'dir' ? `已沉淀到本目录（${item.pathPrefix || '根目录'}）` : '已沉淀到全仓';
}

function MemoryRow({ item }: { readonly item: MemoryCandidateView }) {
  const op = useStore(opsStore, (ops) => ops[item.candidateId] ?? null);
  const pendingSync = op?.result?.syncState === 'pending_sync' && item.kind === 'regression_test';
  return (
    <li class="card memory-card" data-candidate={item.candidateId} aria-label={item.title}>
      <div class="row">
        <strong>{item.title}</strong>
        <TierBadge tier="t1" />
      </div>
      <p class="meta">
        <span class="pill">{KIND_LABEL[item.kind]}</span>
        <span>{item.projectId}</span>
        {item.pathPrefix && <span class="mono">{item.pathPrefix}</span>}
      </p>
      {item.rationale && <p class="muted">{item.rationale}</p>}
      {op?.status === 'done' ? (
        <p class="verdict-ok" role="status">
          {receiptText(item, op)}
          {pendingSync && <span class="pill"> 待同步</span>}
        </p>
      ) : op?.status === 'pending' ? (
        <p class="muted" role="status">
          正在提交…
        </p>
      ) : (
        <>
          {op?.status === 'error' && (
            <div class="actions">
              <p class="hint risk" role="alert">
                {op.message}
              </p>
              <button
                type="button"
                class="btn btn-secondary"
                onClick={() => {
                  void resolveCandidate(item, op.scope);
                }}
              >
                重试
              </button>
            </div>
          )}
          <div class="actions" role="group" aria-label={`沉淀去向：${item.title}`}>
            {SCOPES.map(({ scope, label }) => (
              <button
                key={scope}
                type="button"
                class={scope === 'none' ? 'btn btn-ghost' : 'btn btn-secondary'}
                data-scope={scope}
                onClick={() => {
                  void resolveCandidate(item, scope);
                }}
              >
                {label(item)}
              </button>
            ))}
          </div>
        </>
      )}
    </li>
  );
}
