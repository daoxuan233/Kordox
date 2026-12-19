/**
 * M1-F05 · 69 个后端错误码的前端友好中文文案映射（errorCatalog.describeError）全量核对（含 M2 Companion 追加的 12 个）。
 *
 * - 每个后端错误码都有专门文案：标题不落到通用兜底（「操作失败」「远端链路错误」），标题与正文均为中文；
 * - 文案不泄露错误码本身、其他原始枚举（大写蛇形）、snake_case 字段名或内部规则 / 里程碑编号；唯一例外是需要用户
 *   对照或设置的外部标识：agy 原样返回的状态码 FAILED_PRECONDITION 与代理环境变量名（HTTPS_PROXY / HTTP_PROXY）；
 * - 语气只取 error / warn / lock / info 四种（由 ErrorCard 映射为设计 token 着色）。
 */

import { describe, expect, it } from 'vitest';
import { AppError } from '../../../ipc/errors';
import { ERROR_CODES } from '../../../ipc/types';
import { describeError } from '../errorCatalog';

const GENERIC_TITLES = new Set(['操作失败', '远端链路错误']);
const CJK = /[一-鿿]/;
const ALLOWED_EXTERNAL_IDS = new Set(['FAILED_PRECONDITION', 'HTTPS_PROXY', 'HTTP_PROXY']);
const UPPER_SNAKE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g;
const LOWER_SNAKE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/;
const INTERNAL_ID = /\b(?:M\d+|D\d+|W\d+|FA-\d+|SOV-\d+|RL-\d+|C-\d+|N-\d+|V-\d+|UD-\d+|SMDP|smdp)\b/;

describe('错误码文案目录 · 69 个后端错误码', () => {
  it('错误码清单与后端枚举一致（69 个）', () => {
    expect(ERROR_CODES).toHaveLength(69);
    expect(new Set(ERROR_CODES).size).toBe(69);
  });

  it.each([...ERROR_CODES])('%s：专门的友好中文文案，不泄露原始枚举 / 字段名 / 内部编号', (code) => {
    const copy = describeError(new AppError(code, 'raw backend message'));
    expect(GENERIC_TITLES.has(copy.title)).toBe(false);
    expect(CJK.test(copy.title)).toBe(true);
    expect(CJK.test(copy.body)).toBe(true);
    const text = [copy.title, copy.body, copy.hint ?? ''].join('\n');
    expect(text).not.toContain(code);
    expect((text.match(UPPER_SNAKE) ?? []).filter((token) => !ALLOWED_EXTERNAL_IDS.has(token))).toEqual([]);
    expect(text).not.toMatch(LOWER_SNAKE);
    expect(text).not.toMatch(INTERNAL_ID);
    expect(text).not.toMatch(/\b(?:pending|verified|effort|ipcVersion)\b/);
    expect(['error', 'warn', 'lock', 'info']).toContain(copy.tone);
  });

  it('编排运行时与安全边界错误码不再落到通用「操作失败」，且语气与「不可一键重试」的处置一致', () => {
    expect(describeError(new AppError('ORCH_INVALID_TRANSITION', 'x'))).toMatchObject({ title: '运行状态已变化', tone: 'warn' });
    expect(describeError(new AppError('DECISION_STALE', 'x'))).toMatchObject({ title: '决策已被处理或已更新', tone: 'warn' });
    expect(describeError(new AppError('PLAN_OUTPUT_INVALID', 'x'))).toMatchObject({ title: '规划结果格式不符', tone: 'warn' });
    expect(describeError(new AppError('SANDBOX_VIOLATION', 'x'))).toMatchObject({ title: '越界操作已拦截', tone: 'lock' });
    expect(describeError(new AppError('EXECUTION_MODE_FORBIDDEN', 'x'))).toMatchObject({ title: '不允许该执行方式', tone: 'lock' });
  });
});
