/**
 * Composer 底栏（FE-05 · prototype `.composer-foot`）：
 *   左：「文件」按钮（在光标处插入 `@` 打开引用弹层）+ UTF-8 字节计量（当前 / maxPromptBytes，阈值变色；
 *       V1.1 M0：只在超过上限的 70% 或接近 / 超出上限时显示，平时不占位）；
 *   右：目标指示 / 调试直连选择器（由 Composer 传入）+ 主按钮。
 *
 * 主按钮两态：
 *   - 发送（Enter）：空内容、超限、目标不可用、发送中时禁用；
 *   - 停止运行：当前会话存在运行中的 span（或刚发出请求、span 尚未到达）时出现；
 *     已发出停止请求后进入「停止中」并禁用，防止连击。远端 span 的二次确认由 Composer 呈现。
 */

import type { ReactNode } from 'react';
import { ArrowUp, AtSign, LoaderCircle, Square } from 'lucide-react';
import { Icon } from '../Icon';
import { formatKiB, formatPromptBytes, type PromptLimitLevel } from '../../state/composer';

export type ComposerAction =
  | { kind: 'send'; disabled: boolean; busy: boolean; title: string; onClick: () => void }
  | { kind: 'stop'; busy: boolean; remote: boolean; title: string; onClick: () => void };

export interface ComposerFooterProps {
  canEdit: boolean;
  atOpen: boolean;
  onInsertAt: () => void;
  bytes: number;
  maxBytes: number;
  level: PromptLimitLevel;
  target: ReactNode;
  action: ComposerAction;
}

const METER_HINT: Readonly<Record<PromptLimitLevel, string>> = {
  ok: '本轮消息的大小（含 @引用 清单；历史上文会自动裁剪）',
  'arg-near': '接近中控按参数方式接收消息时的 24 KiB 上限（默认方式不受此限）',
  'arg-over': '超过中控按参数方式接收消息时的 24 KiB 上限（默认方式不受此限）',
  near: '接近单轮消息上限',
  over: '超过单轮消息上限：已拦截发送',
};

/** V1.1 M0 · L1 披露：字节计量只在用量超过上限的 70% 或接近 / 超出上限时显示。 */
export const METER_VISIBLE_RATIO = 0.7;

export function shouldShowMeter(bytes: number, maxBytes: number, level: PromptLimitLevel): boolean {
  if (level !== 'ok') return true;
  return maxBytes > 0 && bytes >= maxBytes * METER_VISIBLE_RATIO;
}

export function ComposerFooter({ canEdit, atOpen, onInsertAt, bytes, maxBytes, level, target, action }: ComposerFooterProps) {
  const showMeter = shouldShowMeter(bytes, maxBytes, level);
  return (
    <div className="composer-foot cmp-foot">
      <div className="cf-left">
        <button
          type="button"
          className={`dock-btn${atOpen ? ' lit' : ''}`}
          disabled={!canEdit}
          title="@文件：引用项目文件作为上下文（只传相对路径，不内联内容）"
          aria-label="插入 @ 引用项目文件"
          onMouseDown={(event) => event.preventDefault()}
          onClick={onInsertAt}
        >
          <Icon icon={AtSign} size="sm" />
          <span className="cmp-dock-label">文件</span>
        </button>
        {showMeter && (
          <span
            className={`cmp-meter is-${level}`}
            data-testid="composer-meter"
            data-level={level}
            title={`${METER_HINT[level]}：${bytes.toLocaleString('en-US')} / ${maxBytes.toLocaleString('en-US')} 字节`}
          >
            <span className="cmp-meter-now">{formatPromptBytes(bytes)}</span>
            <span className="cmp-meter-max"> / {formatKiB(maxBytes)}</span>
          </span>
        )}
      </div>
      <div className="cf-right">
        {target}
        {action.kind === 'send' ? (
          <button
            type="button"
            className={`send-btn${action.busy ? ' is-busy' : ''}`}
            disabled={action.disabled}
            aria-label="发送（Enter）"
            title={action.title}
            data-testid="composer-send"
            onClick={action.onClick}
          >
            <Icon icon={action.busy ? LoaderCircle : ArrowUp} size="sm" className={action.busy ? 'cmp-spin' : undefined} />
          </button>
        ) : (
          <button
            type="button"
            className={`send-btn is-stop${action.busy ? ' is-busy' : ''}`}
            disabled={action.busy}
            aria-label={action.busy ? '正在停止运行' : '停止运行'}
            title={action.title}
            data-testid="composer-stop"
            onClick={action.onClick}
          >
            <Icon icon={action.busy ? LoaderCircle : Square} size="sm" className={action.busy ? 'cmp-spin' : 'cmp-stop-glyph'} />
            <span className="cmp-stop-label">{action.busy ? '停止中' : '停止'}</span>
          </button>
        )}
      </div>
    </div>
  );
}
