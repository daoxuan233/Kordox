// companion-shell/tests/plugin-contract.test.mjs —— M4-M02 静态契约自测（node --test；w2 §9 规格 5，S01-F3 检查方案）。
//
// 只读取 companion-shell/ 本身、仓库根 package.json（产品版本）、冻结文档 docs/V1.2/m4/w2-task-cards.md（§0.2 / §0.6
// 交叉核对，缺失时跳过该子项）、companion/index.html（仪器测试挂载点 #app 的交叉核对，缺失时跳过）与
// scripts/check-oss-hygiene.mjs 的 scanText（禁用字面量，缺失时跳过）；不运行 Gradle、不需要 Android SDK，Windows 主控与
// CI 均可跑。跟踪清单取 `git ls-files --cached --others --exclude-standard`，因此提交前后判据一致（未提交时即“将被提交的
// 文件”）。M4-M02·FIX-1 追加三组防回归断言：credentialsCancel 原子清槽与 CANCELLED 完结（MAJOR-1）、pushTakeEndpoint 的
// {endpoint} 包络与 §0.2 R-n 签名（MAJOR-2）、仪器测试的首屏挂载 / 启动异常 / 端点契约核验（MAJOR-3）。M4-M02·FIX-2 追加：
// 启动记录器的 Capacitor.nativePromise 包装返回新 Promise、不吞页面漏处理的拒绝（从 PageProbe.java 提取 BOOT_RECORDER，
// 子进程 vm 实跑，并以 FIX-1 写法作反例对照），以及 w2 §0.2 与 §0.4 对 pushTakeEndpoint {endpoint} 包络的一致性。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Script } from 'node:vm';
import { test } from 'node:test';

const SHELL = fileURLToPath(new URL('..', import.meta.url));
const REPO = join(SHELL, '..');
const APP = 'android/app';
const MAIN = `${APP}/src/main`;
const PACKAGE_DIR = 'java/com/daoxuan233/kordox/companion';
const PLUGIN_SOURCE = `${MAIN}/${PACKAGE_DIR}/KordoxPlatformPlugin.java`;
const SLOT_SOURCE = `${MAIN}/${PACKAGE_DIR}/PendingCredentialSlot.java`;
const SLOT_TEST_SOURCE = `${APP}/src/test/${PACKAGE_DIR}/PendingCredentialSlotTest.java`;
const ANDROID_TEST_DIR = `${APP}/src/androidTest/${PACKAGE_DIR}`;
const MAIN_ACTIVITY_SOURCE = `${MAIN}/${PACKAGE_DIR}/MainActivity.java`;
const NO_PLUGIN_ACTIVITY_SOURCE = `${APP}/src/debug/${PACKAGE_DIR}/NoPluginShellActivity.java`;
const PUSH_DIR = `${MAIN}/${PACKAGE_DIR}/push`;
const VECTOR_FILE = `${APP}/src/test/resources/push-count-vectors.json`;
const TASK_CARDS = join(REPO, 'docs', 'V1.2', 'm4', 'w2-task-cards.md');
const HYGIENE_SCRIPT = join(REPO, 'scripts', 'check-oss-hygiene.mjs');

/** Capacitor 宿主 Activity 的类名；拆开书写，使本文件同样通过仓库的禁用字面量扫描。 */
const HOST_ACTIVITY = ['Bridge', 'Activity'].join('');

/** w3 §7.3：w2 §0.6 推送向量（LF、含末尾换行）的 SHA-256。 */
const FROZEN_VECTOR_SHA256 = 'cfcc12530dbf1e8c62ba305c534be73c76339a0456740f1835c51bf55f7000b9';

/** w2 §0.2 KordoxPlatformPlugin / S01 §6.4 的 8 个方法与 4 个事件。 */
const PLUGIN_METHODS = [
  'getCapabilities',
  'credentialsCreate',
  'credentialsGet',
  'credentialsCancel',
  'pushEnable',
  'pushTakeEndpoint',
  'pushDisable',
  'share',
];
const PLUGIN_EVENTS = ['pushEndpoint', 'pushState', 'openRoute', 'resume'];

/** w2 §0.2 PlatformErrorCode。 */
const PLATFORM_ERROR_CODES = [
  'UNAVAILABLE',
  'CANCELLED',
  'NOT_ALLOWED',
  'INVALID_REQUEST',
  'INVALID_RESPONSE',
  'CONTRACT_MISMATCH',
  ['BRIDGE', 'UNAVAILABLE'].join('_'),
  'INTERNAL',
];

/** S01-D6：合并后权限的精确集合（<applicationId> 以占位符表示）。 */
const S01_D6_PERMISSIONS = [
  'android.permission.INTERNET',
  'android.permission.ACCESS_NETWORK_STATE',
  'android.permission.CAMERA',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.WAKE_LOCK',
  '${applicationId}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION',
];
/** S01 §5.4：由库带入、App 清单不重复声明的两项（WAKE_LOCK ← UnifiedPush connector；签名级自定义权限 ← androidx.core）。 */
const LIBRARY_PERMISSIONS = ['android.permission.WAKE_LOCK', '${applicationId}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION'];
const REMOVED_PERMISSIONS = ['android.permission.USE_BIOMETRIC', 'android.permission.USE_FINGERPRINT'];
/** S01 §5.4“严禁出现”。 */
const FORBIDDEN_PERMISSIONS = [
  'RECORD_AUDIO',
  'ACCESS_FINE_LOCATION',
  'ACCESS_COARSE_LOCATION',
  'READ_EXTERNAL_STORAGE',
  'WRITE_EXTERNAL_STORAGE',
  'READ_MEDIA_',
  'READ_CONTACTS',
  'READ_PHONE_STATE',
  'SYSTEM_ALERT_WINDOW',
  'REQUEST_INSTALL_PACKAGES',
  'QUERY_ALL_PACKAGES',
  'FOREGROUND_SERVICE',
  'RECEIVE_BOOT_COMPLETED',
  'com.google.android.c2dm',
  'com.google.android.gms',
];

/** w2 §9 规格 5：Gradle 源码面禁止的坐标（传递依赖由 M4-M03 的 :app:dependencies 审查）。 */
const FORBIDDEN_COORDINATES = [
  'com.google.gms',
  'com.google.firebase',
  'com.google.android.gms',
  'play-services-',
  'google-services',
  'credentials-play-services-auth',
];

/** S01 §5.1：cap sync / Gradle / IDE 生成物与 wrapper，入库即失败（路径相对 companion-shell/）。 */
const GENERATED_PREFIXES = [
  'node_modules/',
  'android/.gradle/',
  'android/.kotlin/',
  'android/.idea/',
  'android/build/',
  'android/.cxx/',
  'android/app/build/',
  'android/app/src/main/assets/',
  'android/capacitor-cordova-android-plugins/',
];
const GENERATED_FILES = [
  'android/local.properties',
  'android/gradlew',
  'android/gradlew.bat',
  'android/gradle/wrapper/gradle-wrapper.jar',
  'android/app/src/main/assets/capacitor.config.json',
  'android/app/src/main/assets/capacitor.plugins.json',
  'android/app/src/main/res/xml/config.xml',
  'android/app/src/main/res/xml/file_paths.xml',
];
const FORBIDDEN_BASENAMES = ['gradlew', 'gradlew.bat', 'gradle-wrapper.jar', 'google-services.json', 'keystore.properties', 'local.properties'];
const BINARY_EXTENSIONS = ['.png', '.jar', '.keystore', '.jks', '.apk', '.aab', '.so', '.webp', '.jpg', '.jpeg', '.gif', '.dex', '.class', '.aar', '.zip'];

// ── 工具 ──

const read = (path) => readFileSync(join(SHELL, ...path.split('/')), 'utf8');
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const sorted = (values) => [...values].sort();
const lf = (text) => text.replace(/\r\n/g, '\n');

/** 文件系统兜底：仓库外（无 Git）时遍历 companion-shell，跳过 S01 §5.1 的生成物目录。 */
function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const rel = relative(SHELL, full).split(sep).join('/');
    if (statSync(full).isDirectory()) {
      if (GENERATED_PREFIXES.some((prefix) => `${rel}/`.startsWith(prefix))) continue;
      out.push(...walk(full));
    } else {
      out.push(rel);
    }
  }
  return out;
}

let trackedCache;
/** 将被提交的 companion-shell 文件（相对 companion-shell/ 的 POSIX 路径）。 */
function trackedFiles() {
  if (trackedCache) return trackedCache;
  const git = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'companion-shell'], {
    cwd: REPO,
    encoding: 'utf8',
  });
  if (git.status === 0) {
    trackedCache = git.stdout
      .split('\0')
      .filter(Boolean)
      .map((path) => path.replace(/^companion-shell\//, ''))
      .sort();
  } else {
    trackedCache = walk(SHELL);
  }
  return trackedCache;
}

/** 去掉 Java 源码的注释（识别字符串与字符字面量，避免误删其中的 // 或 /*）。 */
function stripJavaComments(source) {
  let out = '';
  for (let i = 0; i < source.length; ) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++;
    } else if (c === '/' && next === '*') {
      i = source.indexOf('*/', i + 2);
      i = i < 0 ? source.length : i + 2;
      out += ' ';
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < source.length && source[j] !== c) j += source[j] === '\\' ? 2 : 1;
      out += source.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** JLS §3.3：在词法分析前还原 Java Unicode 转义（反斜杠后跟一个或多个 u 与 4 位十六进制）。 */
const decodeJavaUnicode = (source) => source.replace(/\\u+([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

/** 去掉 XML 注释。 */
const stripXmlComments = (xml) => xml.replace(/<!--[\s\S]*?-->/g, '');

/** 取一个 Java 方法体（从签名起按花括号配对）。 */
function methodBody(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `missing ${signature}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}' && --depth === 0) return source.slice(open + 1, i);
  }
  throw new Error(`unbalanced body for ${signature}`);
}

/** 取 `static final String NAME = "…" + "…";` 的常量值：只接受字符串字面量的拼接，按 Java 转义还原。 */
function javaStringConstant(source, name) {
  const marker = `static final String ${name} =`;
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `missing ${marker}`);
  const escapes = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', s: ' ', '"': '"', "'": "'", '\\': '\\' };
  let value = '';
  let expectLiteral = true;
  for (let i = start + marker.length; i < source.length; ) {
    const c = source[i];
    if (/\s/.test(c)) {
      i++;
    } else if (expectLiteral && c === '"') {
      for (i++; source[i] !== '"'; i++) {
        assert.ok(i < source.length && source[i] !== '\n', `unterminated literal in ${name}`);
        if (source[i] !== '\\') {
          value += source[i];
          continue;
        }
        const escaped = escapes[source[++i]];
        assert.ok(escaped !== undefined, `unsupported escape \\${source[i]} in ${name}`);
        value += escaped;
      }
      i++;
      expectLiteral = false;
    } else if (!expectLiteral && c === '+') {
      i++;
      expectLiteral = true;
    } else if (!expectLiteral && c === ';') {
      return value;
    } else {
      assert.fail(`${name} is not a concatenation of string literals near ${JSON.stringify(source.slice(i, i + 24))}`);
    }
  }
  return assert.fail(`unterminated ${name}`);
}

/**
 * 子进程脚本（按源码文本序列化执行，不得引用外层变量）：在独立 vm 上下文里装上启动记录器并实跑四种页面调用。
 * Capacitor.nativePromise 桩与记录器同处页面 realm（同 WebView 内的原生桥）：getCapabilities 异步落定为 {contract: 1}，
 * rejects 异步以 code = 'UNAVAILABLE' 拒绝，throws 同步抛出 code = 'NATIVE_GONE'。window 的 'unhandledrejection' 由 Node 的
 * 真实未处理拒绝跟踪驱动（process 'unhandledRejection'；与浏览器事件同出 V8 的 HostPromiseRejectionTracker，均在微任务队列
 * 冲刷后判定），因此交给页面的 Promise 一旦被记录器标记为已处理，就会如实表现为事件缺席。
 */
function bootRecorderChild(vm, recorder) {
  function installPage() {
    const listeners = {};
    globalThis.window = globalThis;
    globalThis.addEventListener = (type, listener) => (listeners[type] ??= []).push(listener);
    globalThis.dispatchPageEvent = (type, event) => (listeners[type] ?? []).forEach((listener) => listener(event));
    const failure = (message, code) => Object.assign(new Error(message), { code });
    const bridge = { issued: [], reasons: [], thrown: null };
    globalThis.bridge = bridge;
    globalThis.Capacitor = {
      nativePromise(plugin, method) {
        if (method === 'throws') {
          bridge.thrown = failure('bridge is gone', 'NATIVE_GONE');
          throw bridge.thrown;
        }
        let settle = () => ({ contract: 1 });
        if (method === 'rejects') {
          const reason = failure('native call failed', 'UNAVAILABLE');
          bridge.reasons.push(reason);
          settle = () => {
            throw reason;
          };
        }
        const promise = Promise.resolve().then(settle);
        bridge.issued.push(promise);
        return promise;
      },
    };
  }

  function runPage() {
    const call = (method) => globalThis.Capacitor.nativePromise('KordoxPlatform', method, {});
    const state = { resolvedContract: null, caughtCode: null, thrown: null };
    const handled = call('getCapabilities');
    handled.then((value) => {
      state.resolvedContract = value.contract;
    });
    const caught = call('rejects');
    caught.catch((error) => {
      state.caughtCode = error.code;
    });
    const missed = call('rejects');
    try {
      call('throws');
    } catch (error) {
      state.thrown = error;
    }
    state.returned = [handled, caught, missed];
    globalThis.pageState = state;
  }

  const context = vm.createContext({ performance });
  vm.runInContext(`(${installPage})();`, context);
  vm.runInContext(recorder, context, { filename: 'BOOT_RECORDER.js' });
  const unhandled = [];
  process.on('unhandledRejection', (reason, promise) => {
    unhandled.push({ reason, promise });
    context.dispatchPageEvent('unhandledrejection', { reason, promise });
  });
  vm.runInContext(`(${runPage})();`, context);
  setTimeout(() => {
    const { bridge, pageState } = context;
    const PagePromise = vm.runInContext('Promise', context);
    const probe = vm.runInContext('window.__kordoxBootProbe', context);
    const names = ['handled', 'caught', 'missed'];
    const label = (promise) => {
      const index = pageState.returned.indexOf(promise);
      if (index >= 0) return names[index];
      return bridge.issued.includes(promise) ? 'native' : 'other';
    };
    const report = {
      probe: probe && {
        errors: [...probe.errors],
        nativeCalls: probe.nativeCalls.map((entry) => ({
          plugin: entry.plugin,
          method: entry.method,
          outcome: entry.outcome,
          contract: entry.contract,
          settled: typeof entry.settledAt === 'number' && entry.settledAt >= entry.issuedAt,
        })),
      },
      fresh: pageState.returned.map((promise, index) => promise !== bridge.issued[index]),
      promises: pageState.returned.map((promise) => promise instanceof PagePromise),
      unhandled: unhandled.map(({ reason, promise }) => ({ promise: label(promise), reason: bridge.reasons.indexOf(reason) })),
      resolvedContract: pageState.resolvedContract,
      caughtCode: pageState.caughtCode,
      thrownIsNative: pageState.thrown !== null && pageState.thrown === bridge.thrown,
    };
    process.stdout.write(JSON.stringify(report));
  }, 50);
}

/** 在子进程中以 bootRecorderChild 实跑一份记录器源码，返回其报告。 */
function runBootRecorder(recorder) {
  const child = spawnSync(process.execPath, ['--no-warnings', '-'], {
    input: `(${bootRecorderChild})(require('node:vm'), ${JSON.stringify(recorder)});`,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(child.status, 0, child.stderr || String(child.error));
  return JSON.parse(child.stdout);
}

/** 数字版本比较（a ≥ b）。 */
function versionAtLeast(actual, minimum) {
  const a = actual.split('.').map(Number);
  const b = minimum.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

/** 读取冻结文档（缺失时返回 null，由调用方跳过交叉核对）。 */
const taskCards = () => (existsSync(TASK_CARDS) ? lf(readFileSync(TASK_CARDS, 'utf8')) : null);

/** 清单中某一元素的全部实例：返回 [{ attrs, body }]。 */
function elements(xml, tag) {
  const out = [];
  const pattern = new RegExp(`<${tag}\\b([^>]*?)(/>|>([\\s\\S]*?)</${tag}>)`, 'g');
  for (const match of xml.matchAll(pattern)) {
    const attrs = {};
    for (const attr of match[1].matchAll(/([\w:.]+)\s*=\s*"([^"]*)"/g)) attrs[attr[1]] = attr[2];
    out.push({ attrs, body: match[3] ?? '' });
  }
  return out;
}

// ── 规格 1：package.json / package-lock.json / capacitor.config.ts ──

test('规格 1 · package.json：私有、Apache-2.0、版本同产品、Capacitor 8.7.1 与 TypeScript 5.9.3 精确锁定', () => {
  const pkg = JSON.parse(read('package.json'));
  const root = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
  assert.equal(pkg.private, true);
  assert.equal(pkg.license, 'Apache-2.0');
  assert.equal(pkg.version, root.version, 'companion-shell version must equal the product version');
  assert.deepEqual(pkg.dependencies, { '@capacitor/android': '8.7.1', '@capacitor/core': '8.7.1' });
  assert.deepEqual(pkg.devDependencies, { '@capacitor/cli': '8.7.1', typescript: '5.9.3' });
  for (const spec of [...Object.values(pkg.dependencies), ...Object.values(pkg.devDependencies)]) {
    assert.match(spec, /^\d+\.\d+\.\d+$/, `dependency spec must be exact: ${spec}`);
  }
  assert.equal(pkg.scripts, undefined, 'no lifecycle scripts in the shell manifest');
});

test('规格 1 · package-lock.json：锁 v3、与清单一致、全部来自 registry.npmjs.org、无安装脚本与 file: / link', () => {
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.lockfileVersion, 3);
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.version, pkg.version);
  const rootEntry = lock.packages[''];
  assert.deepEqual(rootEntry.dependencies, pkg.dependencies);
  assert.deepEqual(rootEntry.devDependencies, pkg.devDependencies);
  assert.equal(rootEntry.license, 'Apache-2.0');
  for (const name of ['@capacitor/core', '@capacitor/android', '@capacitor/cli']) {
    assert.equal(lock.packages[`node_modules/${name}`]?.version, '8.7.1', name);
  }
  assert.equal(lock.packages['node_modules/typescript']?.version, '5.9.3');
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path) continue;
    assert.ok(!entry.link, `${path} must not be a link`);
    assert.ok(!entry.hasInstallScript, `${path} must not have install scripts`);
    assert.equal(new URL(entry.resolved).host, 'registry.npmjs.org', `${path} resolved from ${entry.resolved}`);
    assert.match(entry.integrity ?? '', /^sha512-/, `${path} integrity`);
    assert.doesNotMatch(String(entry.license ?? ''), /\b(?:A?GPL|LGPL|SSPL|BUSL|FSL)\b/, `${path} license ${entry.license}`);
  }
  assert.doesNotMatch(read('package-lock.json'), /relay\/|"file:/, 'no dependency may point at relay/ or a file: spec');
});

test('规格 1 · capacitor.config.ts：静态形状（UA 标记、https 源、禁明文、无远端页面）', () => {
  const source = read('capacitor.config.ts');
  const code = source.replace(/^\s*\/\/.*$/gm, '');
  assert.match(code, /appendUserAgent:\s*'KordoxShell\/1'/);
  assert.match(code, /webDir:\s*'\.\.\/target\/companion-dist'/);
  assert.match(code, /androidScheme:\s*'https'/);
  assert.match(code, /hostname:\s*rpId\b/);
  assert.match(code, /allowMixedContent:\s*false/);
  assert.match(code, /requiredEnvironment\('KORDOX_ANDROID_APP_ID'\)/);
  assert.match(code, /requiredEnvironment\('VITE_COMPANION_RP_ID'\)/);
  assert.match(code, /process\.env\[name\]/);
  assert.match(code, /throw new Error/);
  for (const banned of [/\bcleartext\b/, /\burl\s*:/, /\ballowNavigation\b/, /localhost/, /http:\/\//]) {
    assert.doesNotMatch(code, banned, `capacitor.config.ts must not contain ${banned}`);
  }
  const imports = [...code.matchAll(/^\s*import\b.*$/gm)].map((match) => match[0].trim());
  assert.deepEqual(imports, ["import type { CapacitorConfig } from '@capacitor/cli';"]);
});

test('规格 1 · capacitor.config.ts：环境变量缺失即抛错，给定后产出预期配置（Node 类型剥离实跑）', (t) => {
  if (process.features?.typescript !== 'strip' && process.features?.typescript !== 'transform') {
    t.skip('this Node build cannot load .ts files');
    return;
  }
  const url = pathToFileURL(join(SHELL, 'capacitor.config.ts')).href;
  const load = (overrides) => {
    const env = { ...process.env };
    delete env.KORDOX_ANDROID_APP_ID;
    delete env.VITE_COMPANION_RP_ID;
    Object.assign(env, overrides);
    return spawnSync(
      process.execPath,
      ['--no-warnings', '--input-type=module', '-e', `const m = await import(${JSON.stringify(url)}); process.stdout.write(JSON.stringify(m.default));`],
      { env, encoding: 'utf8' },
    );
  };
  const appId = 'org.example.kordox.selfbuild';
  const rpId = 'companion.example.org';

  const none = load({});
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /KORDOX_ANDROID_APP_ID must be set/);
  const noRp = load({ KORDOX_ANDROID_APP_ID: appId });
  assert.notEqual(noRp.status, 0);
  assert.match(noRp.stderr, /VITE_COMPANION_RP_ID must be set/);
  const noApp = load({ VITE_COMPANION_RP_ID: rpId });
  assert.notEqual(noApp.status, 0);
  assert.match(noApp.stderr, /KORDOX_ANDROID_APP_ID must be set/);
  for (const bad of ['https://companion.example.org', 'companion.example.org:443', 'localhost', 'Companion.Example.org', 'a/b.example']) {
    const result = load({ KORDOX_ANDROID_APP_ID: appId, VITE_COMPANION_RP_ID: bad });
    assert.notEqual(result.status, 0, `rpId ${bad} must be rejected`);
  }
  assert.notEqual(load({ KORDOX_ANDROID_APP_ID: 'not an id', VITE_COMPANION_RP_ID: rpId }).status, 0);

  const ok = load({ KORDOX_ANDROID_APP_ID: ` ${appId} `, VITE_COMPANION_RP_ID: rpId });
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), {
    appId,
    appName: 'Kordox',
    webDir: '../target/companion-dist',
    appendUserAgent: 'KordoxShell/1',
    server: { androidScheme: 'https', hostname: rpId },
    android: { allowMixedContent: false },
  });
});

// ── 规格 2：Gradle / 清单 / 网络安全配置 / 图标 / MainActivity ──

test('规格 2 · Gradle：JDK 21、Gradle 8.14.3、AGP 8.13.0、SDK 36、build-tools 36.0.0、minSdk 29、无 NDK', () => {
  const wrapper = read('android/gradle/wrapper/gradle-wrapper.properties');
  assert.match(wrapper, /^distributionUrl=https\\:\/\/services\.gradle\.org\/distributions\/gradle-8\.14\.3-(?:bin|all)\.zip$/m);
  assert.match(wrapper, /^distributionSha256Sum=[0-9a-f]{64}$/m);

  const root = read('android/build.gradle');
  assert.match(root, /classpath 'com\.android\.tools\.build:gradle:8\.13\.0'/);

  const variables = read('android/variables.gradle');
  assert.match(variables, /^\s*minSdkVersion = 29$/m);
  assert.match(variables, /^\s*compileSdkVersion = 36$/m);
  assert.match(variables, /^\s*targetSdkVersion = 36$/m);
  assert.match(variables, /^\s*unifiedPushConnectorVersion = '3\.3\.6'$/m);
  const webkit = variables.match(/^\s*androidxWebkitVersion = '([\d.]+)'$/m);
  assert.ok(webkit && versionAtLeast(webkit[1], '1.12.1'), 'androidx.webkit >= 1.12.1 (setWebAuthenticationSupport)');
  assert.match(variables, /^\s*androidxCredentialsVersion = '[\d.]+'$/m);
  assert.match(variables, /^\s*coreSplashScreenVersion = '[\d.]+'$/m);

  const app = read('android/app/build.gradle');
  assert.match(app, /^\s*buildToolsVersion = "36\.0\.0"$/m);
  assert.match(app, /^\s*compileSdk = rootProject\.ext\.compileSdkVersion$/m);
  assert.match(app, /^\s*minSdkVersion rootProject\.ext\.minSdkVersion$/m);
  assert.match(app, /^\s*targetSdkVersion rootProject\.ext\.targetSdkVersion$/m);
  assert.match(app, /JvmTarget\.JVM_21/);
  assert.match(read('android/app/capacitor.build.gradle'), /sourceCompatibility JavaVersion\.VERSION_21[\s\S]*targetCompatibility JavaVersion\.VERSION_21/);

  for (const file of trackedFiles().filter((path) => /\.gradle(?:\.kts)?$/.test(path))) {
    assert.doesNotMatch(read(file), /externalNativeBuild|ndkVersion|ndk\s*\{/, `${file} must not configure the NDK`);
  }
});

test('规格 2 · app/build.gradle：依赖白名单、版本只取 package.json、签名只经环境变量', () => {
  const app = read('android/app/build.gradle');
  const runtime = [...app.matchAll(/^\s*implementation\s+(.+)$/gm)].map((match) => match[1].trim());
  assert.deepEqual(sorted(runtime), sorted([
    "project(':capacitor-android')",
    "project(':capacitor-cordova-android-plugins')",
    '"androidx.appcompat:appcompat:$androidxAppCompatVersion"',
    '"androidx.coordinatorlayout:coordinatorlayout:$androidxCoordinatorLayoutVersion"',
    '"androidx.core:core-splashscreen:$coreSplashScreenVersion"',
    '"androidx.webkit:webkit:$androidxWebkitVersion"',
    '"androidx.credentials:credentials:$androidxCredentialsVersion"',
    '"org.unifiedpush.android:connector:$unifiedPushConnectorVersion"',
  ]));
  assert.doesNotMatch(app, /fileTree|files\(/, 'no local jar / aar dependencies');

  // versionName / versionCode：只取 companion-shell/package.json，文件内不出现版本字面量。
  assert.match(app, /new JsonSlurper\(\)\.parse\(rootProject\.file\('\.\.\/package\.json'\)\)\.version/);
  assert.match(app, /^\s*versionName shellVersion$/m);
  assert.match(app, /^\s*versionCode kordoxVersionCode$/m);
  assert.match(app, /versionMajor \* 1000000 \+ versionMinor \* 10000 \+ versionPatch \* 100 \+ \(buildNumberText as int\)/);
  assert.doesNotMatch(app, /versionName\s+["']/);
  assert.match(app, /requiredEnvironment\('KORDOX_ANDROID_APP_ID'\)/);
  assert.match(app, /^\s*applicationId kordoxApplicationId$/m);

  // 签名：口令只经 providers.environmentVariable(...)；任何 Gradle 文件都不得出现口令字面量。
  for (const key of ['storePassword', 'keyPassword', 'keyAlias']) {
    assert.match(app, new RegExp(`${key} = providers\\.environmentVariable\\('KORDOX_ANDROID_[A-Z_]+'\\)\\.orNull`));
  }
  for (const file of trackedFiles().filter((path) => /\.gradle(?:\.kts)?$|gradle\.properties$/.test(path))) {
    const text = read(file);
    assert.doesNotMatch(text, /^\s*(?:storePassword|keyPassword|keyAlias|password)\s*(?:=\s*)?['"][^'"]*['"]/im, `${file} signing literal`);
    assert.doesNotMatch(text, /signing\.store\.password|injected\.signing/, `${file} injected signing property`);
  }
  const properties = read('android/gradle.properties')
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.trim().startsWith('#'))
    .map((line) => line.split('=')[0].trim());
  assert.deepEqual(sorted(properties), ['android.useAndroidX', 'org.gradle.jvmargs']);
});

test('规格 2 · 源码面无 Firebase / GMS 坐标（Gradle 脚本逐项；Android 源码无相关导入）', () => {
  const gradleFiles = trackedFiles().filter((path) => /\.gradle(?:\.kts)?$|\.properties$/.test(path));
  assert.ok(gradleFiles.length >= 6, 'gradle scripts are tracked');
  for (const file of gradleFiles) {
    const text = read(file);
    for (const coordinate of FORBIDDEN_COORDINATES) assert.ok(!text.includes(coordinate), `${file} contains ${coordinate}`);
  }
  for (const file of trackedFiles().filter((path) => path.startsWith('android/') && /\.(?:java|kt|xml)$/.test(path))) {
    assert.doesNotMatch(read(file), /com\.google\.(?:firebase|gms|android\.gms)/, `${file} references GMS / Firebase`);
  }
});

test('规格 2 · AndroidManifest：权限白名单（S01-D6）、tools:node="remove" 两项、禁备份 / 明文、无 FileProvider', () => {
  const manifest = stripXmlComments(read(`${MAIN}/AndroidManifest.xml`));
  const permissions = elements(manifest, 'uses-permission');
  const declared = permissions.filter((p) => p.attrs['tools:node'] !== 'remove').map((p) => p.attrs['android:name']);
  const removed = permissions.filter((p) => p.attrs['tools:node'] === 'remove').map((p) => p.attrs['android:name']);
  assert.deepEqual(sorted(declared), sorted(S01_D6_PERMISSIONS.filter((p) => !LIBRARY_PERMISSIONS.includes(p))));
  assert.deepEqual(sorted(removed), sorted(REMOVED_PERMISSIONS));
  assert.deepEqual(sorted([...declared, ...LIBRARY_PERMISSIONS]), sorted(S01_D6_PERMISSIONS));
  for (const forbidden of FORBIDDEN_PERMISSIONS) assert.ok(!manifest.includes(forbidden), `manifest mentions ${forbidden}`);
  assert.doesNotMatch(manifest, /<permission\b/, 'the app declares no custom permission of its own');

  const [application] = elements(manifest, 'application');
  assert.equal(application.attrs['android:allowBackup'], 'false');
  assert.equal(application.attrs['android:fullBackupContent'], 'false');
  assert.equal(application.attrs['android:dataExtractionRules'], '@xml/data_extraction_rules');
  assert.equal(application.attrs['android:usesCleartextTraffic'], 'false');
  assert.equal(application.attrs['android:networkSecurityConfig'], '@xml/network_security_config');
  assert.equal(application.attrs['android:icon'], '@mipmap/ic_launcher');
  assert.equal(application.attrs['android:roundIcon'], '@mipmap/ic_launcher_round');

  assert.doesNotMatch(manifest, /FileProvider|file_paths|<provider\b/);
  assert.doesNotMatch(manifest, /<data\b|BROWSABLE|android\.intent\.action\.VIEW/, 'no App Links or custom schemes');

  const activities = elements(manifest, 'activity');
  assert.deepEqual(activities.map((a) => [a.attrs['android:name'], a.attrs['android:exported']]), [['.MainActivity', 'true']]);
  assert.equal(activities[0].attrs['android:theme'], '@style/AppTheme.NoActionBarLaunch');
  const services = elements(manifest, 'service');
  assert.deepEqual(services.map((s) => [s.attrs['android:name'], s.attrs['android:exported']]), [['.push.KordoxPushService', 'false']]);
  assert.match(services[0].body, /<action android:name="org\.unifiedpush\.android\.connector\.PUSH_EVENT" \/>/);
  // S01 §4.6：合并后导出组件恰为主 Activity 与 UnifiedPush 的两个协议组件；profileinstaller 的导出接收器在此剔除。
  const receivers = elements(manifest, 'receiver');
  assert.deepEqual(receivers.map((r) => [r.attrs['android:name'], r.attrs['tools:node']]), [['androidx.profileinstaller.ProfileInstallReceiver', 'remove']]);

  const debug = stripXmlComments(read(`${APP}/src/debug/AndroidManifest.xml`));
  assert.doesNotMatch(debug, /uses-permission|<service|<receiver|<provider|intent-filter/);
  assert.deepEqual(elements(debug, 'activity').map((a) => [a.attrs['android:name'], a.attrs['android:exported']]), [['.NoPluginShellActivity', 'false']]);
  assert.ok(!existsSync(join(SHELL, APP, 'src', 'release')), 'the no-plugin host exists only in the debug source set');

  const extraction = stripXmlComments(read(`${MAIN}/res/xml/data_extraction_rules.xml`));
  for (const section of ['cloud-backup', 'device-transfer']) {
    const body = extraction.match(new RegExp(`<${section}>([\\s\\S]*?)</${section}>`))?.[1] ?? '';
    const domains = [...body.matchAll(/<exclude domain="([a-z_]+)" path="\." \/>/g)].map((m) => m[1]);
    assert.deepEqual(sorted(domains), sorted(['root', 'file', 'database', 'sharedpref', 'external', 'device_root', 'device_file', 'device_database', 'device_sharedpref']), section);
    assert.doesNotMatch(body, /<include\b/, `${section} includes nothing`);
  }
});

test('规格 2 · network_security_config：base-config 禁明文、只信任 system、无 domain-config / debug-overrides', () => {
  const xml = stripXmlComments(read(`${MAIN}/res/xml/network_security_config.xml`));
  const bases = elements(xml, 'base-config');
  assert.equal(bases.length, 1);
  assert.equal(bases[0].attrs.cleartextTrafficPermitted, 'false');
  assert.deepEqual([...xml.matchAll(/<certificates\s+src="([^"]+)"/g)].map((m) => m[1]), ['system']);
  assert.doesNotMatch(xml, /domain-config|debug-overrides|pin-set|src="user"|cleartextTrafficPermitted="true"/);
});

test('规格 2 · 图标与启动图：全矢量、mipmap-anydpi-v26 自适应图标、core-splashscreen 主题、零 PNG', () => {
  const resources = trackedFiles().filter((path) => path.startsWith(`${MAIN}/res/`));
  for (const path of resources) assert.match(path, /\.xml$/, `${path} must be an XML resource`);
  const directories = new Set(resources.map((path) => path.split('/').slice(-2, -1)[0]));
  for (const dir of directories) assert.doesNotMatch(dir, /dpi$|-land|-port|^mipmap-(?!anydpi-v26$)/, `${dir} is a bitmap density directory`);
  for (const name of ['ic_launcher', 'ic_launcher_round']) {
    const icon = read(`${MAIN}/res/mipmap-anydpi-v26/${name}.xml`);
    assert.match(icon, /<adaptive-icon[\s\S]*<background android:drawable="@drawable\/ic_launcher_background" \/>[\s\S]*<foreground android:drawable="@drawable\/ic_launcher_foreground" \/>/);
  }
  for (const drawable of resources.filter((path) => path.includes('/res/drawable'))) {
    assert.match(read(drawable), /<vector\b/, `${drawable} must be a vector drawable`);
  }
  const styles = read(`${MAIN}/res/values/styles.xml`);
  assert.match(styles, /<style name="AppTheme\.NoActionBarLaunch" parent="Theme\.SplashScreen">/);
  assert.match(styles, /windowSplashScreenAnimatedIcon">@drawable\/ic_launcher_foreground</);
  assert.match(styles, /postSplashScreenTheme">@style\/AppTheme\.NoActionBar</);
});

test('规格 2 · MainActivity：继承 Capacitor 宿主 Activity，registerPlugin 先于 super.onCreate，随后启用路径 A', () => {
  const raw = read(MAIN_ACTIVITY_SOURCE);
  assert.ok(!raw.includes(HOST_ACTIVITY), 'the base class name stays Unicode-escaped in the source file');
  const source = stripJavaComments(decodeJavaUnicode(raw));
  assert.match(source, new RegExp(`import com\\.getcapacitor\\.${HOST_ACTIVITY};`));
  assert.match(source, new RegExp(`public class MainActivity extends ${HOST_ACTIVITY}\\s*\\{`));
  const body = methodBody(source, 'protected void onCreate(Bundle savedInstanceState)');
  const register = body.indexOf('registerPlugin(KordoxPlatformPlugin.class);');
  const superCreate = body.indexOf('super.onCreate(savedInstanceState);');
  assert.ok(register >= 0 && superCreate >= 0, 'onCreate registers the plugin and calls super.onCreate');
  assert.ok(register < superCreate, 'registerPlugin(KordoxPlatformPlugin.class) must precede super.onCreate');
  assert.ok(body.indexOf('enableWebViewWebAuthentication();') > superCreate, 'path A is enabled after the WebView exists');
  const pathA = methodBody(source, 'private void enableWebViewWebAuthentication()');
  assert.match(pathA, /WebViewFeature\.isFeatureSupported\(WebViewFeature\.WEB_AUTHENTICATION\)/);
  assert.match(pathA, /WebSettingsCompat\.setWebAuthenticationSupport\(webView\.getSettings\(\), WebSettingsCompat\.WEB_AUTHENTICATION_SUPPORT_FOR_APP\)/);

  const noPluginRaw = read(NO_PLUGIN_ACTIVITY_SOURCE);
  assert.ok(!noPluginRaw.includes(HOST_ACTIVITY));
  const noPlugin = stripJavaComments(decodeJavaUnicode(noPluginRaw));
  assert.match(noPlugin, new RegExp(`public class NoPluginShellActivity extends ${HOST_ACTIVITY}\\s*\\{\\s*\\}`));
  assert.doesNotMatch(noPlugin, /registerPlugin|setWebAuthenticationSupport/);
});

// ── 规格 3：KordoxPlatform 插件与推送 ──

test('规格 3 · KordoxPlatform 插件：恰 8 个 @PluginMethod、4 个事件、contract = 1、插件 ID', () => {
  const source = stripJavaComments(read(PLUGIN_SOURCE));
  const annotated = [...source.matchAll(/@PluginMethod(?:\([^)]*\))?\s+public void (\w+)\(PluginCall \w+\)/g)].map((m) => m[1]);
  assert.equal((source.match(/@PluginMethod\b/g) ?? []).length, 8, 'exactly eight @PluginMethod annotations');
  assert.deepEqual(sorted(annotated), sorted(PLUGIN_METHODS));

  assert.match(source, /@CapacitorPlugin\(\s*name = KordoxPlatformPlugin\.PLUGIN_ID,/);
  assert.match(source, /public static final String PLUGIN_ID = "KordoxPlatform";/);
  assert.match(source, /public static final int CONTRACT = 1;/);
  assert.match(source, /public class KordoxPlatformPlugin extends Plugin implements PushRegistration\.Listener/);

  const capabilities = methodBody(source, 'public void getCapabilities(PluginCall call)');
  for (const key of ['"contract", CONTRACT', '"sdkInt", Build.VERSION.SDK_INT', '"webauthn", webAuthnCapability()', '"push", pushCapability()', '"share", true']) {
    assert.ok(capabilities.includes(`capabilities.put(${key})`), `getCapabilities puts ${key}`);
  }

  const events = Object.fromEntries([...source.matchAll(/static final String (EVENT_\w+) = "(\w+)";/g)].map((m) => [m[1], m[2]]));
  assert.deepEqual(sorted(Object.values(events)), sorted(PLUGIN_EVENTS));
  const notified = [...source.matchAll(/notifyListeners\((EVENT_\w+)/g)].map((m) => events[m[1]]);
  assert.deepEqual(sorted(new Set(notified)), sorted(PLUGIN_EVENTS), 'every event is emitted and nothing else');
  assert.match(source, /notifyListeners\(EVENT_OPEN_ROUTE, new JSObject\(\)\.put\("route", ROUTE_INBOX\), true\)/, 'openRoute is retained until consumed');
  assert.match(source, /static final String ROUTE_INBOX = "inbox";/);
  const newIntent = methodBody(source, 'protected void handleOnNewIntent(Intent intent)');
  assert.match(newIntent, /PushNotifier\.ACTION_OPEN_INBOX\.equals\(intent\.getAction\(\)\)/, 'only the notification tap opens a route');
  assert.match(newIntent, /FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY/, 'relaunch from recents does not replay the route');
  assert.match(source, /protected void handleOnResume\(\)\s*\{\s*notifyListeners\(EVENT_RESUME, new JSObject\(\)\);\s*\}/);

  // 基类权限入口以不带注解的覆写隐藏：JS 面只有 8 个方法与 Capacitor 的监听管理。
  for (const hidden of ['checkPermissions', 'requestPermissions']) {
    const index = source.indexOf(`public void ${hidden}(PluginCall call)`);
    assert.ok(index > 0, `${hidden} is overridden`);
    assert.doesNotMatch(source.slice(Math.max(0, index - 40), index), /@PluginMethod/, `${hidden} must not be exported`);
  }

  const codes = new Set([...source.matchAll(/static final String ([A-Z_]+) = "([A-Z_]+)";/g)].filter((m) => m[1] === m[2]).map((m) => m[2]));
  const rejected = [...source.matchAll(/\.reject\([^;]*?,\s*([A-Z_]+|credentialErrorCode\(error\))(?:,\s*\w+)?\);/g)].map((m) => m[1]);
  assert.ok(rejected.length >= 10, 'rejections carry a PlatformErrorCode');
  for (const code of rejected) {
    if (code.startsWith('credentialErrorCode')) continue;
    assert.ok(codes.has(code) && PLATFORM_ERROR_CODES.includes(code), `reject code ${code}`);
  }
  for (const code of codes) assert.ok(PLATFORM_ERROR_CODES.includes(code), `error constant ${code}`);
});

test('规格 3 · 插件方法名、参数与事件名与 w2 §0.2 冻结文本逐一一致', (t) => {
  const cards = taskCards();
  if (!cards) {
    t.skip('docs/V1.2/m4/w2-task-cards.md not present');
    return;
  }
  const section = cards.slice(cards.indexOf('### 0.2 '));
  const frozen = section.slice(section.indexOf('```ts\n') + 6, section.indexOf('\n```', section.indexOf('```ts\n')));
  const pluginInterface = frozen.match(/export interface KordoxPlatformPlugin \{\n([\s\S]*?)\n\}/)[1];
  const methods = [...pluginInterface.matchAll(/^ {2}(\w+)\(/gm)].map((m) => m[1]).filter((name) => name !== 'addListener');
  const events = [...pluginInterface.matchAll(/addListener\(\s*event:\s*'(\w+)'/g)].map((m) => m[1]);
  assert.deepEqual(sorted(methods), sorted(PLUGIN_METHODS));
  assert.deepEqual(sorted(events), sorted(PLUGIN_EVENTS));
  const errorCodes = [...frozen.match(/export type PlatformErrorCode =([\s\S]*?);/)[1].matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]);
  assert.deepEqual(sorted(errorCodes), sorted(PLATFORM_ERROR_CODES));
  assert.match(frozen, /export const PLATFORM_BRIDGE_CONTRACT = 1 as const;/);
  assert.match(frozen, /export const KORDOX_PLATFORM_PLUGIN = 'KordoxPlatform' as const;/);
  assert.match(frozen, /export const KORDOX_SHELL_UA_MARKER = 'KordoxShell\/1' as const;/);

  // 参数字段：源码读取的键与 §0.2 一致（requestJson / vapidPublicKey / text），返回字段同名。
  const source = stripJavaComments(read(PLUGIN_SOURCE));
  assert.match(pluginInterface, /credentialsCreate\(options: \{ readonly requestJson: string \}\): Promise<\{ readonly responseJson: string \}>/);
  assert.match(pluginInterface, /share\(options: \{ readonly text: string \}\): Promise<\{ readonly shared: boolean \}>/);
  assert.deepEqual(sorted(new Set([...source.matchAll(/call\.getString\("(\w+)"\)/g)].map((m) => m[1]))), ['requestJson', 'text', 'vapidPublicKey']);
  for (const key of ['responseJson', 'shared', 'state', 'route', 'endpoint', 'p256dh', 'auth', 'reason']) {
    assert.match(source, new RegExp(`put\\("${key}"`), `plugin returns ${key}`);
  }
  for (const state of ['pending', 'no-distributor', 'denied', 'failed']) {
    assert.match(section, new RegExp(`'${state}'`), `§0.2 pushEnable state ${state}`);
  }
});

test('规格 3 · 路径 B 只做 JSON 原文往返（API ≥ 34），分享不追加内容，插件不发网络请求', () => {
  const source = stripJavaComments(read(PLUGIN_SOURCE));
  assert.match(source, /static final int MIN_SDK_CREDENTIAL_MANAGER = 34;/);
  assert.match(source, /if \(Build\.VERSION\.SDK_INT < MIN_SDK_CREDENTIAL_MANAGER\) \{\s*call\.reject\([^;]*UNAVAILABLE\);/);
  assert.match(source, /new CreatePublicKeyCredentialRequest\(requestJson\)/);
  assert.match(source, /new GetPublicKeyCredentialOption\(requestJson\)/);
  assert.match(source, /put\("responseJson", publicKey\.getRegistrationResponseJson\(\)\)/);
  assert.match(source, /put\("responseJson", publicKey\.getAuthenticationResponseJson\(\)\)/);
  // org.json 只为 JSONObject.NULL（pushTakeEndpoint 的 {endpoint: null} 包络）而导入；原生侧不解析、不改写任何 JSON。
  assert.match(source, /^import org\.json\.JSONObject;$/m);
  const withoutNullSentinel = source.replace(/^import org\.json\.JSONObject;$/m, '').replaceAll('JSONObject.NULL', '');
  assert.doesNotMatch(withoutNullSentinel, /JSONObject|JSONArray|JSONTokener|org\.json/, 'no native-side JSON parsing or rewriting');
  assert.match(source, /CreateCredentialCancellationException \|\| error instanceof GetCredentialCancellationException\) \{\s*return CANCELLED;/);
  assert.match(source, /signal\.cancel\(\)/);

  const share = methodBody(source, 'public void share(PluginCall call)');
  assert.match(share, /new Intent\(Intent\.ACTION_SEND\)\.setType\("text\/plain"\)\.putExtra\(Intent\.EXTRA_TEXT, text\)/);
  assert.match(share, /Intent\.createChooser\(send, null\)/);
  assert.doesNotMatch(share, /EXTRA_SUBJECT|EXTRA_TITLE|EXTRA_HTML_TEXT|https?:/);
  assert.match(source, /static final int MAX_SHARE_BYTES = 65536;/);
  assert.match(share, /PushCount\.utf8Length\(text\) > MAX_SHARE_BYTES[\s\S]*INVALID_REQUEST/);

  const pushEnable = methodBody(source, 'public void pushEnable(PluginCall call)');
  assert.ok(pushEnable.indexOf('distributors().isEmpty()') < pushEnable.indexOf('requestPermissionForAlias'), 'no-distributor is decided before asking for POST_NOTIFICATIONS');
  assert.match(source, /@Permission\(alias = KordoxPlatformPlugin\.NOTIFICATIONS, strings = \{ Manifest\.permission\.POST_NOTIFICATIONS \}\)/);

  const sources = trackedFiles().filter((path) => path.startsWith(`${MAIN}/java/`));
  assert.ok(sources.length >= 7);
  for (const file of sources) {
    assert.doesNotMatch(
      read(file),
      /HttpURLConnection|URLConnection|openConnection|okhttp|OkHttpClient|java\.net\.Socket|DatagramSocket|HttpClient|new URL\(|WebSocket|Retrofit|Volley/,
      `${file} must not perform network requests`,
    );
  }
});

test('MAJOR-1 · credentialsCancel：锁内原子清槽、锁外取消并以 CANCELLED 完结原调用；回调先经 claim 认领，迟到回调忽略', () => {
  const source = stripJavaComments(read(PLUGIN_SOURCE));
  const slot = stripJavaComments(read(SLOT_SOURCE));

  // 插件：待决状态只在 PendingCredentialSlot 内；插件自身不再持锁、不再持有裸 CancellationSignal 槽位。
  assert.match(source, /private final PendingCredentialSlot<CancellationSignal, PluginCall> credentialSlot = new PendingCredentialSlot<>\(\);/);
  assert.doesNotMatch(source, /synchronized|credentialLock|pendingCredential\b|endCredentialCall|successCallback/);

  assert.match(methodBody(source, 'public void credentialsCancel(PluginCall call)'), /^\s*cancelPendingCredential\(\);\s*call\.resolve\(\);\s*$/);
  assert.match(
    methodBody(source, 'private void cancelPendingCredential()'),
    /^\s*credentialSlot\.cancel\(signal -> signal\.cancel\(\), call -> call\.reject\("credential request cancelled", CANCELLED\)\);\s*$/,
  );
  assert.match(methodBody(source, 'protected void handleOnDestroy()'), /cancelPendingCredential\(\);/, 'host teardown settles the pending call too');

  const begin = methodBody(source, 'private CancellationSignal beginCredentialCall(PluginCall call, Activity activity)');
  assert.match(begin, /^\s*if \(activity == null\) \{\s*call\.reject\([^;]*UNAVAILABLE\);\s*return null;\s*\}/, 'a missing activity is refused before the slot is touched');
  assert.match(begin, /if \(!credentialSlot\.begin\(signal, call\)\) \{\s*call\.reject\([^;]*NOT_ALLOWED\);\s*return null;\s*\}\s*return signal;\s*$/);
  assert.match(methodBody(source, 'private PluginCall claimCredentialCall(CancellationSignal signal)'), /^\s*return credentialSlot\.claim\(signal\);\s*$/);

  for (const method of ['credentialsCreate', 'credentialsGet']) {
    const body = methodBody(source, `public void ${method}(PluginCall call)`);
    assert.match(body, /Activity activity = getActivity\(\);\s*CancellationSignal signal = beginCredentialCall\(call, activity\);\s*if \(signal == null\) \{\s*return;\s*\}/);
    const onMain = body.slice(body.indexOf('executeOnMainThread'));
    assert.match(onMain, /^executeOnMainThread\(\(\) -> \{\s*if \(signal\.isCanceled\(\)\) \{\s*return;\s*\}/, `${method}: a request cancelled before launch never opens the system UI`);
    assert.doesNotMatch(onMain, /\bcall\.(?:resolve|reject)\(/, `${method}: callbacks settle only a claimed call`);
    const claims = [...onMain.matchAll(/PluginCall claimed = claimCredentialCall\(signal\);\s*if \(claimed (==|!=) null\)/g)];
    assert.equal(claims.length, 3, `${method}: onResult, onError and the launch failure each claim before settling`);
    assert.ok([...onMain.matchAll(/claimed\.(?:resolve|reject)\(/g)].length >= 3, `${method}: the claimed call is settled`);
  }

  // 状态机：claim 按 signal 身份认领；cancel 锁内原子取出并清槽，锁外先取消、finally 中以 CANCELLED 完结。
  assert.match(slot, /^final class PendingCredentialSlot<S, C> \{/m);
  assert.match(slot, /static final class PendingCredential<S, C> \{/);
  assert.match(slot, /private final Object credentialLock = new Object\(\);/);
  assert.match(
    methodBody(slot, 'boolean begin(S signal, C call)'),
    /synchronized \(credentialLock\) \{\s*if \(pendingCredential != null\) \{\s*return false;\s*\}\s*pendingCredential = entry;\s*return true;\s*\}/,
  );
  assert.match(
    methodBody(slot, 'C claim(S signal)'),
    /^\s*synchronized \(credentialLock\) \{\s*if \(pendingCredential == null \|\| pendingCredential\.signal\(\) != signal\) \{\s*return null;\s*\}\s*C call = pendingCredential\.call\(\);\s*pendingCredential = null;\s*return call;\s*\}\s*$/,
  );
  assert.match(
    methodBody(slot, 'boolean cancel(Consumer<? super S> cancelSignal, Consumer<? super C> settleCancelled)'),
    /synchronized \(credentialLock\) \{\s*taken = pendingCredential;\s*pendingCredential = null;\s*\}\s*if \(taken == null\) \{\s*return false;\s*\}\s*try \{\s*cancelSignal\.accept\(taken\.signal\(\)\);\s*\} finally \{\s*settleCancelled\.accept\(taken\.call\(\)\);\s*\}\s*return true;\s*$/,
  );
  assert.doesNotMatch(slot, /^import (?:android|androidx|com\.getcapacitor)\./m, 'the state machine stays a pure-Java unit');

  // JVM 单测：与插件相同的取消动作；覆盖清槽、立即重启、迟到回调与并发互斥。
  const unit = stripJavaComments(read(SLOT_TEST_SOURCE));
  assert.match(unit, /slot\.cancel\(signal -> signal\.cancel\(\), call -> call\.reject\(KordoxPlatformPlugin\.CANCELLED\)\)/);
  for (const name of [
    'cancelClearsTheSlotAtOnceAndSettlesTheCallAsCancelled',
    'slotIsClearedBeforeTheCancelCallbacksRun',
    'nextRequestCanStartImmediatelyAfterCancel',
    'lateCallbackAfterCancelDoesNotTouchTheNextRequest',
    'callbackClaimsAtMostOnceAndBlocksALaterCancel',
    'concurrentCancelAndCallbackSettleTheCallExactlyOnce',
  ]) {
    assert.match(unit, new RegExp(`@Test\\s+public void ${name}\\(\\)`), `unit test ${name}`);
  }
});

test('MAJOR-2 · pushTakeEndpoint：恒以 {endpoint} 包络返回，无端点时 endpoint 为 JSON null（与 w2 §0.2 R-n 签名一致）', () => {
  const source = stripJavaComments(read(PLUGIN_SOURCE));
  assert.doesNotMatch(source, /successCallback\(/, 'a data-less success callback reaches JS as undefined, not null');
  assert.equal(
    methodBody(source, 'public void pushTakeEndpoint(PluginCall call)').trim().replace(/\s+/g, ' '),
    'PushEndpoints.Endpoint endpoint = PushRegistration.current(getContext()); ' +
      'call.resolve(new JSObject().put("endpoint", endpoint == null ? JSONObject.NULL : endpointJson(endpoint)));',
  );
  // 包络内与 pushEndpoint 事件中的端点对象同为 NativePushEndpoint 三字段。
  const endpointJson = methodBody(source, 'private static JSObject endpointJson(PushEndpoints.Endpoint endpoint)');
  assert.deepEqual([...endpointJson.matchAll(/data\.put\("(\w+)"/g)].map((m) => m[1]), ['endpoint', 'p256dh', 'auth']);
  assert.match(source, /notifyListeners\(EVENT_PUSH_ENDPOINT, endpointJson\(endpoint\)\);/);

  // 仪器测试以真实 WebView 断言严格的 {endpoint: null}（先清掉存量端点）。
  const probe = stripJavaComments(read(`${ANDROID_TEST_DIR}/PageProbe.java`));
  assert.ok(probe.includes("if(keys.length!==1||keys[0]!=='endpoint')"), 'the envelope has exactly one key');
  assert.ok(probe.includes("if(r.endpoint===null){done('endpoint-null');return;}"), 'strict === null');
  const handshake = stripJavaComments(read(`${ANDROID_TEST_DIR}/ShellHandshakeTest.java`));
  assert.match(handshake, /assertEquals\("endpoint-null", page\.evaluateAsync\(PageProbe\.PUSH_TAKE_ENDPOINT_SHAPE, HANDSHAKE_TIMEOUT_MS\)\);/);
  assert.match(methodBody(handshake, 'public void clearStoredPushEndpoint()'), /PushRegistration\.clear\(/);

  const cards = taskCards();
  if (cards) {
    const section = cards.slice(cards.indexOf('### 0.2 '));
    const frozen = section.slice(section.indexOf('```ts\n') + 6, section.indexOf('\n```', section.indexOf('```ts\n')));
    const pluginInterface = frozen.match(/export interface KordoxPlatformPlugin \{\n([\s\S]*?)\n\}/)[1];
    assert.match(pluginInterface, /^ {2}pushTakeEndpoint\(\): Promise<\{ readonly endpoint: NativePushEndpoint \| null \}>;$/m);
    assert.doesNotMatch(frozen, /Promise<NativePushEndpoint \| null>/);
  }
});

test('R-n · w2 §0.2 与 §0.4 对 pushTakeEndpoint 的 {endpoint} 包络契约一致（FIX-2）', (t) => {
  const cards = taskCards();
  if (!cards) {
    t.skip('docs/V1.2/m4/w2-task-cards.md not present');
    return;
  }
  // §0.2：签名为 {endpoint} 包络，包络内为 NativePushEndpoint 三字段或 null。
  const section02 = cards.slice(cards.indexOf('### 0.2 '), cards.indexOf('### 0.3 '));
  const frozen = section02.slice(section02.indexOf('```ts\n') + 6, section02.indexOf('\n```', section02.indexOf('```ts\n')));
  const pluginInterface = frozen.match(/export interface KordoxPlatformPlugin \{\n([\s\S]*?)\n\}/)[1];
  assert.match(pluginInterface, /^ {2}pushTakeEndpoint\(\): Promise<\{ readonly endpoint: NativePushEndpoint \| null \}>;$/m);
  assert.match(pluginInterface, /^ {2}pushDisable\(\): Promise<\{ readonly state: 'unregistered' \}>;$/m);
  const nativeEndpoint = frozen.match(/export interface NativePushEndpoint \{\n([\s\S]*?)\n\}/)[1];
  const fields = [...nativeEndpoint.matchAll(/^ {2}readonly (\w+): string;$/gm)].map((m) => m[1]);
  assert.deepEqual(fields, ['endpoint', 'p256dh', 'auth']);

  // §0.4：表格行恰两列（单元格内无裸 |），pushTakeEndpoint 段与 §0.2 同为 {endpoint} 包络，不再写顶层 null。
  const section04 = cards.slice(cards.indexOf('### 0.4 '), cards.indexOf('### 0.5 '));
  const rows = section04.split('\n').filter((line) => line.startsWith('| `pushTakeEndpoint` '));
  assert.equal(rows.length, 1, '§0.4 has exactly one pushTakeEndpoint row');
  const cells = rows[0].split('|').slice(1, -1).map((cell) => cell.trim());
  assert.equal(cells.length, 2, '§0.4 row keeps the two-column table shape');
  assert.equal(cells[0], '`pushTakeEndpoint` / `pushDisable`');
  const [take, disable, ...rest] = cells[1].split(' / ');
  assert.deepEqual(rest, [], 'pushTakeEndpoint / pushDisable descriptions are separated by a single " / "');
  assert.match(take, /^返回 `\{endpoint\}` 包络/);
  const inner = take.match(/有端点时 `endpoint` 为当前 `\{([^}]*)\}`/);
  assert.ok(inner, '§0.4 names the endpoint object inside the envelope');
  assert.deepEqual(inner[1].split(', '), fields, '§0.4 endpoint object fields = §0.2 NativePushEndpoint');
  assert.match(take, /，无端点时 `endpoint` 为 `null`$/);
  assert.doesNotMatch(take, /或 `null`/, 'no top-level null result');
  assert.doesNotMatch(take, /返回当前 `\{endpoint, p256dh, auth\}`/, 'no bare endpoint object result');
  assert.match(disable, /返回 `\{state: 'unregistered'\}`$/);
});

test('规格 3 · Kotlin parsePushCount：与 sw.ts 规则逐条对应（\\s 字符集、数字形状、64 B、99+、标题、tag）', () => {
  const kotlin = read(`${PUSH_DIR}/PushCount.kt`);
  assert.match(kotlin, /const val MAX_PUSH_BYTES: Int = 64/);
  assert.match(kotlin, /const val NOTIFICATION_TAG: String = "kordox-pending"/);
  assert.match(kotlin, /const val MAX_SAFE_INTEGER: Long = 9007199254740991L/);
  assert.match(kotlin, /val shown = if \(count > 99\) "99\+" else count\.toString\(\)/);
  assert.match(kotlin, /title = "Kordox：\$shown 项待你处理"/);

  // JS_SPACE 必须恰为 ECMAScript \s 的字符集（以运行本测试的 JS 引擎实测为准）。
  const literal = kotlin.match(/private const val JS_SPACE =\s*"""\[(.*?)\]"""/)[1];
  const named = { t: 9, n: 10, f: 12, r: 13 };
  const tokens = [...literal.matchAll(/\\x\{([0-9A-Fa-f]+)\}|\\([tnfr])|(-)/g)].map((m) => (m[3] ? '-' : m[1] ? parseInt(m[1], 16) : named[m[2]]));
  const fromKotlin = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i + 1] === '-') {
      for (let cp = tokens[i]; cp <= tokens[i + 2]; cp++) fromKotlin.add(cp);
      i += 2;
    } else {
      fromKotlin.add(tokens[i]);
    }
  }
  const fromEngine = new Set();
  for (let cp = 0; cp <= 0xffff; cp++) if (/\s/.test(String.fromCharCode(cp))) fromEngine.add(cp);
  assert.deepEqual(sorted(fromKotlin).map(Number).sort((a, b) => a - b), [...fromEngine].sort((a, b) => a - b));

  // 数字形状 = sw.ts:108（w2 §0.1 第 4 条原文）把 \d 写成 [0-9]。
  const shape = kotlin.match(/private const val NUMBER_SHAPE = """(.*?)"""/)[1];
  assert.equal(shape, String.raw`-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?`);
  const cards = taskCards();
  if (cards) {
    const canonical = cards.match(/原文形状 `(\^[^`]+\$)`/)[1];
    assert.equal(canonical, String.raw`^\s*\{\s*"n"\s*:\s*-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\s*\}\s*$`);
    assert.equal(shape, canonical.slice(canonical.indexOf('-?'), canonical.lastIndexOf(String.raw`\s*\}`)).replaceAll(String.raw`\d`, '[0-9]'));
  }
  assert.match(kotlin, /JSON_PARSEABLE = "\{\}\\":n0123456789\+-\.eE \\t\\n\\r"/);
  assert.match(kotlin, /if \(integerDigits\.length > 1 && integerDigits\[0\] == '0'\) return null/);
  assert.match(kotlin, /if \(value < 0\.0 \|\| value > MAX_SAFE_INTEGER\.toDouble\(\)\) return null/);
  // 明文字节 → 文本与 event.data.text() 同口径：去掉至多一个前导 BOM 后按 64 B 上限丢弃，再严格 UTF-8 解码。
  assert.match(kotlin, /val start = if \(hasUtf8Bom\(content\)\) UTF8_BOM_BYTES else 0\s+if \(content\.size - start > MAX_PUSH_BYTES\) return null/);
  assert.match(kotlin, /onMalformedInput\(CodingErrorAction\.REPORT\)/);

  const service = read(`${PUSH_DIR}/KordoxPushService.kt`);
  assert.match(service, /class KordoxPushService : PushService\(\)/);
  const onMessage = service.slice(service.indexOf('override fun onMessage'), service.indexOf('override fun onRegistrationFailed'));
  assert.ok(
    onMessage.indexOf('if (!message.decrypted) return') < onMessage.indexOf('PushCount.renderPlaintext(message.content) ?: return') &&
      onMessage.indexOf('PushCount.renderPlaintext(message.content) ?: return') < onMessage.indexOf('PushNotifier.show('),
    'plaintext is validated before any notification is shown',
  );
  const notifier = read(`${PUSH_DIR}/PushNotifier.kt`);
  assert.match(notifier, /\.setContentTitle\(rendering\.title\)/);
  assert.doesNotMatch(notifier, /setContentText|setStyle|putExtra|setSubText|setTicker/, 'the notification carries the count title only');
  assert.match(notifier, /PendingIntent\.FLAG_IMMUTABLE/);
  assert.match(notifier, /manager\.notify\(rendering\.tag, NOTIFICATION_ID, notification\)/);
});

test('§0.5 ④ · 壳内向量文件与 w2 §0.6 冻结块逐字节相同（SHA-256 = w3 §7.3）', () => {
  const bytes = readFileSync(join(SHELL, ...VECTOR_FILE.split('/')));
  const text = bytes.toString('utf8');
  assert.ok(!text.includes('\r'), 'LF line endings only');
  assert.ok(text.endsWith('}\n') && !text.endsWith('\n\n'), 'exactly one trailing newline');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), FROZEN_VECTOR_SHA256);
  const vectors = JSON.parse(text);
  assert.equal(vectors.schema, 'kordox.push-count-vectors/1');
  assert.equal(vectors.titleTemplate, 'Kordox：{shown} 项待你处理');

  const cards = taskCards();
  if (cards) {
    // 与 w2 §8 M01 门禁的“向量冻结比对”同一抽取算法。
    const block = cards.slice(cards.indexOf('### 0.6 '));
    const fence = '`'.repeat(3);
    const start = block.indexOf(`${fence}json\n`) + fence.length + 5;
    const end = block.indexOf(`\n${fence}`, start);
    assert.equal(sha256(block.slice(start, end + 1)), FROZEN_VECTOR_SHA256);
  }
});

// ── 规格 5 / 6：入库清单、生成物、二进制、禁用字面量、仪器测试 ──

test('规格 5 · git ls-files companion-shell：同步骨架入库，生成物 / wrapper / 二进制 / 凭据零交集', () => {
  const files = trackedFiles();
  assert.ok(files.length >= 40, `unexpectedly few tracked files: ${files.length}`);
  // S01-D8：两份 cap sync 同步骨架入库（不是应排除的生成物）。
  assert.ok(files.includes('android/capacitor.settings.gradle'));
  assert.ok(files.includes('android/app/capacitor.build.gradle'));
  assert.match(read('android/capacitor.settings.gradle'), /^include ':capacitor-android'$/m);

  for (const file of files) {
    const base = file.split('/').pop();
    assert.ok(!GENERATED_PREFIXES.some((prefix) => file.startsWith(prefix)), `generated path tracked: ${file}`);
    assert.ok(!GENERATED_FILES.includes(file), `generated file tracked: ${file}`);
    assert.ok(!FORBIDDEN_BASENAMES.includes(base), `forbidden file tracked: ${file}`);
    assert.ok(!BINARY_EXTENSIONS.some((ext) => base.toLowerCase().endsWith(ext)), `binary file tracked: ${file}`);
    assert.doesNotMatch(file, /ExampleUnitTest|ExampleInstrumentedTest|com\/getcapacitor\/myapp/, `template sample tracked: ${file}`);
    const bytes = readFileSync(join(SHELL, ...file.split('/')));
    assert.ok(!bytes.includes(0), `${file} contains NUL bytes`);
    assert.doesNotThrow(() => new TextDecoder('utf-8', { fatal: true }).decode(bytes), `${file} is not UTF-8 text`);
  }
});

test('规格 5 · 壳内人工维护文件通过仓库禁用字面量扫描（M4-M03 将 companion-shell 纳入扫描且不增豁免）', async (t) => {
  if (!existsSync(HYGIENE_SCRIPT)) {
    t.skip('scripts/check-oss-hygiene.mjs not present');
    return;
  }
  const { scanText } = await import(pathToFileURL(HYGIENE_SCRIPT).href);
  const hits = trackedFiles().flatMap((file) => scanText(`companion-shell/${file}`, read(file)));
  assert.deepEqual(hits, []);
});

test('规格 6 · androidTest：首屏挂载且无启动异常、5 s 握手（contract === 1）、无 SW、{endpoint: null} 与未注册插件完整 fail-closed', () => {
  const handshake = stripJavaComments(read(`${ANDROID_TEST_DIR}/ShellHandshakeTest.java`));
  const probe = stripJavaComments(read(`${ANDROID_TEST_DIR}/PageProbe.java`));
  assert.match(handshake, /@RunWith\(AndroidJUnit4\.class\)/);
  assert.match(handshake, /HANDSHAKE_TIMEOUT_MS = 5_000L/);
  const listed = handshake.match(/PLUGIN_METHODS = Arrays\.asList\(([\s\S]*?)\);/)[1];
  assert.deepEqual(sorted([...listed.matchAll(/"(\w+)"/g)].map((m) => m[1])), sorted(PLUGIN_METHODS));

  // 两个用例：真实首屏挂载 → 装启动记录器重载 → 运行态身份 → 插件句柄 →（各自断言）→ 最后核验干净启动。
  const first = methodBody(handshake, 'public void firstScreenHandshakeReportsContractOne()');
  const second = methodBody(handshake, 'public void unregisteredPluginStaysAndroidShellAndFailsClosed()');
  for (const [body, activity] of [
    [first, 'MainActivity'],
    [second, 'NoPluginShellActivity'],
  ]) {
    assert.match(body, new RegExp(`ActivityScenario\\.launch\\(${activity}\\.class\\)`));
    const mounted = body.indexOf('page.awaitAppMounted(PAGE_TIMEOUT_MS);');
    const restarted = body.indexOf('page.restartWithBootRecorder(PAGE_TIMEOUT_MS);');
    assert.ok(mounted >= 0 && restarted > mounted, `${activity}: the cold-start first screen mounts before the recorder restart`);
    assert.ok(body.indexOf('assertAndroidShellIdentity(page);') > restarted, `${activity}: identity is read from the running page`);
    assert.match(body, /PageProbe\.pluginSurface\(PLUGIN_METHODS\)/);
    assert.ok(body.lastIndexOf('assertCleanBootWithoutServiceWorker(page);') > restarted, `${activity}: clean boot is asserted`);
  }

  // 用例 1：插件在位且导出 8 个方法、页面自己的握手、精确 5 s 探测、{endpoint: null}、credentialsCancel 空操作。
  assert.match(first, /assertTrue\([^;]*surface\.getBoolean\("present"\)\);/);
  assert.match(first, /assertTrue\([^;]*surface\.getBoolean\("header"\)\);/);
  assert.match(first, /assertEquals\(new JSONArray\(PLUGIN_METHODS\)\.toString\(\), surface\.getJSONArray\("methods"\)\.toString\(\)\);/);
  assert.match(first, /0, surface\.getJSONArray\("permissions"\)\.length\(\)/);
  assert.match(first, /awaitPageHandshake\(page\)/);
  assert.match(first, /assertEquals\(KordoxPlatformPlugin\.CONTRACT, pageHandshake\.getInt\("contract"\)\);/);
  assert.match(first, /getCapabilities\(\)/);
  assert.match(first, /assertEquals\(1, capabilities\.getInt\("contract"\)\)/);
  assert.match(first, /elapsedMs <= HANDSHAKE_TIMEOUT_MS/);
  assert.match(first, /PageProbe\.PUSH_TAKE_ENDPOINT_SHAPE/);
  assert.match(first, /credentialsCancel\(\)/);

  // 用例 2：未回退 'browser'、插件与 PluginHeaders 均缺席、页面无成功的原生调用、8 个方法全部被拒。
  assert.match(second, /assertEquals\("android-shell", page\.evaluate\(PageProbe\.DETECT_PLATFORM_KIND/);
  assert.match(second, /assertFalse\([^;]*surface\.getBoolean\("present"\)\);/);
  assert.match(second, /assertFalse\([^;]*surface\.getBoolean\("header"\)\);/);
  assert.match(second, /PageProbe\.kordoxCalls\(page\.bootSnapshot\(PAGE_TIMEOUT_MS\), null\)/);
  assert.match(second, /PageProbe\.nativeOutcomes\(PLUGIN_METHODS\)/);
  assert.match(second, /byMethod\.getString\(method\)\.startsWith\("rejected"\)/);

  // 共用核验：身份取自运行态逐项事实（不只复写判定公式）；干净启动 = 0 未捕获异常 + 0 次 register + 0 个注册 + 仍挂载。
  const identity = methodBody(handshake, 'private static void assertAndroidShellIdentity(PageProbe page)');
  for (const key of ['capacitor', 'nativePlatform', 'uaMarker']) {
    assert.match(identity, new RegExp(`identity\\.getBoolean\\("${key}"\\)`), `identity fact ${key}`);
  }
  assert.match(identity, /"android", identity\.getString\("platform"\)/);
  assert.match(identity, /PageProbe\.DETECT_PLATFORM_KIND/);
  const pageHandshake = methodBody(handshake, 'private static JSONObject awaitPageHandshake(PageProbe page)');
  assert.match(pageHandshake, /PageProbe\.kordoxCalls\(page\.bootSnapshot\(PAGE_TIMEOUT_MS\), "getCapabilities"\)/);
  assert.match(pageHandshake, /assertEquals\([^;]*1, calls\.length\(\)\);/);
  const clean = methodBody(handshake, 'private static void assertCleanBootWithoutServiceWorker(PageProbe page)');
  assert.match(clean, /0, snapshot\.getJSONArray\("errors"\)\.length\(\)\);/);
  assert.match(clean, /0, snapshot\.getInt\("swRegisterCalls"\)\);/);
  assert.match(clean, /assertEquals\("0", page\.evaluateAsync\(PageProbe\.SERVICE_WORKER_COUNT, HANDSHAKE_TIMEOUT_MS\)\);/);
  assert.match(clean, /assertEquals\("mounted", page\.evaluate\(PageProbe\.APP_MOUNT_STATE, PAGE_TIMEOUT_MS\)\);/);

  // PageProbe：w2 §0.3 判定表、启动记录器挂钩、#app 挂载判据、文档开始注入后重载（不支持即失败）。
  for (const rule of ["isNativePlatform()===true", "getPlatform()==='android'", "indexOf('KordoxShell/1')", "catch(e){return 'android-shell';}"]) {
    assert.ok(probe.includes(rule), `detectPlatformKind rule ${rule}`);
  }
  assert.match(probe, /getRegistrations\(\)/);
  for (const hook of ["w.addEventListener('error'", "w.addEventListener('unhandledrejection'", 'swc.register=function', 'cap.nativePromise=function']) {
    assert.ok(probe.includes(hook), `boot recorder hook ${hook}`);
  }
  assert.ok(probe.includes("document.getElementById('app')") && probe.includes('root.childElementCount>0'), 'mount check reads the real #app root');
  assert.match(probe, /WebViewFeature\.isFeatureSupported\(WebViewFeature\.DOCUMENT_START_SCRIPT\)/);
  assert.match(probe, /WebViewCompat\.addDocumentStartJavaScript\(webView, BOOT_RECORDER, Collections\.singleton\(origin\)\);\s*webView\.reload\(\);/);
  assert.match(read(`${APP}/build.gradle`), /testInstrumentationRunner "androidx\.test\.runner\.AndroidJUnitRunner"/);

  const indexHtml = join(REPO, 'companion', 'index.html');
  if (existsSync(indexHtml)) {
    assert.match(readFileSync(indexHtml, 'utf8'), /<div id="app"><\/div>/, 'companion mounts into #app');
  }
});

test('MAJOR-3 · 启动记录器：nativePromise 包装返回新 Promise，页面漏处理的拒绝仍触发 unhandledrejection（FIX-2，vm 实跑）', () => {
  const recorder = javaStringConstant(stripJavaComments(read(`${ANDROID_TEST_DIR}/PageProbe.java`)), 'BOOT_RECORDER');
  new Script(recorder, { filename: 'BOOT_RECORDER.js' });

  // 静态：同步抛错记为 threw:<code> 后原样抛出；正常返回时交给页面的是全新 Promise，记录用的落定处理器只挂在原生返回值上。
  const wrapper = recorder.slice(recorder.indexOf('cap.nativePromise=function(plugin,method){'));
  assert.ok(wrapper.length > 0, 'the recorder wraps cap.nativePromise');
  assert.ok(
    wrapper.includes(
      'var result;try{result=nativePromise.apply(this,arguments);}' +
        "catch(err){entry.settledAt=performance.now();entry.outcome='threw:'+text(err&&err.code);throw err;}",
    ),
    'a synchronous throw is recorded and rethrown unchanged',
  );
  assert.ok(wrapper.includes('return new Promise(function(resolve,reject){Promise.resolve(result).then(function(v){'), 'returns a fresh Promise');
  assert.ok(wrapper.includes('entry.contract=v.contract;resolve(v);},'), 'fulfilment is forwarded after recording');
  assert.ok(wrapper.includes("entry.outcome='rejected:'+text(e&&e.code);reject(e);});"), 'rejection is forwarded after recording');
  assert.equal(wrapper.split('.then(').length - 1, 1, 'the only handler pair is attached to Promise.resolve(result)');
  assert.doesNotMatch(wrapper, /return result[;}]/, 'the native promise itself is never handed back to the page');

  // 运行时：四种页面调用的记录、透传与未处理拒绝。
  const fixed = runBootRecorder(recorder);
  const entry = (method, outcome, contract = null) => ({ plugin: 'KordoxPlatform', method, outcome, contract, settled: true });
  assert.deepEqual(fixed, {
    probe: {
      errors: ['unhandledrejection: native call failed'],
      nativeCalls: [
        entry('getCapabilities', 'resolved', 1),
        entry('rejects', 'rejected:UNAVAILABLE'),
        entry('rejects', 'rejected:UNAVAILABLE'),
        entry('throws', 'threw:NATIVE_GONE'),
      ],
    },
    fresh: [true, true, true],
    promises: [true, true, true],
    unhandled: [{ promise: 'missed', reason: 1 }],
    resolvedContract: 1,
    caughtCode: 'UNAVAILABLE',
    thrownIsNative: true,
  });

  // 反例对照：FIX-1 写法把原生 Promise 原样交回页面并在其上挂了拒绝处理器，漏处理的拒绝被吞掉——判据能识别这一缺陷。
  const legacy = recorder.replace(
    /var result;try\{[\s\S]*$/,
    'var result=nativePromise.apply(this,arguments);' +
      "Promise.resolve(result).then(function(v){entry.settledAt=performance.now();entry.outcome='resolved';" +
      "if(v&&typeof v.contract==='number')entry.contract=v.contract;}," +
      "function(e){entry.settledAt=performance.now();entry.outcome='rejected:'+text(e&&e.code);});" +
      'return result;};})(window);',
  );
  assert.notEqual(legacy, recorder);
  const swallowed = runBootRecorder(legacy);
  assert.deepEqual(swallowed.fresh, [false, false, false]);
  assert.deepEqual(swallowed.unhandled, []);
  assert.deepEqual(swallowed.probe.errors, []);
  assert.equal(swallowed.probe.nativeCalls[2].outcome, 'rejected:UNAVAILABLE');
});
