// 冷启动标记 ①：main.tsx 的第一条 import，打包后排在全部框架代码之前求值（入口模块首行）。
// 标记只显示在屏上，不外发任何数据。

export const ENTRY_MARK = performance.now();
performance.mark('hello-shell:entry');
