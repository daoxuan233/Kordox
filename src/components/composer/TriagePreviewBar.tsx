/**
 * 中控实时分级评估条（M2-FE-03 · m2-plan §3.3 · §1.7）。
 *
 *   [中控评估] L2 标准（6.8/10） ▕████████░░░▏ Claude (opus·high) + Gemini (carbon·high) + Codex (sol·high)
 *   ⚠ Claude 回落：opus·xhigh 未实测（MODEL_UNVERIFIED），已回落角色默认 opus·high
 *
 * - 数据来自 useTriagePreview（300 ms 防抖 + 最新请求序列保护）；这里只负责呈现。
 * - 进度条是 `role="meter"`（0–10，aria-valuetext 为「6.8/10」），色阶按 L1/L2/L3 取 token（FA-01：无颜色字面量）。
 * - `route[].adjustment` 非空即以 ⚠ 列出（§0.7：自动回落必须显示，绝不静默降级）；`issues` 同样列出。
 * - 只做预览：不调用 LLM、不建 span（orch_triage_preview 语义）；边界带提示「发送后由中控复核」。
 */

import { Gauge } from 'lucide-react';
import { Icon } from '../Icon';
import { roleLabel } from '../chat/spanMeta';
import {
  formatTriageScore,
  routeAdjustments,
  routeDetailText,
  routeTierText,
  triageHeadline,
  triageScorePercent,
} from './orchestrationModel';
import type { TriagePreviewState } from './useTriagePreview';

export interface TriagePreviewBarProps {
  state: TriagePreviewState;
}

export function TriagePreviewBar({ state }: TriagePreviewBarProps) {
  const { status, preview, error } = state;
  const triage = preview?.triage ?? null;
  const route = preview?.route ?? [];
  const adjustments = routeAdjustments(route);
  const issues = preview && Array.isArray(preview.issues) ? preview.issues : [];
  const tierText = routeTierText(route);
  const controller = route.find((entry) => entry.role === 'controller');
  const score = triage ? formatTriageScore(triage.scoreX10) : null;
  const level = triage ? triage.level.toLowerCase() : 'none';

  const hint =
    status === 'loading'
      ? '中控评估中…'
      : status === 'error'
        ? `评估暂不可用（${error?.code ?? 'CLIENT_UNKNOWN'}）：发送后由中控正式分级`
        : '输入需求后实时预估分级与档位（只跑规则评分，不调用模型）';

  return (
    <div
      className={`cmp-triage is-${status} lv-${level}`}
      role="group"
      aria-label="中控实时评估"
      aria-busy={status === 'loading'}
      data-testid="composer-triage"
      data-status={status}
      data-level={triage?.level ?? ''}
    >
      <div className="cmp-triage-main">
        <span className="cmp-triage-tag">
          <Icon icon={Gauge} size="xs" />
          中控评估
        </span>
        {triage && score !== null ? (
          <>
            <strong className="cmp-triage-level" data-testid="composer-triage-level">
              {triageHeadline(triage)}
            </strong>
            <span
              className="cmp-triage-meter"
              role="meter"
              aria-label="分级评分"
              aria-valuemin={0}
              aria-valuemax={10}
              aria-valuenow={Number(score)}
              aria-valuetext={`${score}/10`}
            >
              <span className="cmp-triage-fill" style={{ width: `${triageScorePercent(triage.scoreX10)}%` }} />
            </span>
            <span
              className="cmp-triage-route"
              data-testid="composer-triage-route"
              title={route.length > 0 ? routeDetailText(route) : undefined}
            >
              {tierText !== '' ? tierText : '档位未返回'}
            </span>
            {controller && (
              <span className="cmp-triage-ctrl">
                中控 {controller.alias}·{controller.effort}
              </span>
            )}
            {triage.band === 'boundary' && <span className="cmp-triage-band">边界带 · 发送后由中控复核</span>}
          </>
        ) : (
          <span className="cmp-triage-hint">{hint}</span>
        )}
      </div>
      {(adjustments.length > 0 || issues.length > 0) && (
        <ul className="cmp-triage-warns" data-testid="composer-triage-warns" aria-label="路由回落与评估提示">
          {adjustments.map((item) => (
            <li key={`adj-${item.role}`} className="cmp-triage-warn" data-role={item.role}>
              {`⚠ ${roleLabel(item.role)} 回落：${item.text}`}
            </li>
          ))}
          {issues.map((issue, index) => (
            <li key={`issue-${index}`} className="cmp-triage-warn is-issue">
              {`⚠ ${issue.code} · ${issue.message}`}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
