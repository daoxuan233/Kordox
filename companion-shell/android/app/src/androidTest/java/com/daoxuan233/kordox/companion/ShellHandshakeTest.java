// companion-shell —— 模拟器冒烟与首屏握手（w2 §9 规格 6；由 M4-M03 companion-android.yml 的手动 / 夜间作业执行，
// 本机无 Android SDK 不运行，结果登记“待远端 CI”）。前提：已 cap sync 出 companion 构建产物（assets/public）。
//
// 两个用例共用的启动链路核验（M4-M02·FIX-1 MAJOR-3）：冷启动首屏根应用 #app 挂载 → 在文档开始时装好只读启动记录器
// （PageProbe.BOOT_RECORDER）后重载 → 新文档再次挂载；观察窗口结束时记录器中无任何未捕获异常 / 未处理拒绝、
// ServiceWorkerContainer.register 调用 0 次且 getRegistrations() 为空。身份取自页面运行态（原生注入的 Capacitor 与 UA
// 逐项事实），并以 PageProbe.DETECT_PLATFORM_KIND（w2 §0.3 判定表）交叉核对。
//
// 用例 1（MainActivity，插件已在 super.onCreate 之前显式注册）：Capacitor.Plugins.KordoxPlatform 与 PluginHeaders 在位，
//   8 个方法均已导出、权限入口未导出；页面自己的启动链路恰发出一次 KordoxPlatform.getCapabilities 并以 contract === 1
//   落定（w2 §0.4 首屏握手）；测试侧再经原生桥精确探测一次，5 s 内 contract === 1；pushTakeEndpoint() 在无端点时严格落定
//   为 {endpoint: null}（MAJOR-2）；无待决调用时 credentialsCancel() 为空操作。
// 用例 2（NoPluginShellActivity，仅调试构建，故意不注册插件）：身份事实不变（未回退 'browser'）；页面能读到的插件句柄与
//   PluginHeaders 中均无 KordoxPlatform，页面没有任何成功的 KordoxPlatform 原生调用，8 个方法经原生桥逐一调用全部被拒绝
//   ——能力探测只能走 w2 §0.3 的 fail-closed（webauthn / push / share 全不可用）；fail-closed 路径同样不抛未捕获异常、不注册 SW。

package com.daoxuan233.kordox.companion;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.os.Build;
import android.webkit.WebView;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import com.daoxuan233.kordox.companion.push.PushRegistration;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class ShellHandshakeTest {

    /** 页面与 companion 启动的等待上限。 */
    private static final long PAGE_TIMEOUT_MS = 30_000L;

    /** w2 §0.4 / §9 规格 6：5 s 内握手完成。 */
    private static final long HANDSHAKE_TIMEOUT_MS = 5_000L;

    /** companion 启动后给 main.tsx 的 SW 注册路径与平台探测留出的观察窗口（壳内应永不注册、且不报错）。 */
    private static final long SERVICE_WORKER_GRACE_MS = 3_000L;

    /** w2 §0.2 KordoxPlatformPlugin 的 8 个方法。 */
    private static final List<String> PLUGIN_METHODS = Arrays.asList(
        "getCapabilities",
        "credentialsCreate",
        "credentialsGet",
        "credentialsCancel",
        "pushEnable",
        "pushTakeEndpoint",
        "pushDisable",
        "share"
    );

    private static final Set<String> WEBAUTHN_PATHS = new HashSet<>(Arrays.asList("webview", "credential-manager", "none"));
    private static final Set<String> PUSH_MODES = new HashSet<>(Arrays.asList("unifiedpush", "none"));

    /** 无端点是 pushTakeEndpoint 契约断言的前提：清掉以往运行可能留下的待上报端点。 */
    @Before
    public void clearStoredPushEndpoint() {
        PushRegistration.clear(InstrumentationRegistry.getInstrumentation().getTargetContext());
    }

    @Test
    public void firstScreenHandshakeReportsContractOne() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            AtomicReference<WebView> webView = new AtomicReference<>();
            scenario.onActivity(activity -> webView.set(activity.getBridge().getWebView()));
            PageProbe page = new PageProbe(webView.get());
            page.awaitAppMounted(PAGE_TIMEOUT_MS);
            page.restartWithBootRecorder(PAGE_TIMEOUT_MS);

            assertAndroidShellIdentity(page);
            JSONObject surface = new JSONObject(page.evaluate(PageProbe.pluginSurface(PLUGIN_METHODS), PAGE_TIMEOUT_MS));
            assertTrue("Capacitor.Plugins.KordoxPlatform must be present: " + surface, surface.getBoolean("present"));
            assertTrue("PluginHeaders must list KordoxPlatform: " + surface, surface.getBoolean("header"));
            assertEquals(new JSONArray(PLUGIN_METHODS).toString(), surface.getJSONArray("methods").toString());
            assertTrue(surface.getBoolean("addListener"));
            assertEquals("permission entry points stay hidden", 0, surface.getJSONArray("permissions").length());

            // 页面自己的首屏握手（w2 §0.4：companion 启动即经 getPlatform() 调用一次 getCapabilities()）。
            JSONObject pageHandshake = awaitPageHandshake(page);
            assertEquals("resolved", pageHandshake.getString("outcome"));
            assertEquals(KordoxPlatformPlugin.CONTRACT, pageHandshake.getInt("contract"));
            double pageHandshakeMs = pageHandshake.getDouble("settledAt") - pageHandshake.getDouble("issuedAt");
            assertTrue("page handshake took " + pageHandshakeMs + " ms", pageHandshakeMs <= HANDSHAKE_TIMEOUT_MS);

            // 测试侧经原生桥的精确探测与 5 s 计时。
            long started = System.nanoTime();
            String handshake = page.evaluateAsync(
                "Capacitor.Plugins.KordoxPlatform.getCapabilities().then(function(c){done(JSON.stringify(c));}," +
                "function(e){done('rejected:'+(e&&e.code));});",
                HANDSHAKE_TIMEOUT_MS
            );
            long elapsedMs = (System.nanoTime() - started) / 1_000_000L;
            assertNotNull("getCapabilities() did not settle within " + HANDSHAKE_TIMEOUT_MS + " ms", handshake);
            assertTrue("handshake took " + elapsedMs + " ms", elapsedMs <= HANDSHAKE_TIMEOUT_MS);

            JSONObject capabilities = new JSONObject(handshake);
            assertEquals(KordoxPlatformPlugin.CONTRACT, capabilities.getInt("contract"));
            assertEquals(1, capabilities.getInt("contract"));
            assertEquals(Build.VERSION.SDK_INT, capabilities.getInt("sdkInt"));
            assertTrue(capabilities.getBoolean("share"));
            assertTrue(WEBAUTHN_PATHS.contains(capabilities.getJSONObject("webauthn").getString("path")));
            assertTrue(PUSH_MODES.contains(capabilities.getJSONObject("push").getString("mode")));

            // MAJOR-2：无端点时严格为 {endpoint: null}（不是顶层 undefined / null）。
            assertEquals("endpoint-null", page.evaluateAsync(PageProbe.PUSH_TAKE_ENDPOINT_SHAPE, HANDSHAKE_TIMEOUT_MS));
            assertEquals(
                "resolved",
                page.evaluateAsync(
                    "Capacitor.Plugins.KordoxPlatform.credentialsCancel().then(function(){done('resolved');}," +
                    "function(e){done('rejected:'+(e&&e.code));});",
                    HANDSHAKE_TIMEOUT_MS
                )
            );

            Thread.sleep(SERVICE_WORKER_GRACE_MS);
            assertCleanBootWithoutServiceWorker(page);
        }
    }

    @Test
    public void unregisteredPluginStaysAndroidShellAndFailsClosed() throws Exception {
        try (ActivityScenario<NoPluginShellActivity> scenario = ActivityScenario.launch(NoPluginShellActivity.class)) {
            AtomicReference<WebView> webView = new AtomicReference<>();
            scenario.onActivity(activity -> webView.set(activity.getBridge().getWebView()));
            PageProbe page = new PageProbe(webView.get());
            page.awaitAppMounted(PAGE_TIMEOUT_MS);
            page.restartWithBootRecorder(PAGE_TIMEOUT_MS);

            assertEquals("android-shell", page.evaluate(PageProbe.DETECT_PLATFORM_KIND, PAGE_TIMEOUT_MS));
            assertAndroidShellIdentity(page);
            JSONObject surface = new JSONObject(page.evaluate(PageProbe.pluginSurface(PLUGIN_METHODS), PAGE_TIMEOUT_MS));
            assertFalse("Capacitor.Plugins.KordoxPlatform must be absent: " + surface, surface.getBoolean("present"));
            assertFalse("PluginHeaders must not list KordoxPlatform: " + surface, surface.getBoolean("header"));

            // 页面的能力探测拿不到插件：启动链路中不存在任何成功的 KordoxPlatform 原生调用。
            Thread.sleep(SERVICE_WORKER_GRACE_MS);
            JSONArray pageCalls = PageProbe.kordoxCalls(page.bootSnapshot(PAGE_TIMEOUT_MS), null);
            for (int i = 0; i < pageCalls.length(); i++) {
                assertFalse(
                    "no native capability may reach the page: " + pageCalls,
                    "resolved".equals(pageCalls.getJSONObject(i).getString("outcome"))
                );
            }

            // 完整 fail-closed：原生侧没有该插件，8 个方法经原生桥逐一调用全部被拒绝。
            String outcomes = page.evaluateAsync(PageProbe.nativeOutcomes(PLUGIN_METHODS), HANDSHAKE_TIMEOUT_MS);
            assertNotNull("native calls did not settle within " + HANDSHAKE_TIMEOUT_MS + " ms", outcomes);
            JSONObject byMethod = new JSONObject(outcomes);
            for (String method : PLUGIN_METHODS) {
                assertTrue(method + " must be rejected: " + outcomes, byMethod.getString(method).startsWith("rejected"));
            }

            assertCleanBootWithoutServiceWorker(page);
        }
    }

    /** 页面运行态中的身份事实全部成立（原生宿主、Android、UA 标记），并与 w2 §0.3 判定表的结论一致。 */
    private static void assertAndroidShellIdentity(PageProbe page) throws InterruptedException, JSONException {
        String raw = page.evaluate(PageProbe.HOST_IDENTITY, PAGE_TIMEOUT_MS);
        assertNotNull("host identity probe failed", raw);
        JSONObject identity = new JSONObject(raw);
        assertTrue("window.Capacitor must be injected: " + identity, identity.getBoolean("capacitor"));
        assertTrue("Capacitor.isNativePlatform() must be true: " + identity, identity.getBoolean("nativePlatform"));
        assertEquals("Capacitor.getPlatform(): " + identity, "android", identity.getString("platform"));
        assertTrue("User-Agent must carry KordoxShell/1: " + identity, identity.getBoolean("uaMarker"));
        assertEquals("android-shell", page.evaluate(PageProbe.DETECT_PLATFORM_KIND, PAGE_TIMEOUT_MS));
    }

    /** 等待页面自己发出的 KordoxPlatform.getCapabilities 落定，并断言启动链路恰发出一次。 */
    private static JSONObject awaitPageHandshake(PageProbe page) throws InterruptedException, JSONException {
        long deadline = System.nanoTime() + PAGE_TIMEOUT_MS * 1_000_000L;
        JSONArray calls = new JSONArray();
        while (System.nanoTime() < deadline) {
            calls = PageProbe.kordoxCalls(page.bootSnapshot(PAGE_TIMEOUT_MS), "getCapabilities");
            if (calls.length() > 0 && !calls.getJSONObject(0).isNull("settledAt")) {
                assertEquals("the page performs exactly one handshake: " + calls, 1, calls.length());
                return calls.getJSONObject(0);
            }
            Thread.sleep(100);
        }
        throw new AssertionError("the page never completed its own getCapabilities() handshake: " + calls);
    }

    /** 观察窗口结束：无未捕获启动异常 / 未处理拒绝，SW 注册入口从未被调用，且没有任何 SW 注册。 */
    private static void assertCleanBootWithoutServiceWorker(PageProbe page) throws InterruptedException, JSONException {
        JSONObject snapshot = page.bootSnapshot(PAGE_TIMEOUT_MS);
        assertEquals("uncaught startup errors: " + snapshot.getJSONArray("errors"), 0, snapshot.getJSONArray("errors").length());
        assertEquals("navigator.serviceWorker.register() calls", 0, snapshot.getInt("swRegisterCalls"));
        assertEquals("0", page.evaluateAsync(PageProbe.SERVICE_WORKER_COUNT, HANDSHAKE_TIMEOUT_MS));
        assertEquals("mounted", page.evaluate(PageProbe.APP_MOUNT_STATE, PAGE_TIMEOUT_MS));
    }
}
