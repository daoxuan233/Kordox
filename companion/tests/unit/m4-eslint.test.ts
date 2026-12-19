// @vitest-environment node
// M4-M01 ⑧：ESLint 边界负例——以 ESLint#lintText 对源文本直接断言（不新增任何违规夹具源文件进入构建）：
// companion/eslint.config.js 的 BOUNDARY_PATTERNS 拦截 @capacitor/* 与 **/companion-shell/**（INV-M4-10）；
// 同一位置的普通相对导入照常放行（对照）。

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const COMPANION = fileURLToPath(new URL('../..', import.meta.url));
/** 只作为 lintText 的虚拟路径（决定套用哪组规则），文件本身不存在、也不会被写出。 */
const PROBE = join(COMPANION, 'src', 'platform', 'lint-probe.ts');
const LINT_TIMEOUT = 60_000;

async function restrictedImports(source: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: COMPANION });
  const [result] = await eslint.lintText(source, { filePath: PROBE });
  return result.messages.filter((message) => message.ruleId === 'no-restricted-imports').map((message) => message.message);
}

describe('⑧ ESLint boundary: @capacitor/* and companion-shell/** are banned in companion/src', () => {
  it.each([
    ["import '@capacitor/core';\n"],
    ["import { Capacitor } from '@capacitor/core';\nexport const probe = Capacitor;\n"],
    ["import '../../companion-shell/x';\n"],
    ["export { probe } from '../../companion-shell/src/definitions';\n"],
  ])(
    'rejects %j',
    async (source) => {
      const hits = await restrictedImports(source);
      expect(hits).toHaveLength(1);
      expect(hits[0]).toContain('INV-M4-10');
    },
    LINT_TIMEOUT,
  );

  it(
    'still accepts an ordinary relative import from the same location',
    async () => {
      expect(await restrictedImports("export { getPlatform } from './index';\n")).toEqual([]);
    },
    LINT_TIMEOUT,
  );
});
