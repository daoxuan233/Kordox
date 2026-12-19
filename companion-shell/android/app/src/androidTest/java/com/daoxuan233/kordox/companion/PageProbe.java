// companion-shell —— 仪器测试辅助：在壳 WebView 内求值脚本、轮询异步结果，并在文档开始时安装只读的启动记录器。
//
// 启动记录器（BOOT_RECORDER，M4-M02·FIX-1 MAJOR-3）经 WebViewCompat.addDocumentStartJavaScript 注入：排在 Capacitor
// 自身的桥脚本之后（同为文档开始脚本、按注册顺序执行）、页面任何脚本之前。它只做旁路记录，不改变页面行为：
//   - errors：window 的 'error'（未捕获的脚本异常）与 'unhandledrejection'（未处理的 Promise 拒绝）；
//   - swRegisterCalls：ServiceWorkerContainer.prototype.register 被调用的次数（透传原实现）；
//   - nativeCalls：经 Capacitor.nativePromise 发往原生的调用（插件、方法、发出 / 落定时刻、结果与 contract 字段）。
//     不记录任何载荷，避免把推送 auth 等写进测试日志。包装返回一个全新的 Promise 转发原生结果（M4-M02·FIX-2）：记录用的
//     落定处理器只挂在原生返回值上，不把交给页面的 Promise 标记为已处理，页面漏掉拒绝处理时 'unhandledrejection' 照常触发并
//     记入 errors；原生入口同步抛错时记为 threw:<code> 后原样抛出。
// 记录器只对此后开始的文档生效，因此 restartWithBootRecorder 安装后重载页面，并等待新文档的根应用重新挂载。

package com.daoxuan233.kordox.companion;

import android.os.SystemClock;
import android.webkit.WebView;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class PageProbe {

    /**
     * 与 companion/src/platform/index.ts detectPlatformKind() 相同的冻结判定（w2 §0.3，F4-47）：isNativePlatform() === true、
     * getPlatform() === 'android'、UA 含 KordoxShell/1 任一成立，或读取 / 调用抛错，即为 'android-shell'；插件是否存在不参与。
     * 只作交叉核对；身份以 HOST_IDENTITY 读到的运行态事实与启动记录器观察到的页面行为为准。
     */
    static final String DETECT_PLATFORM_KIND =
        "(function(){try{var c=globalThis.Capacitor;" +
        "if(c&&typeof c.isNativePlatform==='function'&&c.isNativePlatform()===true)return 'android-shell';" +
        "if(c&&typeof c.getPlatform==='function'&&c.getPlatform()==='android')return 'android-shell';" +
        "var ua=String((globalThis.navigator&&globalThis.navigator.userAgent)||'');" +
        "if(ua.indexOf('KordoxShell/1')>=0)return 'android-shell';" +
        "return 'browser';}catch(e){return 'android-shell';}})()";

    /** 页面运行态中的宿主身份事实：原生注入的 Capacitor（isNativePlatform / getPlatform）与 WebView UA 标记，逐项返回。 */
    static final String HOST_IDENTITY =
        "(function(){var c=globalThis.Capacitor;" +
        "var ua=String((globalThis.navigator&&globalThis.navigator.userAgent)||'');" +
        "return JSON.stringify({capacitor:!!c," +
        "nativePlatform:!!(c&&typeof c.isNativePlatform==='function'&&c.isNativePlatform()===true)," +
        "platform:(c&&typeof c.getPlatform==='function')?String(c.getPlatform()):null," +
        "uaMarker:ua.indexOf('KordoxShell/1')>=0});})()";

    /**
     * 根应用挂载状态：https 源、文档加载完成、index.html 的入口模块在位、挂载点 #app 已有子元素（main.tsx 的
     * render(<AppShell />, root) 已执行）时为 'mounted'，否则给出卡住的那一步。
     */
    static final String APP_MOUNT_STATE =
        "(function(){if(location.protocol!=='https:')return 'not-https';" +
        "if(document.readyState!=='complete')return 'loading';" +
        "if(!document.querySelector('script[type=\"module\"][src]'))return 'no-entry-module';" +
        "var root=document.getElementById('app');if(!root)return 'no-root';" +
        "return root.childElementCount>0?'mounted':'empty-root';})()";

    /** 启动记录器（见文件头）；重复注入时只保留第一份。 */
    static final String BOOT_RECORDER =
        "(function(w){if(w.__kordoxBootProbe)return;" +
        "var probe={errors:[],swRegisterCalls:0,nativeCalls:[]};" +
        "Object.defineProperty(w,'__kordoxBootProbe',{value:probe});" +
        "var text=function(v){try{return String(v&&v.message?v.message:v);}catch(e){return 'unprintable';}};" +
        "w.addEventListener('error',function(e){probe.errors.push('error: '+text(e&&(e.error||e.message)));});" +
        "w.addEventListener('unhandledrejection',function(e){probe.errors.push('unhandledrejection: '+text(e&&e.reason));});" +
        "try{var swc=w.ServiceWorkerContainer&&w.ServiceWorkerContainer.prototype;" +
        "if(swc&&typeof swc.register==='function'){var register=swc.register;" +
        "swc.register=function(){probe.swRegisterCalls++;return register.apply(this,arguments);};}" +
        "}catch(e){probe.errors.push('recorder: '+text(e));}" +
        "var cap=w.Capacitor;" +
        "if(!cap||typeof cap.nativePromise!=='function'){" +
        "probe.errors.push('recorder: Capacitor.nativePromise is missing at document start');return;}" +
        "var nativePromise=cap.nativePromise;" +
        "cap.nativePromise=function(plugin,method){" +
        "var entry={plugin:String(plugin),method:String(method),issuedAt:performance.now(),settledAt:null," +
        "outcome:'pending',contract:null};" +
        "probe.nativeCalls.push(entry);" +
        "var result;" +
        "try{result=nativePromise.apply(this,arguments);}" +
        "catch(err){entry.settledAt=performance.now();entry.outcome='threw:'+text(err&&err.code);throw err;}" +
        "return new Promise(function(resolve,reject){" +
        "Promise.resolve(result).then(function(v){entry.settledAt=performance.now();entry.outcome='resolved';" +
        "if(v&&typeof v.contract==='number')entry.contract=v.contract;resolve(v);}," +
        "function(e){entry.settledAt=performance.now();entry.outcome='rejected:'+text(e&&e.code);reject(e);});" +
        "});};})(window);";

    /** 启动记录器快照 {installed, errors, swRegisterCalls, nativeCalls}。 */
    static final String BOOT_SNAPSHOT =
        "(function(){var p=window.__kordoxBootProbe;if(!p)return JSON.stringify({installed:false});" +
        "return JSON.stringify({installed:true,errors:p.errors,swRegisterCalls:p.swRegisterCalls,nativeCalls:p.nativeCalls});})()";

    /**
     * pushTakeEndpoint() 的落定值（w2 §0.2：Promise<{ readonly endpoint: NativePushEndpoint | null }>）：恰为 {endpoint: null}
     * 时 'endpoint-null'；endpoint 为 https 端点对象时 'endpoint-object'；其余一律 'unexpected…'（含顶层 undefined / null）。
     */
    static final String PUSH_TAKE_ENDPOINT_SHAPE =
        "Capacitor.Plugins.KordoxPlatform.pushTakeEndpoint().then(function(r){" +
        "if(r===null||typeof r!=='object'||Array.isArray(r)){done('unexpected:'+(r===null?'null':typeof r));return;}" +
        "var keys=Object.keys(r);" +
        "if(keys.length!==1||keys[0]!=='endpoint'){done('unexpected-keys:'+keys.join(','));return;}" +
        "if(r.endpoint===null){done('endpoint-null');return;}" +
        "var e=r.endpoint;" +
        "done(e!==null&&typeof e==='object'&&typeof e.endpoint==='string'&&e.endpoint.indexOf('https://')===0&&" +
        "typeof e.p256dh==='string'&&typeof e.auth==='string'?'endpoint-object':'unexpected-endpoint:'+typeof e);" +
        "},function(e){done('rejected:'+(e&&e.code));});";

    /** Service Worker 注册数（WebView 不提供 navigator.serviceWorker 时按 0 计）。 */
    static final String SERVICE_WORKER_COUNT =
        "if(!globalThis.navigator||!('serviceWorker' in globalThis.navigator)){done('0');return;}" +
        "navigator.serviceWorker.getRegistrations().then(function(r){done(String(r.length));}," +
        "function(e){done('error:'+e);});";

    private static final AtomicInteger NEXT_ID = new AtomicInteger();

    private final WebView webView;

    PageProbe(WebView webView) {
        if (webView == null) {
            throw new IllegalStateException("shell WebView is not available");
        }
        this.webView = webView;
    }

    /**
     * 页面持有的 KordoxPlatform 插件句柄（Capacitor.Plugins 与 PluginHeaders 两处）：{present, header}，在位时另给出
     * methods（expected 中实际为函数的方法）、addListener 是否为函数、以及泄漏到 JS 面的权限入口 permissions。
     */
    static String pluginSurface(List<String> expected) {
        return (
            "(function(){var c=globalThis.Capacitor;var p=c&&c.Plugins;" +
            "var headers=(c&&Array.isArray(c.PluginHeaders))?c.PluginHeaders:[];" +
            "var header=headers.some(function(h){return !!h&&h.name==='KordoxPlatform';});" +
            "if(!p||!Object.prototype.hasOwnProperty.call(p,'KordoxPlatform')||p.KordoxPlatform==null)" +
            "return JSON.stringify({present:false,header:header});" +
            "var k=p.KordoxPlatform;var expected=" +
            new JSONArray(expected) +
            ";return JSON.stringify({present:true,header:header," +
            "methods:expected.filter(function(n){return typeof k[n]==='function';})," +
            "addListener:typeof k.addListener==='function'," +
            "permissions:['checkPermissions','requestPermissions'].filter(function(n){return n in k;})});})()"
        );
    }

    /** 绕过插件句柄直接经原生桥调用每个方法（空参数），回报 {method: 'resolved' | 'rejected:<code>'}。 */
    static String nativeOutcomes(List<String> methods) {
        return (
            "var ms=" +
            new JSONArray(methods) +
            ";Promise.all(ms.map(function(m){return Capacitor.nativePromise('KordoxPlatform',m,{})" +
            ".then(function(){return [m,'resolved'];},function(e){return [m,'rejected:'+(e&&e.code)];});}))" +
            ".then(function(rs){var o={};rs.forEach(function(r){o[r[0]]=r[1];});done(JSON.stringify(o));}," +
            "function(e){done('threw:'+e);});"
        );
    }

    /** 同步求值一个表达式，返回其 JSON 解码后的字符串值（undefined / null → null）。 */
    String evaluate(String expression, long timeoutMs) throws InterruptedException {
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<String> raw = new AtomicReference<>();
        InstrumentationRegistry.getInstrumentation().runOnMainSync(() ->
            webView.evaluateJavascript(expression, value -> {
                raw.set(value);
                latch.countDown();
            })
        );
        if (!latch.await(timeoutMs, TimeUnit.MILLISECONDS)) {
            return null;
        }
        return decode(raw.get());
    }

    /**
     * 在页面内执行异步脚本体（可调用 done(value) 交回结果），在 timeoutMs 内轮询结果；超时返回 null。
     */
    String evaluateAsync(String body, long timeoutMs) throws InterruptedException {
        String slot = "__kordoxProbe" + NEXT_ID.incrementAndGet();
        evaluate(
            "(function(){window['" + slot + "']=null;var done=function(v){window['" + slot + "']=String(v);};" +
            "try{" + body + "}catch(e){done('threw:'+e);}})()",
            timeoutMs
        );
        long deadline = SystemClock.uptimeMillis() + timeoutMs;
        while (SystemClock.uptimeMillis() < deadline) {
            String value = evaluate("window['" + slot + "']", timeoutMs);
            if (value != null) {
                return value;
            }
            Thread.sleep(50);
        }
        return null;
    }

    /** 等待根应用挂载（APP_MOUNT_STATE === 'mounted'）；超时连同最后一次状态报错。 */
    void awaitAppMounted(long timeoutMs) throws InterruptedException {
        long deadline = SystemClock.uptimeMillis() + timeoutMs;
        String state = null;
        while (SystemClock.uptimeMillis() < deadline) {
            state = evaluate(APP_MOUNT_STATE, 1_000);
            if ("mounted".equals(state)) {
                return;
            }
            Thread.sleep(100);
        }
        throw new AssertionError("companion root app did not mount within " + timeoutMs + " ms (last state: " + state + ")");
    }

    /**
     * 安装启动记录器并重载页面，等待新文档运行了记录器且根应用重新挂载。WebView 不支持 DOCUMENT_START_SCRIPT 时直接判失败
     * （Capacitor 8 的桥注入同样以它为首选），不降级为“没有记录”的弱断言。
     */
    void restartWithBootRecorder(long timeoutMs) throws InterruptedException {
        String origin = evaluate("location.origin", timeoutMs);
        if (origin == null || !origin.startsWith("https://")) {
            throw new AssertionError("shell page origin is not https: " + origin);
        }
        AtomicReference<String> failure = new AtomicReference<>();
        InstrumentationRegistry.getInstrumentation().runOnMainSync(() -> {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                failure.set("WebView does not support DOCUMENT_START_SCRIPT");
                return;
            }
            try {
                WebViewCompat.addDocumentStartJavaScript(webView, BOOT_RECORDER, Collections.singleton(origin));
                webView.reload();
            } catch (RuntimeException error) {
                failure.set("cannot install the boot recorder: " + error);
            }
        });
        if (failure.get() != null) {
            throw new AssertionError(failure.get());
        }
        long deadline = SystemClock.uptimeMillis() + timeoutMs;
        while (SystemClock.uptimeMillis() < deadline) {
            if ("true".equals(evaluate("String(!!window.__kordoxBootProbe)", 1_000))) {
                awaitAppMounted(Math.max(1L, deadline - SystemClock.uptimeMillis()));
                return;
            }
            Thread.sleep(100);
        }
        throw new AssertionError("the reloaded shell page did not run the boot recorder within " + timeoutMs + " ms");
    }

    /** 当前文档的启动记录器快照；记录器不在当前文档上即判失败。 */
    JSONObject bootSnapshot(long timeoutMs) throws InterruptedException, JSONException {
        String json = evaluate(BOOT_SNAPSHOT, timeoutMs);
        if (json == null) {
            throw new AssertionError("boot recorder snapshot is unavailable");
        }
        JSONObject snapshot = new JSONObject(json);
        if (!snapshot.getBoolean("installed")) {
            throw new AssertionError("the boot recorder is not installed on the current document");
        }
        return snapshot;
    }

    /** 快照中由页面发往 KordoxPlatform.<method> 的原生调用。 */
    static JSONArray kordoxCalls(JSONObject snapshot, String method) throws JSONException {
        JSONArray all = snapshot.getJSONArray("nativeCalls");
        JSONArray matched = new JSONArray();
        for (int i = 0; i < all.length(); i++) {
            JSONObject call = all.getJSONObject(i);
            if (KordoxPlatformPlugin.PLUGIN_ID.equals(call.getString("plugin")) && (method == null || method.equals(call.getString("method")))) {
                matched.put(call);
            }
        }
        return matched;
    }

    private static String decode(String json) {
        if (json == null || "null".equals(json)) {
            return null;
        }
        try {
            JSONArray array = new JSONArray("[" + json + "]");
            return array.isNull(0) ? null : String.valueOf(array.get(0));
        } catch (JSONException error) {
            return json;
        }
    }
}
