/**
 * 对话空态（FE-04 · D-10 克制内联 SVG → M2-FE-06 接入 IMG-01 `chat-empty` 插画）。
 *
 * - idle：未选择会话。顶部插画带 = IMG-01 `chat-empty`（双端模型协作 → 中控调度台，`<Illustration>` 以 img 加载）
 *   + FE-04 的「中控单出口汇报」内联小图（JSX 内联 SVG，只用 currentColor 与 CSS 类着色，FA-01），两者并排构成
 *   「协作 → 单出口汇报」；其下由 MainStage 注入三步上手（含 `onboarding-strip` 插画）/ 快捷键（V1.1 M0：运行状态卡移入开发者面板）。
 * - fresh：已选会话但还没有轮次——同一条插画带居中显示，引导向中控下达第一条需求（Composer 由 FE-05 接管）。
 * - 两种形态都保留 `.chat-empty svg.empty-art`（FE-04 内联小图，M1 单测断言其存在），IMG-01 主图与之并存。
 * - 插画尺寸：`chat-empty` 320 × 200，显示宽 clamp(220px, 28vw, 320px)（feedback.css `.illus-chat-empty`），
 *   任何容器宽度下 max-width: 100% 不溢出。插画不含文字，文案全部在 HTML 中。
 */

import type { ReactNode } from 'react';
import { Illustration } from '../common/Illustration';

export function EmptyIllustration({ className, align = 'center' }: { className?: string; align?: 'start' | 'center' }) {
  return (
    <svg
      className={['empty-art', className ?? ''].filter(Boolean).join(' ')}
      viewBox="0 0 120 84"
      width="120"
      height="84"
      preserveAspectRatio={align === 'start' ? 'xMinYMid meet' : 'xMidYMid meet'}
      aria-hidden="true"
      focusable="false"
    >
      {/* 底卡：中控汇报 */}
      <rect className="ea-card" x="6" y="22" width="76" height="50" rx="7" />
      <rect className="ea-line" x="16" y="36" width="40" height="3.5" rx="1.75" />
      <rect className="ea-line dim" x="16" y="45" width="56" height="3.5" rx="1.75" />
      <rect className="ea-line dim" x="16" y="54" width="32" height="3.5" rx="1.75" />
      {/* 前卡：用户轮气泡 */}
      <rect className="ea-bubble" x="52" y="8" width="62" height="30" rx="7" />
      <rect className="ea-line ink" x="61" y="18" width="34" height="3.5" rx="1.75" />
      <rect className="ea-line ink dim" x="61" y="26" width="24" height="3.5" rx="1.75" />
      {/* 信号点 + 折叠的原始流 */}
      <circle className="ea-signal" cx="106" cy="16" r="3" />
      <path className="ea-stroke" d="M16 64h8M28 64h8M40 64h8" />
      <path className="ea-stroke" d="M90 52l6 6-6 6" />
    </svg>
  );
}

export interface ChatEmptyStateProps {
  variant: 'idle' | 'fresh';
  projectName?: string | null;
  children?: ReactNode;
}

/** 插画带：IMG-01 `chat-empty`（主图）+ FE-04 单出口汇报内联小图（并排，窄容器下换行居中）。 */
function ArtBand() {
  return (
    <div className="ce-art-band" data-illustration="chat-empty">
      <Illustration scene="chat-empty" className="ce-illus" />
      <EmptyIllustration className="ce-mark" />
    </div>
  );
}

export function ChatEmptyState({ variant, projectName, children }: ChatEmptyStateProps) {
  if (variant === 'idle') {
    return (
      <div className="chat-empty is-idle" data-empty="idle">
        <ArtBand />
        {children}
      </div>
    );
  }
  return (
    <div className="chat-empty is-fresh" data-empty="fresh">
      <ArtBand />
      <div className="ce-text">
        <h2>新会话 · 还没有轮次</h2>
        <p>
          {projectName ? `会话属于「${projectName}」。` : ''}
          在下方向中控下达第一条需求；Claude / Gemini / Codex 的原话会自动折叠归档，主对话只保留精炼汇报。
        </p>
        <ul className="ce-tips">
          <li>
            <code>@文件</code> 引用项目文件作为上下文（点击芯片可在右侧预览）
          </li>
          <li>会自动带上最近几轮已完成的对话作为上下文</li>
          <li>Claude 在远端 Mac 上运行，第一次回复可能稍慢</li>
        </ul>
      </div>
    </div>
  );
}
