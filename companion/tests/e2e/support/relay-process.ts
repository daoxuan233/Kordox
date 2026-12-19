// kordox-relay 子进程（relay/ 独立 workspace 的真实二进制，明文 WS 只监听回环）：
// - 每次调用在新的回环随机端口拉起一个干净实例（ac1 每轮一个，避免前轮连接 / 配额污染）；
// - 就绪判据：进程在绑定监听口之后打印内存预算行（relay/src/main.rs::run）；
// - 浏览器绝不直连该明文端口：中继段 URL 一律为 test_gateway 广告的回环 WSS 终结端点。

import { createServer } from 'node:net';
import { launch, type ManagedProcess } from './processes';

export interface RelayProcess {
  readonly url: string;
  readonly port: number;
  readonly child: ManagedProcess;
  stop(): Promise<void>;
}

/** 取一个当前空闲的回环端口（随后立即交给子进程绑定；被抢占时由调用方重试）。 */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('no free loopback port'))));
    });
  });
}

// 中继日志只保留诊断所需的非敏感行；含邮箱路径或查询串的行一律不落盘。
const redact = (_stream: string, line: string): string | null => (/mailbox|proof|role=|\/v1\//i.test(line) ? null : line);

export async function startRelay(bin: string, label: string): Promise<RelayProcess> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const port = await freePort();
    const child = launch(`kordox-relay(${label})`, bin, ['--listen', `127.0.0.1:${port}`], {
      logName: `relay-${label}.log`,
      redact,
    });
    try {
      await child.waitForLine('stdout', (line) => line.trim().length > 0, 20_000, 'the relay budget line');
      return { url: `ws://127.0.0.1:${port}`, port, child, stop: () => child.stop(1_000) };
    } catch (error) {
      lastError = error;
      await child.stop(500);
    }
  }
  throw new Error(`kordox-relay failed to start: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}
