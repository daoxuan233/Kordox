/**
 * M0-F01 · 前端功能模块唯一装配入口
 *
 * 边界（由 eslint.config.js 强制，违者 `npm run lint` 失败）：
 * - 宿主代码中只有 src/main.tsx 可以 `import './modules'`（副作用导入即完成装配），其余 src/** 一律不得
 *   引用 src/modules/**；
 * - src/modules/<id>/** 之间不得互相引用，也不得反向引用本入口；跨模块协作只经 src/kernel/**
 *   （如 src/kernel/extensions.ts 的插槽注册表）。
 *
 * 接入新模块：
 * 1. 新建 src/modules/<id>/index.ts，导出 `register(): void`，在其中调用 registerUiExtension(...)；
 * 2. 在装配清单 ./registry.ts 引入该模块，并在 MODULE_REGISTRARS 追加 `{ id: '<id>', register }`。
 *
 * M1-F05：装配清单（./registry.ts，含 5 个第一方模块与插槽注册表）随独立 chunk 按需加载，不计入入口包
 * （M0·F07 R1 m6：入口 JS 余量）。这不改变任何可见行为：所有插槽宿主本身都是懒加载 chunk，且扩展是否出现还取决于
 * 异步读取的已启用模块；注册表的变更经 useSlot 订阅即时生效，装配完成前宿主只是暂不显示扩展。装配失败只记录错误，
 * 不阻断应用启动。
 */

let assembly: Promise<void> | null = null;

/** 执行全部模块注册（幂等：重复调用返回同一次装配）。 */
export function registerModules(): Promise<void> {
  assembly ??= import('./registry').then(
    (registry) => registry.registerFirstPartyModules(),
    (error: unknown) => {
      console.error('[modules] 功能模块装配失败，已跳过：', error);
    },
  );
  return assembly;
}

// 副作用导入即装配：src/main.tsx 只有一行 `import './modules'`，不改变既有启动时序（initTheme 仍在 createRoot 之前执行）。
void registerModules();
