// globalTeardown：回收任何仍登记在 PID 目录中的子进程（worker 异常退出时的兜底），清理一次性网关夹具目录。

import { rmSync } from 'node:fs';
import { reapLeftovers } from './global-setup';
import { RUN_DIR } from './paths';

export default async function globalTeardown(): Promise<void> {
  reapLeftovers();
  if (!process.env.KORDOX_E2E_KEEP_FIXTURES) rmSync(RUN_DIR, { recursive: true, force: true, maxRetries: 3 });
}
