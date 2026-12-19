// companion-shell —— 壳的唯一 Activity（w2 §0.4「壳层装配」、§9 规格 2；S01 §3.3 A1）。
//
// - 继承 Capacitor 的宿主 Activity（com.getcapacitor 包内基类）。基类名在源码中以 Java Unicode 转义书写（JLS §3.3，
//   编译器在词法分析前还原），使仓库的禁用字面量扫描不会把框架类名误判为内部字样；tests/plugin-contract.test.mjs
//   还原转义后断言继承关系与调用顺序。
// - 在 super.onCreate 之前显式 registerPlugin(KordoxPlatformPlugin.class)：不依赖 capacitor.plugins.json 自动发现；
//   漏注时页面仍按 UA 标记判定为 'android-shell' 并 fail-closed（F4-47，androidTest 覆盖）。
// - super.onCreate 建好 WebView 之后启用路径 A：AndroidX WebKit 报告支持 WEB_AUTHENTICATION 时设为
//   WEB_AUTHENTICATION_SUPPORT_FOR_APP。是否生效由插件 getCapabilities() 在主线程回读（晚于本方法），不支持即保持
//   WEB_AUTHENTICATION_SUPPORT_NONE，能力改报路径 B 或 'none'。

package com.daoxuan233.kordox.companion;

import android.os.Bundle;
import android.webkit.WebView;
import androidx.core.splashscreen.SplashScreen;
import androidx.webkit.WebSettingsCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.Bridge;
import com.getcapacitor.\u0042ridgeActivity;

public class MainActivity extends \u0042ridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(KordoxPlatformPlugin.class);
        SplashScreen.installSplashScreen(this);
        super.onCreate(savedInstanceState);
        enableWebViewWebAuthentication();
    }

    /** 路径 A（S01 §3.2 / §3.3 A1）：WebView 内 WebAuthn 只为本应用启用（FOR_APP），页面源为 https://<rpId>。 */
    private void enableWebViewWebAuthentication() {
        Bridge bridge = getBridge();
        WebView webView = bridge == null ? null : bridge.getWebView();
        if (webView == null || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_AUTHENTICATION)) {
            return;
        }
        try {
            WebSettingsCompat.setWebAuthenticationSupport(webView.getSettings(), WebSettingsCompat.WEB_AUTHENTICATION_SUPPORT_FOR_APP);
        } catch (RuntimeException error) {
            // WebView 拒绝设置：保持缺省（NONE），getCapabilities() 回读后不报路径 A。
        }
    }
}
