/**
 * M1-F05 · 第一方模块装配清单（src/modules 根下的装配文件，由 ./index.ts 按需加载后执行）。
 *
 * 接入第一方模块：gates / drivers / smdp / isolation / context、手机远程模块，以及合入队列（merge-queue）、证据报告
 * （evidence）、竞速与路由学习（race）、记忆（memory）。各模块只注册 UI 扩展（面板组件一律 React.lazy 按需加载），
 * 且只使用 6 个标准插槽；扩展是否出现由宿主 ctx 中的已启用模块（exe_caps_list.enabledModules）决定，后端未编译
 * 某模块时对应界面自然缺席（记忆模块缺席时设置区只给出「记忆模块未装配」的降级提示）。本清单不提供安装、启用
 * 第三方模块或从网络 / 用户目录加载模块的能力。
 */

import { register as registerCompanion } from './companion';
import { register as registerContext } from './context';
import { register as registerDrivers } from './drivers';
import { register as registerEvidence } from './evidence';
import { register as registerGates } from './gates';
import { register as registerIsolation } from './isolation';
import { register as registerMemory } from './memory';
import { register as registerMergeQueue } from './merge-queue';
import { register as registerRace } from './race';
import { register as registerSmdp } from './smdp';

/** 单个模块的装配描述：id 与 src/modules/<id> 目录名一致。 */
export interface ModuleRegistrar {
  readonly id: string;
  readonly register: () => void;
}

/** 装配清单：按数组顺序注册；插槽内的展示顺序只由各扩展的 order 决定，与此处顺序无关。 */
export const MODULE_REGISTRARS: readonly ModuleRegistrar[] = [
  { id: 'gates', register: registerGates },
  { id: 'drivers', register: registerDrivers },
  { id: 'smdp', register: registerSmdp },
  { id: 'isolation', register: registerIsolation },
  { id: 'context', register: registerContext },
  { id: 'companion', register: registerCompanion },
  { id: 'merge-queue', register: registerMergeQueue },
  { id: 'evidence', register: registerEvidence },
  { id: 'race', register: registerRace },
  { id: 'memory', register: registerMemory },
];

let registered = false;

/**
 * 执行全部模块注册。幂等：重复调用只生效一次。
 * 单个模块注册抛错时记录错误并继续装配其余模块，不阻断应用启动。
 */
export function registerFirstPartyModules(): void {
  if (registered) return;
  registered = true;
  for (const { id, register } of MODULE_REGISTRARS) {
    try {
      register();
    } catch (error) {
      console.error(`[modules] 模块 "${id}" 注册失败，已跳过：`, error);
    }
  }
}
