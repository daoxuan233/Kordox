/**
 * 事件字段列表（悬停详卡与事件检查抽屉共用 · M2-FE-04）。
 *
 * 「未记录」铁律（C-04 / C-18）：target / node / durationMs / tokensIn / tokensOut 为 null 时一律经 `<Unrecorded>`
 * 显示「未记录」；真实 0 照常显示（耗时 `0 ms`、token `0`），绝不把缺失写成 0。
 */

import type { ReactNode } from 'react';
import { Unrecorded } from '../common/Unrecorded';
import type { BoardEventContext } from './boardEvents';
import { SHAPE_META, formatClock, formatCount, formatDuration } from './timelineModel';

function Row({ k, field, children }: { k: string; field: string; children: ReactNode }) {
  return (
    <div className="hc-row" data-field={field}>
      <dt className="hc-k">{k}</dt>
      <dd className="hc-v">{children}</dd>
    </div>
  );
}

function TokenValue({ value }: { value: number | null }) {
  return <Unrecorded value={value}>{value === null ? null : formatCount(value)}</Unrecorded>;
}

/** 消耗：输入 / 输出 token 都缺失 →「未记录」；否则逐项三态（0 照常显示 0）。 */
export function TokenUsage({ tokensIn, tokensOut }: { tokensIn: number | null; tokensOut: number | null }) {
  if (tokensIn === null && tokensOut === null) {
    return <Unrecorded value={null} reason="解析器未上报 token 用量" />;
  }
  return (
    <>
      <span className="hc-tok" data-token="in">
        输入 <TokenValue value={tokensIn} />
      </span>
      <span className="hc-tok-sep" aria-hidden="true">
        {' · '}
      </span>
      <span className="hc-tok" data-token="out">
        输出 <TokenValue value={tokensOut} />
      </span>
    </>
  );
}

export function EventFacts({ ctx, full = false }: { ctx: BoardEventContext; full?: boolean }) {
  const ev = ctx.event;
  return (
    <dl className={full ? 'hc-grid is-full' : 'hc-grid'}>
      {full && (
        <Row k="类型" field="shape">
          {SHAPE_META[ev.shape]?.label ?? ev.shape}
          {ev.origin === 'orchestrator' ? ' · 编排器合成' : ' · 解析器'}
        </Row>
      )}
      <Row k="角色" field="role">
        {ctx.laneLabel}
        {full && <span className="hc-sub"> · {ctx.laneSub}</span>}
      </Row>
      <Row k="目标" field="target">
        <Unrecorded value={ev.target} />
      </Row>
      <Row k="节点" field="node">
        <Unrecorded value={ev.node} />
      </Row>
      <Row k="耗时" field="duration">
        <Unrecorded value={ev.durationMs} reason="解析器未上报耗时">
          {ev.durationMs === null ? null : formatDuration(ev.durationMs)}
        </Unrecorded>
      </Row>
      <Row k="消耗" field="tokens">
        <TokenUsage tokensIn={ev.tokensIn} tokensOut={ev.tokensOut} />
      </Row>
      {full && (
        <>
          <Row k="时刻" field="occurredAt">
            {formatClock(ev.occurredAt)}
          </Row>
          <Row k="span" field="spanId">
            <Unrecorded value={ev.spanId} />
          </Row>
          <Row k="序号" field="sourceSeq">
            <Unrecorded value={ev.sourceSeq} />
          </Row>
          {ev.shape === 'approval' && (
            <Row k="决策" field="decisionId">
              <Unrecorded value={ev.decisionId} />
            </Row>
          )}
        </>
      )}
    </dl>
  );
}
