/**
 * 双提案对比卡的展示规则（M2-FE-02 · m2-plan §1.9），纯函数，便于单测。
 *
 * M1-F01（入口 JS 预算）：以下规则自 orchMeta.ts 原样迁出——它们只被懒加载的 ProposalCompareCard 使用；留在入口侧的
 * orchMeta.ts 会把它们静态打进入口包。挂载判定 hasProposalData 仍在 orchMeta.ts（OrchestrationTurn 据此决定是否挂载）。
 *
 * - 提案结构：从 span 原话中取**最后一个**信息串为 `json arrangement-plan/v1` 的围栏块（§1.9）；解析失败返回 null，
 *   调用方回落到 `StepView.outputSummary`，不猜测、不改写。
 */

import type { ReviewRoundView, ReviewSeverity } from '../../ipc/types';

/* ───────────────────────── 审阅轮次 ───────────────────────── */

export function severityCounts(reviews: readonly ReviewRoundView[]): Record<ReviewSeverity, number> {
  const counts: Record<ReviewSeverity, number> = { blocking: 0, major: 0, minor: 0 };
  for (const review of reviews) for (const point of review.points) counts[point.severity] += 1;
  return counts;
}

/* ───────────────────────── 提案结构（arrangement-plan/v1，§1.9） ───────────────────────── */

export interface PlanDraftCard {
  key: string;
  title: string;
  goal: string | null;
}

export interface PlanDoc {
  summary: string | null;
  approach: string[];
  risks: string[];
  openQuestions: string[];
  taskCards: PlanDraftCard[];
}

/** 围栏块大小上限（与后端 schema.rs 一致：≤ 64 KiB）。 */
export const PLAN_BLOCK_MAX_CHARS = 64 * 1024;
const PLAN_OPEN_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*json[ \t]+arrangement-plan\/v1[ \t]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textField(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function textList(value: unknown, max = 40): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim())
    .slice(0, max);
}

function isClosingFence(line: string, fence: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fence.length) return false;
  const mark = fence[0];
  for (const ch of trimmed) if (ch !== mark) return false;
  return true;
}

/** 取最后一个完整的 `json arrangement-plan/v1` 围栏块并宽容解析；任何异常返回 null（不猜测）。 */
export function parsePlanBlock(text: string | null | undefined): PlanDoc | null {
  if (typeof text !== 'string' || text === '') return null;
  const lines = text.split(/\r?\n/);
  let last: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const open = PLAN_OPEN_RE.exec(lines[i]);
    if (!open) continue;
    const fence = open[1];
    const body: string[] = [];
    let j = i + 1;
    let closed = false;
    for (; j < lines.length; j += 1) {
      if (isClosingFence(lines[j], fence)) {
        closed = true;
        break;
      }
      body.push(lines[j]);
    }
    if (!closed) break;
    last = body.join('\n');
    i = j;
  }
  if (last === null || last.length > PLAN_BLOCK_MAX_CHARS) return null;
  let data: unknown;
  try {
    data = JSON.parse(last);
  } catch {
    return null;
  }
  if (!isRecord(data)) return null;
  const cards = Array.isArray(data.taskCards)
    ? data.taskCards
        .filter(isRecord)
        .slice(0, 12)
        .map((card) => ({ key: textField(card.key) ?? '', title: textField(card.title) ?? '', goal: textField(card.goal) }))
        .filter((card) => card.key !== '' || card.title !== '')
    : [];
  return {
    summary: textField(data.summary),
    approach: textList(data.approach),
    risks: textList(data.risks),
    openQuestions: textList(data.openQuestions),
    taskCards: cards,
  };
}

export type ApproachSource = 'claude' | 'gemini' | 'both' | 'fused';

function normalizePoint(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** 综合要点的来源标注：与规划 / 审查席位（claude / gemini）提案要点逐字一致 → 采纳；两者都有 → 共识；都没有 → 融合新增。 */
export function tagApproach(
  items: readonly string[],
  claude: readonly string[],
  gemini: readonly string[],
): { text: string; source: ApproachSource }[] {
  const fromClaude = new Set(claude.map(normalizePoint));
  const fromGemini = new Set(gemini.map(normalizePoint));
  return items.map((text) => {
    const key = normalizePoint(text);
    const c = fromClaude.has(key);
    const g = fromGemini.has(key);
    return { text, source: c && g ? 'both' : c ? 'claude' : g ? 'gemini' : 'fused' };
  });
}

export const APPROACH_SOURCE_LABEL: Readonly<Record<ApproachSource, string>> = {
  claude: '采纳规划席位',
  gemini: '采纳审查席位',
  both: '双方共识',
  fused: '融合新增',
};
