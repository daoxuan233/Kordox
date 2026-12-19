/**
 * lazyChunk 单测（M1-F01 R1 m2）：懒加载 chunk 的幂等加载器。
 * - 成功缓存：同一 chunk 只发起一次 import，之后 load() 复用同一 Promise；
 * - 并发去重：首个 import 尚未完成时的并发 load() / preload() 共享同一次 import；
 * - 失败清缓存：import 失败后缓存被清空，下一次 load() 重新发起 import（允许重试）；失败本身照常抛给调用方；
 * - preload()：后台预取，失败静默（不产生未处理的 rejection），且失败后真正渲染时仍会重新 import。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { lazyChunk } from '../lazyChunk';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 让已排队的微任务（含 lazyChunk 内部的 catch 清缓存）全部执行完。 */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const unhandled = vi.fn();

afterEach(() => {
  process.off('unhandledRejection', unhandled);
  unhandled.mockReset();
});

describe('lazyChunk', () => {
  it('成功后缓存：只 import 一次，后续 load() 返回同一个 Promise 与同一模块', async () => {
    const mod = { default: 'Card' };
    const importer = vi.fn(() => Promise.resolve(mod));
    const chunk = lazyChunk(importer);

    expect(importer).not.toHaveBeenCalled();
    const first = chunk.load();
    await expect(first).resolves.toBe(mod);
    const second = chunk.load();
    expect(second).toBe(first);
    await expect(second).resolves.toBe(mod);
    chunk.preload();
    await flush();
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it('并发去重：import 未完成时的多次 load() / preload() 共享同一次 import', async () => {
    const gate = deferred<{ default: string }>();
    const importer = vi.fn(() => gate.promise);
    const chunk = lazyChunk(importer);

    chunk.preload();
    const a = chunk.load();
    const b = chunk.load();
    chunk.preload();
    expect(a).toBe(b);
    expect(importer).toHaveBeenCalledTimes(1);

    gate.resolve({ default: 'Panel' });
    await expect(Promise.all([a, b])).resolves.toEqual([{ default: 'Panel' }, { default: 'Panel' }]);
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it('失败清缓存：load() 照常抛出错误，下一次 load() 重新 import 并可成功', async () => {
    const boom = new Error('chunk load failed');
    const importer = vi
      .fn<() => Promise<{ default: string }>>()
      .mockRejectedValueOnce(boom)
      .mockResolvedValueOnce({ default: 'Retry' });
    const chunk = lazyChunk(importer);

    await expect(chunk.load()).rejects.toBe(boom);
    await flush();
    const retry = chunk.load();
    await expect(retry).resolves.toEqual({ default: 'Retry' });
    expect(importer).toHaveBeenCalledTimes(2);
    // 成功后再次缓存
    expect(chunk.load()).toBe(retry);
    expect(importer).toHaveBeenCalledTimes(2);
  });

  it('失败时并发等待者都收到同一错误，之后只重试一次', async () => {
    const gate = deferred<{ default: string }>();
    const importer = vi
      .fn<() => Promise<{ default: string }>>()
      .mockReturnValueOnce(gate.promise)
      .mockResolvedValueOnce({ default: 'Again' });
    const chunk = lazyChunk(importer);

    const a = chunk.load();
    const b = chunk.load();
    gate.reject(new Error('network'));
    await expect(a).rejects.toThrow('network');
    await expect(b).rejects.toThrow('network');
    await flush();

    const [c, d] = [chunk.load(), chunk.load()];
    expect(c).toBe(d);
    await expect(c).resolves.toEqual({ default: 'Again' });
    expect(importer).toHaveBeenCalledTimes(2);
  });

  it('preload() 静默吞错：不抛出、不产生未处理的 rejection；失败后真正渲染时重新 import', async () => {
    process.on('unhandledRejection', unhandled);
    const importer = vi
      .fn<() => Promise<{ default: string }>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ default: 'Lazy' });
    const chunk = lazyChunk(importer);

    expect(() => chunk.preload()).not.toThrow();
    await flush();
    await flush();
    expect(unhandled).not.toHaveBeenCalled();
    expect(importer).toHaveBeenCalledTimes(1);

    await expect(chunk.load()).resolves.toEqual({ default: 'Lazy' });
    expect(importer).toHaveBeenCalledTimes(2);
  });
});
