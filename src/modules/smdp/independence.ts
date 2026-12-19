/**
 * smdp · 模型独立性评估 → 胶囊文案（纯函数，便于单测）。
 *
 * - 等级只用自然中文（良好 / 偏低 / 待评估），不出现内部层级编号或模块代号；原始层级只保留在 DOM 数据属性中供核验。
 * - 原因优先采用服务端给出的自然中文原因；为空时按等级给出默认说明。
 * - 已启用的补偿措施按层级换成自然中文（盲评 / 证据核对 / 复现核验），其余层级合并计数；服务端提示中的层级编号
 *   同样换成自然中文后再展示。
 */

import type { SmdpLayer, SmdpView } from '../../ipc/types';

export type IndependenceTone = 'ok' | 'warn' | 'idle';

export interface IndependenceView {
  tone: IndependenceTone;
  /** 状态点 class（layout.css `.dot`）。 */
  dot: 'ok' | 'warn' | 'idle';
  /** 等级（自然中文）。 */
  grade: string;
  /** 一句自然中文原因。 */
  reason: string;
  /** 已启用的补偿措施说明。 */
  measures: string;
  /** 服务端提示（已换成自然中文）。 */
  notes: string[];
}

export const INDEPENDENCE_GRADE: Readonly<Record<IndependenceTone, string>> = {
  ok: '良好',
  warn: '偏低',
  idle: '待评估',
};

const DEFAULT_REASON: Readonly<Record<IndependenceTone, string>> = {
  ok: '评审与执行来自不同模型族',
  warn: '评审与执行同属一个模型族',
  idle: '尚未取得模型族信息',
};

/** 已有明确语义的补偿层级的自然中文名称。 */
const LAYER_MEASURE: Readonly<Partial<Record<SmdpLayer, string>>> = {
  L0: '盲评',
  L2: '证据核对',
  L3: '复现核验',
};

const LAYER_PATTERN = /\s*\bL([0-4])\b\s*/g;

/** 把文本中的层级编号换成自然中文（未收录的层级称「加强措施」），并把验证器英文名换成中文。 */
export function naturalizeSmdpText(text: string): string {
  return text
    .replace(LAYER_PATTERN, (_match, digit: string) => LAYER_MEASURE[`L${digit}` as SmdpLayer] ?? '加强措施')
    .replace(/\s*\bVerifier\b\s*/g, '验证器')
    .trim();
}

export function independenceTone(smdp: Pick<SmdpView, 'sameFamily' | 'familyCount'>): IndependenceTone {
  if (smdp.sameFamily) return 'warn';
  if (smdp.familyCount >= 2) return 'ok';
  return smdp.familyCount === 1 ? 'warn' : 'idle';
}

export function measuresText(smdp: Pick<SmdpView, 'layers' | 'mode'>): string {
  const names: string[] = [];
  let others = 0;
  for (const layer of smdp.layers) {
    const name = LAYER_MEASURE[layer];
    if (name) {
      if (!names.includes(name)) names.push(name);
    } else {
      others += 1;
    }
  }
  if (names.length === 0 && others === 0) {
    return smdp.mode === 'off' ? '本流程关闭了评审多样性补偿措施。' : '当前未启用补偿措施。';
  }
  const parts = [...names, ...(others > 0 ? [`另含 ${others} 项加强措施`] : [])];
  return `已启用的补偿措施：${parts.join('、')}。`;
}

export function describeIndependence(smdp: SmdpView): IndependenceView {
  const tone = independenceTone(smdp);
  const reason = naturalizeSmdpText(smdp.reason ?? '') || DEFAULT_REASON[tone];
  return {
    tone,
    dot: tone,
    grade: INDEPENDENCE_GRADE[tone],
    reason,
    measures: measuresText(smdp),
    notes: (smdp.warnings ?? []).map(naturalizeSmdpText).filter((note) => note !== ''),
  };
}
