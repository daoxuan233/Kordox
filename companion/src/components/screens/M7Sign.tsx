// 所见即所签：逐字段渲染待签摘要（confirm.summary）与规范化参数（params.normalized）；
// 未知字段与嵌套对象以原文 JSON 折叠展示（绝不隐藏），路径超过 50 条分页；部分 T3 需输入 4 位确认码。
// 签名前在本机按网关同口径重算 WebAuthn challenge 并与网关结果对照：不一致即拒签，不提供任何绕过。
// live 模式（已配对）：展示运行时交来的只读视图 PreparedConfirmation——已核验的完整载荷（confirm.summary 经分页还原）、
// 网关摘要视图原文、params.normalized、本机重算的挑战；滑动确认后以本机 Passkey 签名放行第二段（部分 T3 另需 4 位
// 确认码）；超出本设备预算封顶即拒签；第二段再次要求确认只提示「内容已变化」并等用户重新发起，绝不自动重签。
// M3-P01 R2：签署所绑定的事项转为只读 / 需回电脑 / 已处理 / 已退场时，运行层同步作废挑战；本屏另按同一复核停用滑动确认，
// approveSigning() 在取断言之前与放行第二段之前也各复核一次——已失效的事项绝不会被签出第二段。

import { DEMO_SIGN_BUDGET, DEMO_SIGN_DISPATCH, DEMO_SIGN_MERGE, DEMO_SIGN_REMOTE } from '../../app/demo';
import { liveSignStore } from '../../app/live';
import {
  approveSigning,
  cancelSigning,
  liveFlowStore,
  retrySigning,
  SIGN_TARGET_CHANGED_MESSAGE,
  useLiveDevice,
  useLiveMode,
  useSigningTargetValid,
} from '../../app/live-ui';
import { useStore } from '../../app/store';
import { sessionStore, showToast, signStore } from '../../app/ui-state';
import type { SignCase, SignCaseId, TierLevel } from '../../app/view';
import { webauthnChallenge } from '../../ccp/digest';
import { toHex } from '../../crypto/bytes';
import { formatClock, formatNumber, shortHex } from '../ui/labels';
import { RouteLink } from '../ui/RouteLink';
import { Screen } from '../ui/Screen';
import { SlideConfirm } from '../ui/SlideConfirm';
import { TierBadge } from '../ui/TierBadge';

export const SIGN_CASES: Readonly<Record<SignCaseId, SignCase>> = {
  merge: DEMO_SIGN_MERGE,
  dispatch: DEMO_SIGN_DISPATCH,
  budget: DEMO_SIGN_BUDGET,
  remote: DEMO_SIGN_REMOTE,
};

/** 路径类数组每页条数（超过即分页）。 */
export const PAGE_SIZE = 50;

const SUMMARY_LABELS: Readonly<Record<string, string>> = {
  title: '事项',
  project: '项目',
  target: '目标分支',
  files: '文件数',
  rollbackMinutes: '可回滚时长（分钟）',
  isolation: '隔离方式',
  node: '远端节点',
};

const PARAM_LABELS: Readonly<Record<string, string>> = {
  runId: '运行',
  taskCardId: '任务卡',
  expectedOutputsDigest: '产出摘要',
  expectedTargetState: '目标状态',
  approvedOutOfScopePaths: '获准越界文件',
  paths: '文件路径',
  allowRemerge: '允许重复合入',
  projectId: '项目',
  mode: '执行形态',
  prompt: '任务说明',
  refs: '引用文件',
  maxBudgetTokens: '单次预算',
  decisionId: '决策',
  expectedRev: '版本',
  choice: '选择',
  addBudgetTokens: '追加预算',
};

/** 把十六进制摘要的首位换成另一个值，模拟待签内容在传输途中被改动。 */
function tamper(hex: string): string {
  return (hex[0] === '0' ? '1' : '0') + hex.slice(1);
}

/** 本机按网关同口径重算 challenge（小写 hex）；缺少 WebAuthn 挑战时返回 null。 */
export function localChallengeHex(signCase: SignCase, tampered = false): string | null {
  const { request, detail } = signCase;
  if (!detail.webauthn) return null;
  return toHex(
    webauthnChallenge({
      method: request.method,
      action: request.action,
      tier: request.tier,
      confirmDigest: tampered ? tamper(detail.confirm.digest) : detail.confirm.digest,
      paramsDigest: detail.params.digest,
      nonce: detail.webauthn.nonce,
      deviceId: request.deviceId,
      sessionId: request.sessionId,
      requestId: request.requestId,
    }),
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function isScalar(value: unknown): value is string | number | boolean | null {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

function scalarText(value: string | number | boolean | null): string {
  if (value === null) return '无';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') return formatNumber(value);
  return value;
}

function RawJson({ label, value }: { readonly label: string; readonly value: unknown }) {
  return (
    <details class="raw-field">
      <summary>{label}（原文）</summary>
      <pre class="raw">{JSON.stringify(value, null, 2)}</pre>
    </details>
  );
}

function PathList({ items, page }: { readonly items: readonly string[]; readonly page: number }) {
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const current = Math.min(Math.max(0, page), pages - 1);
  const visible = items.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE);
  return (
    <div class="path-list">
      <ol class="paths" start={current * PAGE_SIZE + 1}>
        {visible.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ol>
      {pages > 1 && (
        <div class="pager">
          <button
            type="button"
            class="btn btn-ghost"
            disabled={current === 0}
            onClick={() => signStore.update((state) => ({ ...state, page: current - 1 }))}
          >
            上一页
          </button>
          <span class="muted small">
            第 {current + 1} / {pages} 页（共 {items.length} 条）
          </span>
          <button
            type="button"
            class="btn btn-ghost"
            disabled={current >= pages - 1}
            onClick={() => signStore.update((state) => ({ ...state, page: current + 1 }))}
          >
            下一页
          </button>
        </div>
      )}
    </div>
  );
}

function FieldValue({ value, page }: { readonly value: unknown; readonly page: number }) {
  if (isScalar(value)) return <span>{scalarText(value)}</span>;
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    if (value.length === 0) return <span>无</span>;
    return <PathList items={value as string[]} page={page} />;
  }
  return null;
}

function Fields({
  record,
  labels,
  page,
  ariaLabel,
}: {
  readonly record: Record<string, unknown>;
  readonly labels: Readonly<Record<string, string>>;
  readonly page: number;
  readonly ariaLabel: string;
}) {
  return (
    <dl class="kv fields" aria-label={ariaLabel}>
      {Object.entries(record).map(([name, value]) => {
        const label = labels[name];
        const known = label !== undefined;
        const plain = isScalar(value) || (Array.isArray(value) && value.every((item) => typeof item === 'string'));
        return (
          <div key={name} class="field-row" data-field={name} data-known={known ? 'true' : 'false'}>
            <dt>
              {label ?? '未识别字段'} <code class="mono small">{name}</code>
            </dt>
            <dd>{known && plain ? <FieldValue value={value} page={page} /> : <RawJson label={name} value={value} />}</dd>
          </div>
        );
      })}
    </dl>
  );
}

export function M7Sign() {
  return useLiveMode() ? <LiveSign /> : <DemoSign />;
}

function DemoSign() {
  const caseId = useStore(signStore, (state) => state.caseId);
  const page = useStore(signStore, (state) => state.page);
  const code = useStore(signStore, (state) => state.code);
  const tampered = useStore(signStore, (state) => state.tampered);
  const signed = useStore(signStore, (state) => state.signed);
  const budgetCap = useStore(sessionStore, (state) => state.device.maxTaskBudgetTokens);

  const signCase = SIGN_CASES[caseId];
  const { detail } = signCase;
  const summary = asRecord(detail.confirm.summary) ?? {};
  const normalized = asRecord(detail.params.normalized) ?? {};
  const local = localChallengeHex(signCase, tampered);
  const matches = local !== null && local === signCase.expectedChallengeHex;
  const budgetValue = signCase.budgetField ? normalized[signCase.budgetField] : undefined;
  const overBudget = typeof budgetValue === 'number' && budgetValue > budgetCap;
  const codeLength = detail.confirmCode?.length ?? 0;
  const codeReady = codeLength === 0 || code.length === codeLength;
  const canSign = matches && !overBudget && codeReady && !signed;

  const sign = (): void => {
    if (!canSign) return;
    signStore.update((state) => ({ ...state, signed: true }));
    showToast('签名已提交，等待电脑执行');
  };

  return (
    <Screen id="sign" back="inbox">
      <section class="card" aria-label="待签事项">
        <div class="row">
          <h2 class="card-title">{signCase.title}</h2>
          <TierBadge tier={signCase.tier} />
        </div>
        <p class="meta">
          <span class="mono">{signCase.request.method}</span>
          {detail.webauthn && <span>签名有效期至 {formatClock(detail.webauthn.expiresAt)}</span>}
        </p>
        <Fields record={summary} labels={SUMMARY_LABELS} page={page} ariaLabel="待签摘要" />
      </section>

      <section class="card" aria-label="规范化参数">
        <h2 class="card-title">将要执行的参数</h2>
        <Fields record={normalized} labels={PARAM_LABELS} page={page} ariaLabel="参数字段" />
        {typeof budgetValue === 'number' && (
          <p class={overBudget ? 'hint risk' : 'muted small'} role={overBudget ? 'alert' : undefined}>
            预算 {formatNumber(budgetValue)} · 本设备封顶 {formatNumber(budgetCap)}
            {overBudget ? ' · 超出封顶，拒绝签名' : ' · 未超出封顶'}
          </p>
        )}
      </section>

      <section class="card" aria-label="本机核对">
        <h2 class="card-title">本机核对</h2>
        <dl class="kv">
          <dt>摘要指纹</dt>
          <dd class="mono">{shortHex(tampered ? tamper(detail.confirm.digest) : detail.confirm.digest)}</dd>
          <dt>参数指纹</dt>
          <dd class="mono">{shortHex(detail.params.digest)}</dd>
          <dt>本机重算</dt>
          <dd class="mono">{local ? shortHex(local) : '无'}</dd>
          <dt>网关结果</dt>
          <dd class="mono">{shortHex(signCase.expectedChallengeHex)}</dd>
        </dl>
        {matches ? (
          <p class="verdict-ok">✓ 本机重算与网关一致，签名只对上面展示的内容生效。</p>
        ) : (
          <p class="hint risk" role="alert">
            摘要不一致：本机重算结果与网关不符，已拒绝签名。请回电脑核对待签内容。
          </p>
        )}
        {matches && !signed && (
          <button
            type="button"
            class="btn btn-ghost"
            onClick={() => signStore.update((state) => ({ ...state, tampered: true }))}
          >
            演示：模拟摘要被篡改
          </button>
        )}
      </section>

      {signed ? (
        <section class="card receipt" role="status">
          <strong>签名已提交</strong>
          <p class="muted">电脑收到签名后开始执行，结果会出现在收件箱。</p>
          <RouteLink to="evidence">查看证据与席位</RouteLink>
          <RouteLink to="inbox">返回收件箱</RouteLink>
        </section>
      ) : (
        matches && (
          <section class="card actions" aria-label="签名">
            {codeLength > 0 && (
              <label class="form-field">
                <span>请输入电脑屏幕上显示的 {codeLength} 位确认码</span>
                <input
                  class="code-input"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={codeLength}
                  value={code}
                  onInput={(event) => {
                    const next = event.currentTarget.value.replace(/\D/g, '').slice(0, codeLength);
                    event.currentTarget.value = next;
                    signStore.update((state) => ({ ...state, code: next }));
                  }}
                />
              </label>
            )}
            <button type="button" class="btn btn-primary btn-block" disabled={!canSign} onClick={sign}>
              使用 Passkey 签名
            </button>
          </section>
        )
      )}
    </Screen>
  );
}

// ── live：运行时交来的已核验只读视图 ──────────────────────────────────────────────────

const METHOD_LABEL: Readonly<Record<string, string>> = {
  'decision.resolve': '提交决策',
  'merge.apply': '签名合入',
  'merge.queue.apply': '签名合入批次',
  'merge.rollback': '回滚合入',
  'worktree.discard': '丢弃工作树',
  'orch.start': '下发任务',
};

/** live 字段名 → 界面说法（未列出的字段以「未识别字段」+ 原文 JSON 折叠展示，绝不隐藏）。 */
const LIVE_LABELS: Readonly<Record<string, string>> = {
  ...SUMMARY_LABELS,
  ...PARAM_LABELS,
  attempt: '轮次',
  targetWorktreeId: '目标工作树',
  expectedTargetHead: '目标提交',
  idempotencyKey: '幂等键',
  newMaxTokens: '追加后预算上限',
  note: '批注',
  mergeId: '合入记录',
  expectedPostMergeState: '合入后状态',
  worktreeId: '工作树',
  snapshot: '丢弃前建立快照',
  sessionId: '会话',
  templateId: '模板',
  resolvedAttempt: '采用的轮次',
  shadowRef: '合入前快照',
};

/** 预算类字段（与本设备 maxTaskBudgetTokens 对照）。 */
const BUDGET_FIELDS: readonly string[] = ['maxBudgetTokens', 'newMaxTokens', 'addBudgetTokens'];

function LiveSign() {
  const sign = useStore(liveSignStore, (state) => state);
  const flow = useStore(liveFlowStore, (state) => state);
  const page = useStore(signStore, (state) => state.page);
  const code = useStore(signStore, (state) => state.code);
  const device = useLiveDevice();
  const targetValid = useSigningTargetValid();
  const prepared = flow.awaiting ? sign.prepared : null;
  const title = flow.title ?? (sign.method ? METHOD_LABEL[sign.method] : null) ?? '待签事项';

  if (!prepared) {
    return (
      <Screen id="sign" back={flow.returnTo ?? 'inbox'}>
        <LiveSignStatus title={title} />
      </Screen>
    );
  }

  const payload = asRecord(prepared.payload) ?? {};
  const normalized = asRecord(prepared.normalized) ?? {};
  const budgetCap = device?.maxTaskBudgetTokens ?? null;
  const budgetField = BUDGET_FIELDS.find((name) => typeof normalized[name] === 'number');
  const budgetValue = budgetField ? (normalized[budgetField] as number) : null;
  const overBudget = budgetValue !== null && budgetCap !== null && budgetValue > budgetCap;
  const codeReady = !prepared.needsConfirmCode || /^\d{4}$/.test(code);
  const canSign = codeReady && !overBudget && !flow.approving && targetValid;
  const tier: TierLevel = prepared.tier;

  return (
    <Screen id="sign" back={flow.returnTo ?? 'inbox'}>
      <section class="card" aria-label="待签事项" data-live-sign={prepared.method}>
        <div class="row">
          <h2 class="card-title">{title}</h2>
          <TierBadge tier={tier} />
        </div>
        <p class="meta">
          <span class="mono">{prepared.method}</span>
          <span>签名有效期至 {formatClock(prepared.expiresAt)}</span>
        </p>
        <Fields record={payload} labels={LIVE_LABELS} page={page} ariaLabel="待签摘要" />
        <RawJson label="电脑下发的摘要视图" value={prepared.summary} />
      </section>

      <section class="card" aria-label="规范化参数">
        <h2 class="card-title">将要执行的参数</h2>
        <Fields record={normalized} labels={LIVE_LABELS} page={page} ariaLabel="参数字段" />
        {budgetValue !== null && budgetCap !== null && (
          <p class={overBudget ? 'hint risk' : 'muted small'} role={overBudget ? 'alert' : undefined}>
            预算 {formatNumber(budgetValue)} · 本设备封顶 {formatNumber(budgetCap)}
            {overBudget ? ' · 超出封顶，拒绝签名' : ' · 未超出封顶'}
          </p>
        )}
      </section>

      <section class="card" aria-label="本机核对">
        <h2 class="card-title">本机核对</h2>
        <dl class="kv">
          <dt>摘要指纹</dt>
          <dd class="mono">{shortHex(prepared.confirm.digest)}</dd>
          <dt>参数指纹</dt>
          <dd class="mono">{shortHex(prepared.paramsDigest)}</dd>
          <dt>本机重算</dt>
          <dd class="mono">{shortHex(toHex(prepared.challenge))}</dd>
        </dl>
        <p class="verdict-ok">✓ 本机已按电脑同口径重算摘要与挑战并逐字节核对一致，签名只对上面展示的内容生效。</p>
      </section>

      <section class="card actions" aria-label="签名">
        {!targetValid && (
          <p class="hint risk" role="alert">
            {SIGN_TARGET_CHANGED_MESSAGE}
          </p>
        )}
        {prepared.needsConfirmCode && (
          <label class="form-field">
            <span>请输入电脑屏幕上显示的 4 位确认码</span>
            <input
              class="code-input"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={4}
              value={code}
              onInput={(event) => {
                const next = event.currentTarget.value.replace(/\D/g, '').slice(0, 4);
                event.currentTarget.value = next;
                signStore.update((state) => ({ ...state, code: next }));
              }}
            />
          </label>
        )}
        {flow.approving ? (
          <p class="muted" role="status">
            正在等待 Passkey 验证…
          </p>
        ) : (
          <SlideConfirm
            label="滑动确认并使用 Passkey 签名"
            disabled={!canSign}
            onConfirm={() => {
              void approveSigning(prepared.needsConfirmCode ? code : undefined);
            }}
          />
        )}
        <button type="button" class="btn btn-ghost" onClick={cancelSigning}>
          放弃本次签署
        </button>
      </section>
    </Screen>
  );
}

function LiveSignStatus({ title }: { readonly title: string }) {
  const flow = useStore(liveFlowStore, (state) => state);
  if (flow.submitting) {
    return (
      <section class="card" role="status" aria-label="签名状态">
        <h2 class="card-title">{title}</h2>
        <p class="muted">正在向电脑请求待签内容…</p>
      </section>
    );
  }
  switch (flow.outcome) {
    case 'done':
      return (
        <section class="card receipt" role="status" aria-label="签名状态">
          <strong>签名已提交</strong>
          <p class="muted">电脑收到签名后开始执行，结果会出现在收件箱。</p>
          {flow.returnTo && <RouteLink to={flow.returnTo}>返回处理页</RouteLink>}
          <RouteLink to="inbox">返回收件箱</RouteLink>
        </section>
      );
    case 'cancelled':
      return (
        <section class="card" role="status" aria-label="签名状态">
          <strong>已取消签名</strong>
          <p class="muted">没有向电脑提交任何操作。</p>
          <RouteLink to="inbox">返回收件箱</RouteLink>
        </section>
      );
    case 'changed':
    case 'refused':
    case 'failed':
      return (
        <section class="card card-danger" aria-label="签名状态">
          <h2 class="card-title">{title}</h2>
          <p class="hint risk" role="alert">
            {flow.message}
          </p>
          {flow.outcome !== 'failed' && (
            <button
              type="button"
              class="btn btn-secondary"
              onClick={() => {
                void retrySigning();
              }}
            >
              重新发起并核对
            </button>
          )}
          <RouteLink to="inbox">返回收件箱</RouteLink>
        </section>
      );
    default:
      return (
        <section class="card" role="status" aria-label="签名状态">
          <strong>暂无待签事项</strong>
          <p class="muted">需要生物识别确认的操作会在这里逐字段展示后再签名。</p>
          <RouteLink to="inbox">返回收件箱</RouteLink>
        </section>
      );
  }
}
