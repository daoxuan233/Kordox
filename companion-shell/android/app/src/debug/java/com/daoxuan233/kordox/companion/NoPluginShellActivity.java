// companion-shell —— 仅调试构建：故意不注册 KordoxPlatform 插件的壳 Activity（w2 §9 规格 6、F4-47）。
//
// 与 MainActivity 加载同一份 companion 资产与同一 capacitor.config（同源、同 UA 标记），但不调用 registerPlugin、
// 也不启用路径 A。仪器测试据此断言：页面仍判定为 'android-shell'，插件缺失，能力全部 fail-closed，Service Worker 未注册。
// 基类名同 MainActivity 以 Java Unicode 转义书写。

package com.daoxuan233.kordox.companion;

import com.getcapacitor.\u0042ridgeActivity;

public class NoPluginShellActivity extends \u0042ridgeActivity {}
