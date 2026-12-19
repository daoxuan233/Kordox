/**
 * M1-F05 · 遗留项收口的反回归断言（M0·F07 R1 m3 / m5）。
 *
 * - m5：「带风险通过」徽标与风险标记规则迁入轻量独立模块（chat/RiskPassBadge、chat/riskFlags）；画布分支只经这两个
 *   模块引用，不再 import chat/TaskFlowCard 或 chat/orchMeta；TaskFlowCard / orchMeta 原样再导出，既有导入路径兼容
 *   （再导出与本体是同一引用）。
 * - m3：远端胶囊位不再以写死的默认厂商名占位（源码中不再有该常量；无上报、无配置推导时不出现远端胶囊位）。
 */

import { describe, expect, it } from 'vitest';
import * as orchMeta from '../orchMeta';
import * as riskFlags from '../riskFlags';
import { RiskPassBadge } from '../RiskPassBadge';
import { RiskPassBadge as CompatRiskPassBadge } from '../TaskFlowCard';
import { remoteAgents, summarizeCliPills } from '../../../state/cliStatus';

interface NodeFs {
  readFileSync(path: string, encoding: 'utf8'): string;
  readdirSync(path: string): string[];
}
interface NodeUrl {
  fileURLToPath(url: string): string;
}

async function nodeFs(): Promise<{ fs: NodeFs; url: NodeUrl }> {
  const fsSpec = 'node:fs';
  const urlSpec = 'node:url';
  return {
    fs: (await import(/* @vite-ignore */ fsSpec)) as NodeFs,
    url: (await import(/* @vite-ignore */ urlSpec)) as NodeUrl,
  };
}

async function readSource(rel: string): Promise<string> {
  const { fs, url } = await nodeFs();
  return fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url).href), 'utf8');
}

async function listDir(rel: string): Promise<string[]> {
  const { fs, url } = await nodeFs();
  return fs.readdirSync(url.fileURLToPath(new URL(rel, import.meta.url).href));
}

function importSources(source: string): string[] {
  return [...source.matchAll(/^(?:import|export)\s[^;]*?from\s+'([^']+)';/gm)].map((match) => match[1]);
}

describe('M0·F07 R1 m5 · 风险徽标与规则的轻量独立模块', () => {
  it('画布分支（src/components/canvas/*）不再引用 chat/TaskFlowCard 或 chat/orchMeta', async () => {
    const files = (await listDir('../../canvas/')).filter((name) => /\.(?:ts|tsx)$/.test(name));
    expect(files.length).toBeGreaterThan(5);
    for (const name of files) {
      const imports = importSources(await readSource(`../../canvas/${name}`));
      expect(imports.filter((from) => /chat\/(?:TaskFlowCard|orchMeta)$/.test(from))).toEqual([]);
    }
    expect(importSources(await readSource('../../canvas/DagBoard.tsx'))).toContain('../chat/RiskPassBadge');
    expect(importSources(await readSource('../../canvas/canvasModel.ts'))).toContain('../chat/riskFlags');
  });

  it('轻量模块只依赖类型 / 图标：riskFlags 零运行时依赖，RiskPassBadge 只引用 react、图标与 riskFlags', async () => {
    const flags = await readSource('../riskFlags.ts');
    expect([...flags.matchAll(/^import\s+(type\s+)?[^;]*from\s+'([^']+)';/gm)].every((match) => Boolean(match[1]))).toBe(true);
    expect(importSources(await readSource('../RiskPassBadge.tsx')).sort()).toEqual(['../Icon', './riskFlags', 'lucide-react', 'react']);
  });

  it('既有导入路径兼容：TaskFlowCard / orchMeta 的再导出与本体是同一引用', () => {
    expect(CompatRiskPassBadge).toBe(RiskPassBadge);
    expect(orchMeta.RISK_PASS_LABEL).toBe(riskFlags.RISK_PASS_LABEL);
    expect(orchMeta.riskFlagsOf).toBe(riskFlags.riskFlagsOf);
    expect(orchMeta.riskFlagItems).toBe(riskFlags.riskFlagItems);
    expect(orchMeta.hasRiskPass).toBe(riskFlags.hasRiskPass);
  });
});

describe('M0·F07 R1 m3 · 远端胶囊位不以写死的默认厂商名占位', () => {
  it('源码中不再有默认厂商常量；无上报、无配置推导时不出现远端胶囊位', async () => {
    const source = await readSource('../../../state/cliStatus.ts');
    expect(source).not.toMatch(/REMOTE_AGENT_DEFAULT/);
    expect(source).not.toMatch(/=\s*'(?:claude|codex|gemini|agy)';/);
    expect(remoteAgents(null)).toEqual([]);
    expect(remoteAgents([])).toEqual([]);
    expect(summarizeCliPills(null, null).map((pill) => pill.id)).toEqual(['agy', 'codex']);
    expect(remoteAgents([], ['codex'])).toEqual(['codex']);
  });
});
