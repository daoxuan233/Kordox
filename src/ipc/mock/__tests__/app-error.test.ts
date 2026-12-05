/**
 * AppError 转换单测（FE-00）。
 * 注：FE-00 写入白名单只允许在 src/ipc/mock/** 下新建文件，因此单测暂放于此；FE-10 质量门可迁至 src/ipc/__tests__/。
 */

import { describe, expect, it } from 'vitest';
import {
  AppError,
  CLIENT_ERROR_CODES,
  canOfferRetry,
  hasErrorCode,
  isAppError,
  toAppError,
} from '../../errors';
import { ERROR_CODES } from '../../types';

describe('错误码契约镜像', () => {
  it('后端错误码恰为 45 个且无重复，与前端本地错误码不相交', () => {
    expect(ERROR_CODES).toHaveLength(45);
    expect(new Set(ERROR_CODES).size).toBe(45);
    for (const code of CLIENT_ERROR_CODES) {
      expect(ERROR_CODES as readonly string[]).not.toContain(code);
    }
  });
});

describe('toAppError：把 invoke 的 reject 值统一转换为 AppError', () => {
  it('还原后端序列化对象 { code, message, detail, retryable }', () => {
    const error = toAppError({
      code: 'AGY_PROXY_PRECONDITION',
      message: '缺少代理变量',
      detail: { exitCode: 1 },
      retryable: true,
    });
    expect(error).toBeInstanceOf(AppError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('AppError');
    expect(error.code).toBe('AGY_PROXY_PRECONDITION');
    expect(error.message).toBe('缺少代理变量');
    expect(error.detail).toEqual({ exitCode: 1 });
    expect(error.retryable).toBe(true);
    expect(error.origin).toBe('backend');
    expect(canOfferRetry(error)).toBe(true);
  });

  it('还原 JSON 字符串形式的负载；C-14：结果不明 / 需人工确认永不提供一键重试', () => {
    const unknown = toAppError(
      JSON.stringify({ code: 'BRIDGE_RESULT_UNKNOWN', message: '结果不明', retryable: true }),
    );
    expect(unknown.code).toBe('BRIDGE_RESULT_UNKNOWN');
    expect(unknown.retryable).toBe(true);
    expect(canOfferRetry(unknown)).toBe(false);

    const confirm = toAppError({ code: 'BRIDGE_CONFIRM_REQUIRED', message: '需要确认', retryable: true });
    expect(canOfferRetry(confirm)).toBe(false);
  });

  it('未登记的错误码归为 CLIENT_PROTOCOL，并保留原始负载', () => {
    const error = toAppError({ code: 'SOMETHING_NEW', message: '新错误', retryable: false });
    expect(error.code).toBe('CLIENT_PROTOCOL');
    expect(error.origin).toBe('client');
    expect(error.detail).toMatchObject({ code: 'SOMETHING_NEW', message: '新错误' });
  });

  it('JS 异常、普通字符串、坏 JSON 与其他值归为 CLIENT_UNKNOWN', () => {
    const cause = new TypeError('boom');
    const fromError = toAppError(cause);
    expect(fromError.code).toBe('CLIENT_UNKNOWN');
    expect(fromError.message).toBe('boom');
    expect(fromError.cause).toBe(cause);

    expect(toAppError('plain text').code).toBe('CLIENT_UNKNOWN');
    expect(toAppError('{not json').code).toBe('CLIENT_UNKNOWN');
    expect(toAppError(undefined).code).toBe('CLIENT_UNKNOWN');
    expect(toAppError(42).detail).toEqual({ raw: 42 });
  });

  it('幂等：AppError 原样返回；hasErrorCode 与 toJSON（复制诊断）可用', () => {
    const original = new AppError('NOT_FOUND', '不存在', { detail: { id: 'x' } });
    expect(toAppError(original)).toBe(original);
    expect(isAppError(original)).toBe(true);
    expect(hasErrorCode(original, 'NOT_FOUND', 'DB_ERROR')).toBe(true);
    expect(hasErrorCode({ code: 'DB_ERROR', message: 'x', retryable: false }, 'NOT_FOUND')).toBe(
      false,
    );
    expect(JSON.parse(JSON.stringify(original))).toEqual({
      code: 'NOT_FOUND',
      message: '不存在',
      detail: { id: 'x' },
      retryable: false,
    });
  });
});
