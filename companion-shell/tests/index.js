// companion-shell/tests —— 目录入口：门禁命令 `node --test companion-shell/tests/` 在 Node 24 下把目录参数当作模块入口
// 解析（目录 → index.js），不会再递归查找测试文件；本入口把目录内的全部测试文件导入同一测试进程。
// 新增测试文件时在此追加一行 import。

import './plugin-contract.test.mjs';
