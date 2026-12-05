/**
 * `<Illustration scene>`：IMG-01 双主题空态与引导插画（M2-FE-06 · m2-plan §3.6 · docs/V1.0/m2-img01-spec.md）。
 *
 * - 6 个场景 × dark / light 共 12 份 SVG，以 Vite `?url` 静态导入：构建时产出为独立文件（vite.config.ts 的
 *   assetsInlineLimit 对 .svg 返回 false，绝不内联为 data: URL），入口 JS 只多出 12 个短 URL 字符串（FA-13）。
 * - 主题：按 `useThemeState().resolved` 选择 `${scene}-${resolved}.svg`。首帧主题由 index.html 内联脚本确定，
 *   同名场景两套资产尺寸逐字节同构，切换主题只换 src，不发生重排（FA-04 / FA-05）。
 * - 安全边界（§3.6）：只渲染一个装饰性 img（alt="" + role="presentation"），资产以图片方式加载，
 *   不会执行脚本、也无法访问页面 DOM；本组件不使用任何 HTML 字符串注入、嵌入式文档或内联 SVG 拼接。
 * - 尺寸：width / height 属性取 viewBox 原始尺寸（浏览器据此预留宽高比，加载前后不跳动）；
 *   显示宽度由 feedback.css 的 `.illus-<scene>` 规则给出，统一 `max-width: 100%; height: auto`，任何容器宽度下不溢出。
 * - 文案一律在外层 HTML 中（插画不含文字，便于本地化与对比度测试）。
 */

import { useThemeState, type ResolvedTheme } from '../../lib/theme';
import boardEmptyDark from '../../assets/illustrations/board-empty-dark.svg?url';
import boardEmptyLight from '../../assets/illustrations/board-empty-light.svg?url';
import boardNoWaitingDark from '../../assets/illustrations/board-no-waiting-dark.svg?url';
import boardNoWaitingLight from '../../assets/illustrations/board-no-waiting-light.svg?url';
import bridgeOfflineDark from '../../assets/illustrations/bridge-offline-dark.svg?url';
import bridgeOfflineLight from '../../assets/illustrations/bridge-offline-light.svg?url';
import canvasIdleDark from '../../assets/illustrations/canvas-idle-dark.svg?url';
import canvasIdleLight from '../../assets/illustrations/canvas-idle-light.svg?url';
import chatEmptyDark from '../../assets/illustrations/chat-empty-dark.svg?url';
import chatEmptyLight from '../../assets/illustrations/chat-empty-light.svg?url';
import onboardingStripDark from '../../assets/illustrations/onboarding-strip-dark.svg?url';
import onboardingStripLight from '../../assets/illustrations/onboarding-strip-light.svg?url';

export const ILLUSTRATION_SCENES = [
  'chat-empty',
  'onboarding-strip',
  'board-empty',
  'board-no-waiting',
  'canvas-idle',
  'bridge-offline',
] as const;

export type IllustrationScene = (typeof ILLUSTRATION_SCENES)[number];

export interface IllustrationAsset {
  /** viewBox 宽（= SVG 根节点 width）。 */
  width: number;
  /** viewBox 高（= SVG 根节点 height）。 */
  height: number;
  src: Readonly<Record<ResolvedTheme, string>>;
}

/** 场景 → 资产（尺寸与 m2-img01-spec.md §4 一致）。 */
export const ILLUSTRATIONS: Readonly<Record<IllustrationScene, IllustrationAsset>> = {
  'chat-empty': { width: 320, height: 200, src: { dark: chatEmptyDark, light: chatEmptyLight } },
  'onboarding-strip': { width: 640, height: 160, src: { dark: onboardingStripDark, light: onboardingStripLight } },
  'board-empty': { width: 320, height: 200, src: { dark: boardEmptyDark, light: boardEmptyLight } },
  'board-no-waiting': { width: 320, height: 200, src: { dark: boardNoWaitingDark, light: boardNoWaitingLight } },
  'canvas-idle': { width: 320, height: 200, src: { dark: canvasIdleDark, light: canvasIdleLight } },
  'bridge-offline': { width: 320, height: 200, src: { dark: bridgeOfflineDark, light: bridgeOfflineLight } },
};

export interface IllustrationProps {
  scene: IllustrationScene;
  /** 追加到 `illus illus-<scene>` 之后的类名（宿主布局用）。 */
  className?: string;
}

export function Illustration({ scene, className }: IllustrationProps) {
  const { resolved } = useThemeState();
  const asset = ILLUSTRATIONS[scene];
  const classes = className ? `illus illus-${scene} ${className}` : `illus illus-${scene}`;
  return (
    <img
      className={classes}
      src={asset.src[resolved]}
      alt=""
      role="presentation"
      width={asset.width}
      height={asset.height}
      decoding="async"
      loading="lazy"
      draggable={false}
      data-illustration-scene={scene}
      data-illustration-theme={resolved}
    />
  );
}
