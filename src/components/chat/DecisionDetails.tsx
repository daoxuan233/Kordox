/**
 * 验证 / 收割 / 席位 4 类决策卡的详情面板与前置安全规则（DecisionCard 的二级懒分包，不进入口）。
 *
 * - 载荷解析见 decisionPayload.ts（对齐后端真实 context 形状）。
 * - 验证日志只有通过后端日志契约信封校验时才显示并标注「已脱敏裁剪」；格式异常或未确认脱敏的文本一律不渲染，
 *   只提示「仅显示上方安全摘要」。
 * - 收割发现项：完整性红线锁定禁选并阻止接受；缺少可核对内容的风险项不提供勾选、不生成占位文案，并阻止接受；
 *   其余风险项须逐项勾选后才可提交「接受发现项」。
 * - 席位确认：无法识别命中规则、目标设备或执行席位时禁用「确认使用该席位」，只保留改用其他席位与停止。
 * - 服务端确认原因：信任验证命令 → verify_trust；接受未验证 → accept_unverified；接受发现项 → harvest_findings；
 *   确认席位 → placement_confirm / unverified_seat；本次以弱隔离运行 → run_weak_isolation（T3）；
 *   提高预算 / 本次不限 → budget_override。
 * - 沙箱不可用 / 超出预算 / 执行额度已用尽三类卡：解析 context JSON 给出被挂起步骤、所需强度、超限维度、冷却作用域化名与
 *   预计恢复条件；沙箱卡四个字段须全部可识别（未知网络策略绝不原样显示），容量卡的工具 / 别名须通过安全形状校验；
 *   解析失败或形状不符一律只读降级（只能停止编排），并保留「在详情中查看原始字段名」入口（只列字段名，不显示值）。
 *   一律只提交选项字符串；唯一的数值参数是后端既有的「提高预算」新上限（options.newMaxTokens）。
 */

import { Fragment, useId, useMemo, useState, type ReactNode } from 'react';
import type {
  ConfirmReason,
  DecisionChoiceKind,
  DecisionView,
  OrchDecideOptions,
  OrchestrationRunView,
  TaskCardView,
} from '../../ipc/types';
import { useCliStatusStore } from '../../state/cliStatus';
import {
  BUDGET_DIM_LABEL,
  ISOLATION_LABEL,
  formatTokens,
  nodeSourceLabel,
  type BudgetDimension,
} from '../../state/runInsightsModel';
import { BudgetMeter } from '../run-insights/BudgetMeter';
import { RunInsightsButton } from '../run-insights/RunInsightsButton';
import { STEP_KIND_LABEL } from '../run-insights/timelineFormat';
import '../run-insights/runInsights.css';
import {
  CHECK_LABEL,
  SANDBOX_NETWORK_LABEL,
  UNVERIFIABLE_RISK,
  contextFieldNames,
  readBudgetExceeded,
  readCapacityTarget,
  readHarvest,
  readSandboxRequest,
  readSeat,
  readVerifyFailure,
  readVerifyProfile,
  type BudgetExceeded,
  type CapacityTarget,
  type Finding,
  type SandboxRequest,
  type Seat,
  type VerifyFailure,
  type VerifyProfile,
  type VerifyProfileDiff,
} from './decisionPayload';
import { formatTurnTime } from './spanMeta';
import { SWITCH_SEAT_NOTE } from '../drawer-sections/routeAdjustmentCopy';
import './decisionDetails.css';

export interface DecisionDetailsPolicy {
  panel: (locked: boolean) => ReactNode;
  /** 前端附加的前置安全阻断（与后端 disabledReason 并列展示）。 */
  blockedReason: (choice: DecisionChoiceKind) => string | null;
  risk: (choice: DecisionChoiceKind) => string | undefined;
  challengeReason: (choice: DecisionChoiceKind) => ConfirmReason | readonly ConfirmReason[] | undefined;
  /** 服务端安全守卫拒绝该选择时的自然中文说明。 */
  forbidden: (choice: DecisionChoiceKind) => string | undefined;
  /** 选项按钮上的附加徽标。 */
  badge: (choice: DecisionChoiceKind) => string | undefined;
  /** 选项需要的后端既有参数（目前只有「提高预算」的新上限）；不新增任何载荷字段。 */
  requestOptions: (choice: DecisionChoiceKind) => Pick<OrchDecideOptions, 'newMaxTokens'> | undefined;
}

const ENVIRONMENT_NOTE = '当前桌面环境直接执行验证命令（尚未启用操作系统级网络隔离）。';
const UNLIMITED_HEAL_NOTE = '自动修复未设轮次上限，已用轮数仍会记录。反复失败可能增加运行时间和费用。';

const CONFIRM_RISK: Readonly<Partial<Record<DecisionChoiceKind, string>>> = {
  accept_unverified: '产出尚未通过验证。接受后将标记为未验证，并继续后续流程。',
  trust_and_run: ENVIRONMENT_NOTE,
  accept_findings: '已核对的风险项将按当前内容进入后续合入流程。该选择会写入审计。',
  confirm_seat: '将由所选席位继续执行；尚未验证的能力不会因此变为已验证。',
};

const CHALLENGE_REASON: Readonly<Partial<Record<DecisionChoiceKind, ConfirmReason | readonly ConfirmReason[]>>> = {
  trust_and_run: 'verify_trust',
  accept_unverified: 'accept_unverified',
  accept_findings: 'harvest_findings',
  confirm_seat: ['placement_confirm', 'unverified_seat', 'unsandboxed_write'],
  run_weak_isolation: 'run_weak_isolation',
  raise_budget: 'budget_override',
  unlimited_this_run: 'budget_override',
};

const FORBIDDEN: Readonly<Partial<Record<DecisionChoiceKind, string>>> = {
  trust_and_run: '只有桌面端用户可以信任验证命令，且只接受仓库或自动探测得到的验证配置。',
  accept_unverified: '当前安全策略不允许接受未验证的产出。',
  accept_findings: '存在完整性红线或发现项已变化，服务端拒绝接受；请按最新状态重新核对。',
  confirm_seat: '当前安全策略不允许确认该席位。',
  run_weak_isolation: '只有桌面端用户可以授权弱隔离运行；该授权只对本步骤本次尝试有效，已使用或尝试已变化时会被拒绝。',
  raise_budget: '当前安全策略不允许提高本次运行的预算。',
  unlimited_this_run: '当前安全策略不允许解除本次运行的预算上限。',
};

/** 新 kind 解析失败时的只读降级说明（只保留「停止编排」）。 */
export const CONTEXT_DEGRADED_NOTE = '决策上下文无法解析，已只读降级显示：只能停止编排。';
export const CONTEXT_FIELDS_LABEL = '在详情中查看原始字段名';

/** 「提高预算」新上限：正的安全整数，且大于当前上限与已用量。 */
export function raiseAmountError(raw: string, current: { maxTokens: number | null; used: number | null }): string | null {
  const text = raw.trim();
  if (text === '') return '请先填写新的令牌上限。';
  if (!/^\d+$/.test(text)) return '新的令牌上限须为正整数。';
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value <= 0) return '新的令牌上限超出可接受范围。';
  if (current.maxTokens !== null && value <= current.maxTokens) return `新的令牌上限须大于当前上限 ${formatTokens(current.maxTokens)}。`;
  if (current.used !== null && value <= current.used) return `新的令牌上限须大于已用 ${formatTokens(current.used)}。`;
  return null;
}

function dimsText(dims: readonly BudgetDimension[]): string {
  return dims.map((dim) => `${BUDGET_DIM_LABEL[dim]}维`).join('、');
}

/** 「本次不限」将解除的维与仍计量的维（令牌维解除不连带成本维）。 */
export function unlimitedScopeText(dims: readonly BudgetDimension[]): string {
  const kept = (['tokens', 'cost'] as const).filter((dim) => !dims.includes(dim));
  return kept.length === 0
    ? `将解除本次运行的${dimsText(dims)}上限，两维均不再限制。`
    : `将解除本次运行的${dimsText(dims)}上限；${dimsText(kept)}仍按上限计量。`;
}

const VERIFY_MODE_LABEL: ReadonlyMap<string, string> = new Map([
  ['required', '必须通过'],
  ['advisory', '仅提示（失败不阻断）'],
  ['skip', '跳过验证'],
]);

/** null 显示「未提供」；undefined 整行省略。 */
type Fact = readonly [string, ReactNode | undefined];

function Facts({ items }: { items: readonly Fact[] }) {
  return (
    <dl className="dd-facts">
      {items.filter(([, value]) => value !== undefined).map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value ?? '未提供'}</dd>
        </div>
      ))}
    </dl>
  );
}

function VerifyFailed({ failure, rounds }: { failure: VerifyFailure; rounds: number | null }) {
  const { log } = failure;
  return (
    <>
      <p className="dd-warning">
        <span className="pill-badge warn">未验证</span> 当前产出未通过验证。
      </p>
      <Facts
        items={[
          ['失败检查', failure.check && <code>{failure.check}</code>],
          ['验证命令', failure.argv ? <code>{JSON.stringify(failure.argv)}</code> : undefined],
          ['退出码', failure.exitCode],
          ['已用修复轮数', failure.roundsUsed ?? rounds],
        ]}
      />
      {failure.unlimitedHeal && <p className="dd-warning">{UNLIMITED_HEAL_NOTE}</p>}
      {log === null ? (
        <p>未提供验证日志。</p>
      ) : log.trusted ? (
        <details className="dd-log" open>
          <summary>不可信验证输出，已脱敏裁剪（最多 16 KiB）</summary>
          <pre data-testid="verify-output">{log.text}</pre>
          {log.truncated && <p>日志或受影响的文件过长，已省略部分内容。</p>}
        </details>
      ) : (
        <p className="dd-warning" data-testid="verify-withheld">不可信验证输出：格式异常或未确认脱敏，仅显示上方安全摘要。</p>
      )}
    </>
  );
}

const DIFF_FLAGS: ReadonlyArray<readonly ['defaultsChanged' | 'worktreeChanged' | 'orderChanged', string]> = [
  ['defaultsChanged', '默认设置已变更（验证模式、自动修复上限、默认时限或透传的环境变量）'],
  ['worktreeChanged', '工作树策略已变更（依赖准备方式或是否允许运行仓库钩子）'],
  ['orderChanged', '检查的执行顺序已调整'],
];

function CheckIds({ ids }: { ids: readonly (string | null)[] }) {
  return (
    <>
      {ids.map((id, index) => (
        <Fragment key={index}>
          {index > 0 && '、'}
          {id === null ? '无法读取的检查项' : <code>{id}</code>}
        </Fragment>
      ))}
    </>
  );
}

/** 主仓 `.kordox/verify.toml` 相对上次信任配置的变更摘要。 */
function VerifyDiff({ diff }: { diff: VerifyProfileDiff }) {
  const flags = DIFF_FLAGS.filter(([key]) => diff[key]);
  const unchanged = diff.added.length + diff.removed.length + diff.changed.length + flags.length === 0;
  return (
    <section className="dd-diff" aria-label="与上次信任的验证配置相比" data-testid="verify-diff">
      <p>
        {diff.previousSha ? (
          <>
            与上次信任的验证配置相比（上次 SHA-256：<code>{diff.previousSha}</code>）：
          </>
        ) : diff.firstTrust ? (
          '此前没有已信任的验证配置，所列检查均为首次信任：'
        ) : (
          '无法读取上次信任的配置指纹，以下变更摘要仅供参考：'
        )}
      </p>
      <ul className="dd-list">
        {diff.added.length > 0 && (
          <li>
            新增检查：<CheckIds ids={diff.added} />
          </li>
        )}
        {diff.removed.length > 0 && (
          <li>
            移除检查：<CheckIds ids={diff.removed} />
          </li>
        )}
        {diff.changed.map((change, index) => (
          <li key={`changed-${index}`}>
            修改检查：<CheckIds ids={[change.id]} />
            {change.fields.length > 0 ? `（${change.fields.join('、')}有变化）` : '（内容有变化）'}
          </li>
        ))}
        {flags.map(([key, text]) => (
          <li key={key}>{text}</li>
        ))}
        {unchanged && <li>检查清单与设置均未变化</li>}
      </ul>
    </section>
  );
}

function VerifyUntrusted({ profile }: { profile: VerifyProfile }) {
  const { commands } = profile;
  return (
    <>
      <Facts
        items={[
          ['.kordox/verify.toml SHA-256', profile.sha && <code>{profile.sha}</code>],
          ['验证模式', profile.mode === null ? undefined : (VERIFY_MODE_LABEL.get(profile.mode) ?? profile.mode)],
          ['自动修复上限', profile.selfHealMax === null ? undefined : profile.selfHealMax === 0 ? '不设上限' : `${profile.selfHealMax} 轮`],
        ]}
      />
      {profile.explain && <p>{profile.explain}</p>}
      {profile.diff && <VerifyDiff diff={profile.diff} />}
      <p className="dd-warning">{ENVIRONMENT_NOTE}</p>
      {profile.selfHealMax === 0 && <p className="dd-warning">{UNLIMITED_HEAL_NOTE}</p>}
      {profile.repoHooks && <p className="dd-warning">该验证配置允许运行仓库自带的钩子脚本。</p>}
      {profile.env.length > 0 && <p>透传的环境变量：{profile.env.join('、')}</p>}
      {commands.length > 0 ? (
        <ol className="dd-list" aria-label="待信任的验证命令">
          {commands.map((command, index) => {
            if (!command) return <li key={index}>命令明细无法读取</li>;
            const meta = [
              command.cwd && `目录：${command.cwd}`,
              command.timeout && `时限：${command.timeout}`,
              command.whenChanged.length > 0 && `仅在这些路径变更时运行：${command.whenChanged.join('、')}`,
            ].filter(Boolean);
            return (
              <li key={index}>
                {command.name && <strong>{command.name} </strong>}
                {command.level && <span className="dd-finding-detail">{command.level}</span>}
                <code>{JSON.stringify(command.argv)}</code>
                {meta.length > 0 && <p>{meta.join(' · ')}</p>}
              </li>
            );
          })}
        </ol>
      ) : (
        <p>未提供验证命令清单。</p>
      )}
    </>
  );
}

function HarvestFindings({ findings, checked, locked, onCheck }: {
  findings: readonly Finding[];
  checked: ReadonlySet<number>;
  locked: boolean;
  onCheck: (index: number, checked: boolean) => void;
}) {
  const groups = new Map<string, Finding[]>();
  let risks = 0;
  let outOfScope = 0;
  for (const item of findings) {
    const key = item.checkId !== null && CHECK_LABEL.has(item.checkId) ? item.checkId : '';
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
    if (item.kind === 'risk' && item.problem === null) {
      risks += 1;
      if (item.checkId === 'write_scope') outOfScope += 1;
    }
  }
  return (
    <>
      {risks > 0 && <p>已核对 {checked.size}/{risks} 项风险</p>}
      {outOfScope > 0 && <p className="dd-warning">其中 {outOfScope} 项超出任务写入范围，接受时需要再次逐项确认。</p>}
      {findings.length === 0 && <p>未提供可核对的发现项。</p>}
      {[...groups].map(([key, items]) => (
        <fieldset key={key} className="dd-group" disabled={locked}>
          <legend>{CHECK_LABEL.get(key) ?? '其他检查'}</legend>
          <ul className="dd-list">
            {items.map(({ index, kind, subject, detail, problem }) => (
              <li key={index}>
                {problem !== null ? (
                  <p className="dd-blocked" data-testid="finding-unverifiable">
                    {subject && <code>{subject}</code>}
                    <strong className="dd-redline">{problem}</strong>
                  </p>
                ) : (
                  <label className="dc-check">
                    <input
                      type="checkbox"
                      checked={checked.has(index)}
                      disabled={kind === 'integrity'}
                      onChange={(event) => onCheck(index, event.target.checked)}
                    />
                    <span>
                      {subject ? <code>{subject}</code> : <span>未提供路径</span>}
                      {kind === 'integrity' && <strong className="dd-redline">完整性红线 · 不可绕过</strong>}
                      {detail && detail !== subject && <span className="dd-finding-detail">{detail}</span>}
                    </span>
                  </label>
                )}
              </li>
            ))}
          </ul>
        </fieldset>
      ))}
    </>
  );
}

/** 命中规则只在放置规则类确认中必填；其余原因缺失时整行省略，不再误禁用「确认席位」。 */
function seatFacts(seat: Seat) {
  return [
    ['命中规则', seat.rule ?? (seat.ruleRequired ? null : undefined)],
    ['目标设备', seat.device],
    ['执行席位', seat.seat],
  ] as const;
}

const SEAT_WARNING: Readonly<Record<NonNullable<Seat['reason']>, string>> = {
  placement_confirm: '放置规则要求确认此席位所在的设备。',
  unverified_seat: '该席位的部分能力尚未实测，执行结果可能与预期不同。',
  unsandboxed_write: '该席位的隔离沙箱尚未验证，确认后将直接写入任务范围内的文件。',
};

/** 后端 unverified 能力代码（dag_runtime：model / sandbox）的自然中文；未知代码原样显示。 */
const SEAT_CAPABILITY: Readonly<Record<string, string>> = {
  model: '模型能力尚未实测',
  sandbox: '隔离沙箱尚未验证',
};

/** 席位挑战不携带候选席位：只说明改用后的调度行为，不罗列候选。 */
const SWITCH_SEAT_PICK = '选择「改用其他席位」后，由调度按当前路由自动挑选下一个可用席位。';

function SeatConfirm({ seat }: { seat: Seat }) {
  return (
    <>
      <Facts items={seatFacts(seat)} />
      <p className="dd-warning">{SEAT_WARNING[seat.reason ?? 'unverified_seat']}</p>
      {seat.unverified.length > 0 && (
        <ul className="dd-list" aria-label="尚未验证的能力">
          {seat.unverified.map((capability, index) => <li key={index}>{SEAT_CAPABILITY[capability] ?? capability}</li>)}
        </ul>
      )}
      <p data-testid="seat-switch-pick">{SWITCH_SEAT_PICK}</p>
      <p>{SWITCH_SEAT_NOTE}</p>
    </>
  );
}

/* ───────────────────────── 沙箱不可用 / 超出预算 / 执行额度已用尽 ───────────────────────── */

/** 解析 context JSON 的三类新卡（详情面板附「运行洞察」入口）。 */
const RUN_INSIGHT_KINDS: ReadonlySet<DecisionView['kind']> = new Set(['sandbox_unavailable', 'budget_exceeded', 'capacity_exhausted']);

function stepTitle(run: OrchestrationRunView | null, stepId: string): string | null {
  const step = run?.steps.find((item) => item.id === stepId);
  return step ? `步骤 #${step.seq} · ${STEP_KIND_LABEL[step.kind] ?? step.kind}` : null;
}

function ContextDegraded({ context }: { context: string }) {
  const names = contextFieldNames(context);
  return (
    <>
      <p className="dd-warning" data-testid="decision-context-degraded">
        {CONTEXT_DEGRADED_NOTE}
      </p>
      <details className="dd-log" data-testid="decision-context-fields">
        <summary>{CONTEXT_FIELDS_LABEL}</summary>
        {names.length > 0 ? (
          <ul className="dd-list" aria-label="原始字段名">
            {names.map((name) => (
              <li key={name}>
                <code>{name}</code>
              </li>
            ))}
          </ul>
        ) : (
          <p>上下文不是可识别的对象，没有可列出的字段名。</p>
        )}
      </details>
    </>
  );
}

function SandboxUnavailable({ request, run }: { request: SandboxRequest; run: OrchestrationRunView | null }) {
  return (
    <>
      <Facts
        items={[
          ['被挂起的步骤', stepTitle(run, request.stepId)],
          ['本次尝试', `第 ${request.attempt} 次`],
          ['所需隔离', `文件系统隔离至少 ${ISOLATION_LABEL[request.minFs]}`],
          ['网络', SANDBOX_NETWORK_LABEL[request.network]],
        ]}
      />
      <p className="dd-warning">当前没有满足所需隔离等级的执行环境，该步骤已暂停派发。</p>
      <ul className="dd-list" aria-label="选项说明" data-testid="sandbox-option-notes">
        <li>
          <strong>等待并续跑</strong>：保持停泊，不会自动重试；环境就绪后在运行页点击「等待并续跑」显式触发一次探测。
        </li>
        <li>
          <strong>本次以弱隔离运行</strong>：高风险（T3）显式确认，只授权本步骤本次尝试一次；执行标记为弱隔离并写入审计。
        </li>
        <li>
          <strong>停止编排</strong>：不再执行后续步骤。
        </li>
      </ul>
    </>
  );
}

function BudgetExceededPanel({
  budget,
  decision,
  run,
  raise,
  raiseError,
  current,
  locked,
  onRaise,
}: {
  budget: BudgetExceeded;
  decision: DecisionView;
  run: OrchestrationRunView | null;
  raise: string;
  raiseError: string | null;
  current: { maxTokens: number | null; used: number | null };
  locked: boolean;
  onRaise: (value: string) => void;
}) {
  const inputId = useId();
  const hintId = useId();
  const dims = budget.exceededDims;
  const summary = budget.snapshot ?? run?.budgetV2 ?? null;
  const offersRaise = decision.options.some((option) => option.choice === 'raise_budget');
  const offersUnlimited = decision.options.some((option) => option.choice === 'unlimited_this_run');
  const currentText = [
    current.maxTokens !== null ? `当前上限 ${formatTokens(current.maxTokens)}` : null,
    current.used !== null ? `已用 ${formatTokens(current.used)}` : null,
  ].filter(Boolean).join('，');
  return (
    <>
      <Facts
        items={[
          ['超限维度', dims === null ? null : dims.length > 0 ? dimsText(dims) : '无'],
          [
            '原因',
            budget.reason === 'cost_unknown'
              ? '成本未知：按价格表无法计算本次用量的成本，为安全起见按超限处理'
              : budget.reason === 'budget'
                ? '已达到预算上限'
                : undefined,
          ],
        ]}
      />
      {summary && <BudgetMeter summary={summary} decisions={run?.decisions ?? []} />}
      {offersUnlimited && (
        <p className="dd-warning" data-testid="budget-unlimited-scope">
          「本次不限」：{dims && dims.length > 0 ? unlimitedScopeText(dims) : '未提供超限维度，无法确认解除范围。'}
        </p>
      )}
      {offersRaise && (
        <div className="ri-raise">
          <label htmlFor={inputId}>「提高预算」的新令牌上限</label>
          <input
            id={inputId}
            className="ri-raise-input"
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={raise}
            disabled={locked}
            aria-invalid={raiseError !== null}
            aria-describedby={hintId}
            data-testid="budget-raise-input"
            onChange={(event) => onRaise(event.target.value)}
          />
          <p id={hintId} className={raiseError ? 'dd-warning' : undefined}>
            {raiseError ?? `将提交新的令牌上限${currentText ? `（${currentText}）` : ''}。`}
          </p>
        </div>
      )}
    </>
  );
}

function CapacityExhausted({ target }: { target: CapacityTarget }) {
  const nodes = useCliStatusStore((state) => state.nodes);
  const scope = `${target.tool} · ${target.alias}`;
  const recovery =
    target.untilMs !== null
      ? `预计 ${formatTurnTime(target.untilMs)} 后恢复`
      : target.unknownReset
        ? '恢复时间未知：需要显式探测确认'
        : null;
  return (
    <>
      <Facts
        items={[
          ['冷却作用域', scope],
          ['所在节点', target.execNode ? nodeSourceLabel(target.execNode, nodes) : null],
          ['预计恢复', recovery],
        ]}
      />
      <p data-testid="capacity-wait-note">
        选择「等待并续跑」后运行保持停泊，不会自动重试；额度恢复后在运行页点击「等待并续跑」显式触发一次探测，通过即续跑。
      </p>
    </>
  );
}

function readPayload(decision: DecisionView) {
  const { kind, context } = decision;
  const sandbox = kind === 'sandbox_unavailable' ? readSandboxRequest(context) : null;
  const budget = kind === 'budget_exceeded' ? readBudgetExceeded(context) : null;
  const capacity = kind === 'capacity_exhausted' ? readCapacityTarget(context) : null;
  return {
    failure: kind === 'verify_failed' ? readVerifyFailure(context) : null,
    profile: kind === 'verify_untrusted' ? readVerifyProfile(context) : null,
    harvest: kind === 'harvest_findings' ? readHarvest(context) : null,
    seat: kind === 'seat_confirm' ? readSeat(context) : null,
    sandbox,
    budget,
    capacity,
    degraded:
      (kind === 'sandbox_unavailable' && sandbox === null) ||
      (kind === 'budget_exceeded' && budget === null) ||
      (kind === 'capacity_exhausted' && capacity === null),
  };
}

export default function DecisionDetails({
  decision,
  card = null,
  run = null,
  children,
}: {
  decision: DecisionView;
  card?: TaskCardView | null;
  /** 所属运行（步骤标题、预算快照与运行洞察入口）；缺省时相应信息显示「未提供」。 */
  run?: OrchestrationRunView | null;
  children: (policy: DecisionDetailsPolicy) => ReactNode;
}) {
  const { failure, profile, harvest, seat, sandbox, budget, capacity, degraded } = useMemo(() => readPayload(decision), [decision]);
  const [checked, setChecked] = useState<ReadonlySet<number>>(() => new Set());
  const [raise, setRaise] = useState('');
  const budgetCurrent = {
    maxTokens: budget?.snapshot?.limits.maxTokens ?? run?.budgetV2?.limits.maxTokens ?? null,
    used: budget?.snapshot?.used.tokens ?? run?.budgetV2?.used.tokens ?? null,
  };
  const raiseError = budget ? raiseAmountError(raise, budgetCurrent) : null;
  const raiseValue = budget && raiseError === null ? Number(raise.trim()) : null;
  const weakTarget = sandbox ? `${stepTitle(run, sandbox.stepId) ?? '被挂起步骤'}的第 ${sandbox.attempt} 次尝试` : '被挂起步骤的本次尝试';
  return children({
    risk(choice) {
      if (choice === 'confirm_seat' && seat?.device && seat.seat) {
        return `将由「${seat.device} · ${seat.seat}」继续执行；尚未验证的能力不会因此变为已验证。`;
      }
      if (choice === 'run_weak_isolation') {
        return `进程可能访问本机文件和网络。只授权${weakTarget}一次；之后的尝试仍需重新确认，服务端会拒绝重放或跨尝试复用。`;
      }
      if (choice === 'unlimited_this_run' && budget?.exceededDims && budget.exceededDims.length > 0) {
        return `${unlimitedScopeText(budget.exceededDims)}该选择写入审计。`;
      }
      if (choice === 'raise_budget' && raiseValue !== null) {
        return `将把本次运行的令牌上限提高到 ${formatTokens(raiseValue)}；服务端会要求再次确认，该选择写入审计。`;
      }
      return CONFIRM_RISK[choice];
    },
    challengeReason: (choice) => (choice === 'confirm_seat' && seat?.reason ? seat.reason : CHALLENGE_REASON[choice]),
    forbidden: (choice) => FORBIDDEN[choice],
    badge: (choice) => (choice === 'accept_unverified' ? '未验证' : choice === 'run_weak_isolation' ? '高风险' : undefined),
    requestOptions: (choice) => (choice === 'raise_budget' && raiseValue !== null ? { newMaxTokens: raiseValue } : undefined),
    blockedReason(choice) {
      if (degraded && choice !== 'stop') return CONTEXT_DEGRADED_NOTE;
      if (budget && choice === 'unlimited_this_run' && !budget.exceededDims?.length) {
        return '未提供超限维度，无法确认「本次不限」的解除范围。';
      }
      if (budget && choice === 'raise_budget') return raiseError;
      if (profile && choice === 'trust_and_run' &&
        (!profile.sha || profile.commands.length === 0 || profile.commands.includes(null))) {
        return '验证摘要或命令清单不完整，无法确认信任。';
      }
      if (seat && choice === 'confirm_seat') {
        const missing = seatFacts(seat).filter(([, value]) => value === null).map(([label]) => label);
        if (missing.length > 0) return `无法识别${missing.join('、')}，不能确认席位；可改用其他席位或停止编排。`;
      }
      if (!harvest || choice !== 'accept_findings') return null;
      const { findings } = harvest;
      if (findings.some(({ kind }) => kind === 'integrity')) return '存在完整性红线，不能接受这些发现项。';
      if (findings.some(({ problem }) => problem === UNVERIFIABLE_RISK)) return `发现项清单不完整，${UNVERIFIABLE_RISK}。`;
      if (!harvest.listed || findings.some(({ problem }) => problem !== null)) {
        return '发现项清单不完整或缺少可核对内容，无法确认接受。';
      }
      return checked.size === findings.length ? null : '请先逐项核对全部风险。';
    },
    panel(locked) {
      return (
        <section className="dd-panel" aria-label="决策详情">
          {failure && <VerifyFailed failure={failure} rounds={card?.verifyRound ?? null} />}
          {profile && <VerifyUntrusted profile={profile} />}
          {harvest && (
            <HarvestFindings
              findings={harvest.findings}
              checked={checked}
              locked={locked}
              onCheck={(index, selected) => setChecked((previous) => {
                const next = new Set(previous);
                if (selected) next.add(index);
                else next.delete(index);
                return next;
              })}
            />
          )}
          {seat && <SeatConfirm seat={seat} />}
          {degraded && <ContextDegraded context={decision.context} />}
          {sandbox && <SandboxUnavailable request={sandbox} run={run} />}
          {budget && (
            <BudgetExceededPanel
              budget={budget}
              decision={decision}
              run={run}
              raise={raise}
              raiseError={raiseError}
              current={budgetCurrent}
              locked={locked}
              onRaise={setRaise}
            />
          )}
          {capacity && <CapacityExhausted target={capacity} />}
          {run && RUN_INSIGHT_KINDS.has(decision.kind) && (
            <div className="ri-actions">
              <RunInsightsButton runId={run.id} label="查看运行时间线" />
            </div>
          )}
        </section>
      );
    },
  });
}
