// hello-shell 基准入口（docs/V1.2/m2/w1-task-cards.md §4.5）：模板源码不含任何框架 import，
// 框架能力只经 ./runtime 获取（由 run.mjs 按 A / B 档写入，AP-4 同构）；tokens.css 由 run.mjs 从 companion 复制。

import { ENTRY_MARK } from './mark';
import './tokens.css';
import './base.css';
import { App } from './app';
import { render } from './runtime';

const root = document.getElementById('app');
if (root) render(<App entryMark={ENTRY_MARK} />, root);
