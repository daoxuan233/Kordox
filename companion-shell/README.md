# companion-shell · Kordox 手机端 Android 壳

Capacitor 8.7.1 壳，把 `companion/` 的构建产物（`target/companion-dist`）原样装进 Android 应用，并经 `KordoxPlatform`
原生插件提供 WebAuthn 路径 B、UnifiedPush 推送与系统分享。本文只写构建与签名步骤；任何口令、密钥或签名文件都不得写入仓库。

## 工具链（版本全部写死）

| 项 | 版本 |
|---|---|
| Node / npm | Node 24.18.0 |
| JDK | 21 |
| Gradle | 8.14.3（仓库不含 wrapper 脚本与 jar，直接用 `gradle`） |
| Android SDK | `platforms;android-36`、`build-tools;36.0.0`、`platform-tools`（不需要 NDK） |

## 构建环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `KORDOX_ANDROID_APP_ID` | 是 | 应用 ID（如 `org.example.kordox`），`capacitor.config.ts` 与 `app/build.gradle` 缺失即失败 |
| `VITE_COMPANION_RP_ID` | 是 | WebAuthn `rpId`（裸域名）；同一个值同时用于 companion 构建与壳的 `server.hostname` |
| `KORDOX_ANDROID_BUILD_NUMBER` | 否 | 0–99，计入 `versionCode`，缺省 0 |

`versionName` 取自本目录 `package.json` 的 `version`；`versionCode = major×1000000 + minor×10000 + patch×100 + build`。

## 调试包

```sh
export KORDOX_ANDROID_APP_ID=org.example.kordox
export VITE_COMPANION_RP_ID=companion.example.org

npm --prefix companion ci
npm --prefix companion run build          # 产出 target/companion-dist

npm --prefix companion-shell ci
(cd companion-shell && npx cap sync android)

gradle -p companion-shell/android :app:assembleDebug
```

`cap sync android` 只改写被忽略的生成物；同步后 `git status --porcelain -- companion-shell` 应为空
（`android/capacitor.settings.gradle` 与 `android/app/capacitor.build.gradle` 是入库的同步骨架）。

## 发布包与签名

发布签名只经环境变量读取（`app/build.gradle` 使用 `providers.environmentVariable(...)`）；未提供时 `assembleRelease`
产出未签名包。密钥库放在仓库之外（CI 中由机密解码到临时目录）：

| 变量 | 说明 |
|---|---|
| `KORDOX_ANDROID_KEYSTORE_FILE` | 密钥库文件的绝对路径 |
| `KORDOX_ANDROID_KEYSTORE_PASSWORD` | 密钥库口令 |
| `KORDOX_ANDROID_KEY_ALIAS` | 密钥别名 |
| `KORDOX_ANDROID_KEY_PASSWORD` | 密钥口令 |

```sh
gradle -p companion-shell/android :app:assembleRelease
"$ANDROID_HOME/build-tools/36.0.0/apksigner" verify --print-certs \
  companion-shell/android/app/build/outputs/apk/release/app-release.apk
```

把 “Signer #1 certificate SHA-256 digest” 转写为大写、冒号分隔后，登记到
`https://<rpId>/.well-known/assetlinks.json` 的 `sha256_cert_fingerprints`（关系只需 `delegate_permission/common.get_login_creds`）。
调试签名证书不得登记。

## 测试

```sh
node --test companion-shell/tests/                              # 静态契约自测（无需 Android SDK）
gradle -p companion-shell/android :app:testDebugUnitTest        # 推送计数共享向量、RFC 8291 附录 A
gradle -p companion-shell/android :app:connectedDebugAndroidTest   # 首屏握手与未注册插件 fail-closed（需模拟器）
```
