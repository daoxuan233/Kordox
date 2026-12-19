// 子进程管理：kordox-relay 与 test_gateway 均为真实二进制子进程。
// - 每个子进程登记 PID 文件（target/companion-e2e/pids/），globalTeardown 回收任何残留；
// - stdout / stderr 按行分发给监听者，并经脱敏回调写入 target/companion-e2e/logs/（返回 null 的行不落盘：
//   配对码、核对码等一次性秘密绝不写日志）；
// - stop()：先关闭 stdin（test_gateway 以 EOF 为优雅停机信号），宽限期后仍未退出再强制结束。

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createWriteStream, mkdirSync, rmSync, writeFileSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { LOG_DIR, PID_DIR } from './paths';

export type StreamName = 'stdout' | 'stderr';
type LineListener = (line: string) => void;

export interface LaunchOptions {
  readonly cwd?: string;
  /** 日志文件名（相对 LOG_DIR）；缺省不落盘。 */
  readonly logName?: string;
  /** 日志脱敏：返回 null 即整行不落盘。 */
  readonly redact?: (stream: StreamName, line: string) => string | null;
}

export class ManagedProcess {
  readonly exited: Promise<number | null>;
  private readonly listeners: Record<StreamName, Set<LineListener>> = { stdout: new Set(), stderr: new Set() };
  private readonly tail: string[] = [];
  private log: WriteStream | null = null;
  private exitCode: number | null | undefined = undefined;
  private readonly pidFile: string | null;

  constructor(
    readonly name: string,
    readonly child: ChildProcessWithoutNullStreams,
    options: LaunchOptions,
  ) {
    if (options.logName) {
      mkdirSync(LOG_DIR, { recursive: true });
      this.log = createWriteStream(join(LOG_DIR, options.logName), { flags: 'a' });
    }
    mkdirSync(PID_DIR, { recursive: true });
    this.pidFile = child.pid ? join(PID_DIR, `${child.pid}.pid`) : null;
    if (this.pidFile) writeFileSync(this.pidFile, name);
    for (const stream of ['stdout', 'stderr'] as const) {
      const lines = createInterface({ input: child[stream], crlfDelay: Infinity });
      lines.on('line', (line) => {
        const shown = options.redact ? options.redact(stream, line) : line;
        if (shown !== null) {
          this.tail.push(`[${stream}] ${shown}`);
          if (this.tail.length > 40) this.tail.shift();
          this.log?.write(`[${stream}] ${shown}\n`);
        }
        for (const listener of [...this.listeners[stream]]) listener(line);
      });
    }
    this.exited = new Promise((resolve) => {
      child.once('exit', (code) => {
        this.exitCode = code;
        if (this.pidFile) rmSync(this.pidFile, { force: true });
        this.log?.end();
        this.log = null;
        resolve(code);
      });
      child.once('error', () => {
        this.exitCode = null;
        if (this.pidFile) rmSync(this.pidFile, { force: true });
        resolve(null);
      });
    });
  }

  get running(): boolean {
    return this.exitCode === undefined;
  }

  /** 最近 40 行（已脱敏）——只用于失败诊断。 */
  get recent(): string {
    return this.tail.join('\n');
  }

  onLine(stream: StreamName, listener: LineListener): () => void {
    this.listeners[stream].add(listener);
    return () => this.listeners[stream].delete(listener);
  }

  /** 等待首个满足条件的输出行；进程先退出或超时即拒绝（附脱敏后的最近输出）。 */
  waitForLine(stream: StreamName, match: (line: string) => boolean, timeoutMs: number, what: string): Promise<string> {
    return new Promise((resolve, reject) => {
      let detach: () => void = () => undefined;
      const timer = setTimeout(() => {
        detach();
        reject(new Error(`${this.name}: timed out after ${timeoutMs} ms waiting for ${what}\n${this.recent}`));
      }, timeoutMs);
      detach = this.onLine(stream, (line) => {
        if (!match(line)) return;
        clearTimeout(timer);
        detach();
        resolve(line);
      });
      void this.exited.then((code) => {
        clearTimeout(timer);
        detach();
        reject(new Error(`${this.name}: exited (code ${String(code)}) before ${what}\n${this.recent}`));
      });
    });
  }

  writeLine(text: string): void {
    if (!this.running || this.child.stdin.destroyed) throw new Error(`${this.name}: stdin is closed`);
    this.child.stdin.write(`${text}\n`);
  }

  async stop(graceMs = 8_000): Promise<void> {
    if (!this.running) return;
    try {
      this.child.stdin.end();
    } catch {
      // stdin 已关闭：直接进入强制结束分支。
    }
    const graceful = await Promise.race([this.exited.then(() => true), delay(graceMs).then(() => false)]);
    if (graceful) return;
    this.child.kill();
    await Promise.race([this.exited, delay(5_000)]);
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function launch(name: string, file: string, args: readonly string[], options: LaunchOptions = {}): ManagedProcess {
  const child = spawn(file, [...args], {
    cwd: options.cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, RUST_BACKTRACE: '0' },
  });
  return new ManagedProcess(name, child, options);
}
