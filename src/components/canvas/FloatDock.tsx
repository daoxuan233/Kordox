/**
 * 底部悬浮控制岛（M2-FE-05 · §3.5 `.canvas-float-dock`；prototype 的「单步推进 / 运行脉冲演练」是演示功能，
 * M2 改为基于真实数据的回放）。
 *
 *   [跟随当前运行 | 回放上次编排]  (回放 k/n · 时刻 · 事件  [暂停/继续] [下一帧])  [恢复 Auto 托管] [定位待决策]  [−] [+] [适应画布]
 *
 * - 回放：帧来自 canvasModel.buildReplayFrames（只按 DB 步骤的真实时间顺序重演节点与连线高亮），回放期间是静态帧，
 *   不播放流光；自动推进由 JS 定时器驱动（不是 CSS 动画）。
 * - 恢复 Auto 托管：settings_update{ routeMode: 'auto', routePins: {} }（清空全部 pins）。
 * - 定位待决策：当前 run 存在 pending 决策时可用，切回对话视图并定位决策卡。
 * - 适应画布：清除平移与缩放（视口居中）。
 */

import { useState } from 'react';
import { Crosshair, History, Maximize2, Pause, Play, Radio, RotateCcw, SkipForward, ZoomIn, ZoomOut } from 'lucide-react';
import { Icon } from '../Icon';
import { defaultRoutePins, type OrchestrationRunView } from '../../ipc/types';
import { toast } from '../../state/toast';
import { useOrchComposerStore } from '../composer/orchComposerStore';
import { hasAnyPin, pendingDecision, type ReplayFrame } from './canvasModel';
import {
  ZOOM_IN_FACTOR,
  ZOOM_OUT_FACTOR,
  locateDecisionInChat,
  useCanvasStore,
  type ReplayState,
} from './canvasStore';
import { saveRouteSettings } from './routeSettings';

export interface FloatDockProps {
  run: OrchestrationRunView;
  frames: readonly ReplayFrame[];
  /** 当前 run 的回放状态（不是该 run 的回放时为 null）。 */
  replay: ReplayState | null;
}

export function FloatDock({ run, frames, replay }: FloatDockProps) {
  const startReplay = useCanvasStore((state) => state.startReplay);
  const stopReplay = useCanvasStore((state) => state.stopReplay);
  const setReplayFrame = useCanvasStore((state) => state.setReplayFrame);
  const setReplayPlaying = useCanvasStore((state) => state.setReplayPlaying);
  const zoomBy = useCanvasStore((state) => state.zoomBy);
  const resetViewport = useCanvasStore((state) => state.resetViewport);
  const zoom = useCanvasStore((state) => state.viewport.zoom);
  const routeMode = useOrchComposerStore((state) => state.routeMode);
  const pins = useOrchComposerStore((state) => state.routePins);
  const [restoring, setRestoring] = useState(false);

  const pending = pendingDecision(run);
  const canRestore = routeMode !== 'auto' || hasAnyPin(pins);
  const total = frames.length;
  const frameIndex = replay ? Math.min(replay.frame, Math.max(0, total - 1)) : 0;
  const frame = replay && total > 0 ? frames[frameIndex] : null;
  const atEnd = frameIndex >= total - 1;

  const restore = async (): Promise<void> => {
    if (restoring) return;
    setRestoring(true);
    const result = await saveRouteSettings({ routeMode: 'auto', routePins: defaultRoutePins() });
    setRestoring(false);
    if (result.ok) {
      toast.success('已恢复全部节点为中控 Auto 托管', {
        message: result.localOnly
          ? '后端尚未提供 settings_update：仅在本次会话生效。'
          : '已清空 routePins，下次「编排」发送时生效。',
      });
    } else {
      toast.error('恢复 Auto 托管失败', { message: result.error.message, code: result.error.code });
    }
  };

  return (
    <div className="canvas-float-dock" role="group" aria-label="画布控制岛" data-replay={replay ? 'on' : 'off'}>
      <div className="dock-seg" role="group" aria-label="画布数据来源">
        <button
          type="button"
          className="dock-btn"
          aria-pressed={replay === null}
          title="实时跟随当前会话最近一次编排（orch:run 推送即刷新）"
          onClick={stopReplay}
        >
          <Icon icon={Radio} size="xs" />
          跟随当前运行
        </button>
        <button
          type="button"
          className="dock-btn"
          aria-pressed={replay !== null}
          disabled={total === 0}
          title={total === 0 ? '该编排还没有任何已落库的步骤，无可回放内容' : '按 DB 中步骤的真实时间顺序重演节点与连线高亮'}
          onClick={() => startReplay(run.id)}
        >
          <Icon icon={History} size="xs" />
          回放上次编排
        </button>
      </div>

      {replay && frame && (
        <div className="dock-replay-ctl">
          <span className="dock-replay" role="status" data-replay-frame={frameIndex + 1} data-replay-total={total}>
            回放 {frameIndex + 1}/{total} · {frame.label}
          </span>
          <button
            type="button"
            className="dock-btn"
            disabled={atEnd}
            onClick={() => setReplayPlaying(!replay.playing)}
          >
            <Icon icon={replay.playing ? Pause : Play} size="xs" />
            {replay.playing ? '暂停回放' : '继续回放'}
          </button>
          <button
            type="button"
            className="dock-btn"
            disabled={atEnd}
            onClick={() => setReplayFrame(frameIndex + 1, false)}
          >
            <Icon icon={SkipForward} size="xs" />
            下一帧
          </button>
        </div>
      )}

      <span className="dock-sep" aria-hidden="true" />
      <button
        type="button"
        className="dock-btn"
        disabled={!canRestore || restoring}
        title={canRestore ? '清空全部 routePins 并切回 Auto 托管' : '当前已是 Auto 托管且没有任何锁定'}
        onClick={() => void restore()}
      >
        <Icon icon={RotateCcw} size="xs" />
        恢复 Auto 托管
      </button>
      <button
        type="button"
        className="dock-btn"
        disabled={pending === null}
        title={pending ? `切回对话视图并定位：${pending.title}` : '当前编排没有待决策卡'}
        onClick={() => {
          if (pending) locateDecisionInChat(pending);
        }}
      >
        <Icon icon={Crosshair} size="xs" />
        定位待决策
      </button>

      <span className="dock-sep" aria-hidden="true" />
      <button type="button" className="icon-btn sm" aria-label="缩小画布" onClick={() => zoomBy(ZOOM_OUT_FACTOR)}>
        <Icon icon={ZoomOut} size="xs" />
      </button>
      <span className="dock-zoom" aria-hidden="true">
        {Math.round(zoom * 100)}%
      </span>
      <button type="button" className="icon-btn sm" aria-label="放大画布" onClick={() => zoomBy(ZOOM_IN_FACTOR)}>
        <Icon icon={ZoomIn} size="xs" />
      </button>
      <button type="button" className="dock-btn" title="重置平移与缩放，画板居中" onClick={resetViewport}>
        <Icon icon={Maximize2} size="xs" />
        适应画布
      </button>
    </div>
  );
}
