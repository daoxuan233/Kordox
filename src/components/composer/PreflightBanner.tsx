/**
 * 发送前预检的单点修复浮层（V1.1 · docs/V1.1/architecture.html §06.2「运行期前置预检」）。
 *
 * - 只在预检未通过时由 Composer 按需加载（React.lazy 独立 chunk，不计入入口 JS，FA-13）；通过时零打扰。
 * - 每个问题只用自然中文说明原因与修复方式，不显示裸错误码（错误码只留在 data-code 属性中供诊断）；
 *   按问题类别（项目 / 编排模板 / 工具 / 安全策略 / Git / 写入占用）给出直接行动按钮：
 *   查看安全策略 · 打开设备与模型 · 查看工作区状态 · 打开编排画布；底部「重新检查并发送」。
 * - 放置规则要求确认（CONFIRMATION_REQUIRED · reason = placement_confirm）：问题项提供「确认并继续」，由 Composer
 *   以冻结副本首发取得服务端挑战后，用统一的 PlacementConfirmPanel（ConfirmGate）展示（M1-F04-A）。
 * - PlacementConfirmPanel 已拆到独立文件 ./PlacementConfirmPanel（独立 chunk，AD-20）：本浮层不渲染确认面板、不静态引用它，
 *   由各宿主（Composer / SpanRemedies / CustomDriverWizard）在需要呈现确认 UI 时经 React.lazy 按需加载。
 * - 颜色只来自 tokens（FA-01），图标经 Icon 封装。
 */

import { useId, useMemo } from 'react';
import { RefreshCw, ShieldAlert, X } from 'lucide-react';
import { Icon } from '../Icon';
import type { PreflightIssue, PreflightReport } from '../../ipc/types';
import { useAliasesStore } from '../../state/aliases';
import { useCliStatusStore } from '../../state/cliStatus';
import { openNodesTab } from '../../state/nodesNav';
import { useUiStore } from '../../state/ui';
import '../../styles/preflight.css';

export type PreflightActionKind = 'policy' | 'devices' | 'workspace' | 'board' | 'canvas' | 'confirm';

export interface PreflightIssueCopy {
  key: string;
  check: PreflightIssue['check'];
  code: string;
  title: string;
  body: string;
  action: { kind: PreflightActionKind; label: string } | null;
}

export const PREFLIGHT_ACTION_LABEL: Readonly<Record<PreflightActionKind, string>> = {
  policy: '查看安全策略',
  devices: '打开设备与模型',
  workspace: '查看工作区状态',
  board: '查看工作区状态',
  canvas: '打开编排画布',
  confirm: '确认并继续',
};

function action(kind: PreflightActionKind): PreflightIssueCopy['action'] {
  return { kind, label: PREFLIGHT_ACTION_LABEL[kind] };
}

/**
 * 问题项是否为放置规则要求确认（CONFIRMATION_REQUIRED / CONFIRM_DIGEST_MISMATCH · reason = placement_confirm，兼容嵌套 /
 * 扁平 detail）。预检整体以放置确认拒绝时由 runPreflight 合成为这类问题项（M05）。
 */
export function isPlacementConfirmIssue(issue: PreflightIssue): boolean {
  if (issue.error.code !== 'CONFIRMATION_REQUIRED' && issue.error.code !== 'CONFIRM_DIGEST_MISMATCH') return false;
  const detail = issue.error.detail;
  if (typeof detail !== 'object' || detail === null) return false;
  const record = detail as { reason?: unknown; confirm?: { reason?: unknown } | null };
  return (record.confirm?.reason ?? record.reason) === 'placement_confirm';
}

/** 单个问题 → 自然中文的标题 / 说明 / 行动按钮（纯函数，供单测断言）。 */
export function describePreflightIssue(issue: PreflightIssue, label: string): PreflightIssueCopy {
  const code = issue.error.code;
  const message = issue.error.message.toLowerCase();
  const base = { key: `${issue.check}:${issue.driverId ?? ''}:${code}`, check: issue.check, code };
  switch (issue.check) {
    case 'project':
      return code === 'NOT_FOUND'
        ? { ...base, title: '项目不可用', body: '当前会话所属的项目已被移除或归档，请在左侧重新选择项目后再发送。', action: null }
        : {
            ...base,
            title: '项目目录无法访问',
            body: '项目目录可能已被移动、删除或没有读取权限，请确认路径后再重新检查。',
            action: action('workspace'),
          };
    case 'workflow':
      return {
        ...base,
        title: '编排模板不存在',
        body: '所选编排模板已被删除或尚未保存，请改用默认协作模板后再发送。',
        action: action('canvas'),
      };
    case 'policy':
      if (isPlacementConfirmIssue(issue)) {
        return {
          ...base,
          title: '目标设备需要确认',
          body: `当前放置规则要求在所选设备上运行「${label}」前先由你确认。点击「确认并继续」查看服务端的确认摘要。`,
          action: action('confirm'),
        };
      }
      return {
        ...base,
        title: code === 'CONFIRMATION_REQUIRED' ? '目标设备需要确认' : `「${label}」受放置规则限制`,
        body: code === 'CONFIRMATION_REQUIRED' ? issue.error.message : '当前规则禁止在所选设备上运行该目标。请检查规则，或改选设备。',
        action: action('policy'),
      };
    case 'git':
      return message.includes('worktree') || code === 'PROJECT_PATH_INVALID'
        ? {
            ...base,
            title: '隔离写入需要 Git 仓库',
            body: '当前选择了 Git 隔离写入，但项目还不是可用的 Git 仓库。可在高级参数中改用单写锁，或先初始化 Git。',
            action: action('workspace'),
          }
        : {
            ...base,
            title: 'Git 正在被占用',
            body: '项目的 Git 索引被锁定，可能有其他 Git 操作正在进行。请等它结束后再重新检查。',
            action: action('workspace'),
          };
    case 'write_lock':
      return {
        ...base,
        title: '项目正在被另一个任务写入',
        body: '同一项目同一时间只允许一个写入任务。可以等待它结束，或在高级参数中改用 Git 隔离并行执行。',
        action: action('board'),
      };
    default:
      break;
  }
  // driver：目标工具 / 设备 / 模型
  switch (code) {
    case 'EXECUTABLE_NOT_FOUND':
      return {
        ...base,
        title: `未找到「${label}」`,
        body: '本机没有找到这个命令行工具。请确认已安装并能在终端中直接运行，然后重新检查。',
        action: action('devices'),
      };
    case 'EXECUTABLE_DISABLED':
      return {
        ...base,
        title: `「${label}」暂不可用`,
        body: '该工具已停用，或当前不允许在本机运行。可在「设备与模型」中启用，或改用其他工具。',
        action: action('devices'),
      };
    case 'NODE_UNAVAILABLE':
      return message.includes('login')
        ? {
            ...base,
            title: `「${label}」需要先登录`,
            body: '工具报告尚未登录。请先在终端中完成登录，再重新检查。',
            action: action('devices'),
          }
        : {
            ...base,
            title: '目标设备暂不可用',
            body: '还没有确认远端设备在线。请在「设备与模型」中免费体检一次，或改用本机工具。',
            action: action('devices'),
          };
    case 'MODEL_UNVERIFIED':
      return {
        ...base,
        title: '所选模型尚未确认可用',
        body: `「${label}」的模型清单中没有找到所选模型，可先体检刷新模型列表。`,
        action: action('devices'),
      };
    case 'PLACEMENT_RULE_DENIED':
      return {
        ...base,
        title: `「${label}」受放置规则限制`,
        body: '当前规则禁止在所选设备上运行该目标。请检查规则，或改选设备。',
        action: action('policy'),
      };
    case 'NOT_FOUND':
      return {
        ...base,
        title: `找不到「${label}」的配置`,
        body: '这个工具可能已被删除。请在「设备与模型」中检查各角色使用的工具。',
        action: action('devices'),
      };
    default:
      return {
        ...base,
        title: `「${label}」暂时无法使用`,
        body: '请在「设备与模型」中体检该工具后重新检查。',
        action: action('devices'),
      };
  }
}

/** 去重（同一类别 + 同一工具 + 同一原因只提示一次）。 */
export function preflightIssueCopies(
  issues: readonly PreflightIssue[],
  labelOf: (driverId: string | null) => string,
): PreflightIssueCopy[] {
  const seen = new Set<string>();
  const out: PreflightIssueCopy[] = [];
  for (const issue of issues) {
    const copy = describePreflightIssue(issue, labelOf(issue.driverId));
    if (seen.has(copy.key)) continue;
    seen.add(copy.key);
    out.push(copy);
  }
  return out;
}

export interface PreflightBannerProps {
  report: PreflightReport;
  mode: 'direct' | 'orchestrate';
  projectId: string | null;
  busy: boolean;
  onRecheck: () => void;
  onDismiss: () => void;
  /** 放置规则要求确认时的「确认并继续」：以冻结副本首发取得服务端挑战并打开统一 ConfirmGate。 */
  onConfirmPlacement?: () => void;
}

export function PreflightBanner({
  report,
  mode,
  projectId,
  busy,
  onRecheck,
  onDismiss,
  onConfirmPlacement,
}: PreflightBannerProps) {
  const titleId = useId();
  const cli = useCliStatusStore((state) => state.cli);
  const executables = useAliasesStore((state) => state.snapshot?.executables ?? null);

  const copies = useMemo(() => {
    const labelOf = (driverId: string | null): string => {
      if (driverId === null) return '目标工具';
      const display =
        cli?.find((item) => item.executable === driverId)?.display ??
        executables?.find((item) => item.id === driverId)?.display;
      return display && display !== driverId ? `${display}（${driverId}）` : driverId;
    };
    return preflightIssueCopies(report.issues, labelOf);
  }, [report.issues, cli, executables]);

  const run = (kind: PreflightActionKind): void => {
    const ui = useUiStore.getState();
    if (kind === 'confirm') {
      if (onConfirmPlacement) onConfirmPlacement();
      else openNodesTab('policy');
      return;
    }
    if (kind === 'policy') openNodesTab('policy');
    else if (kind === 'devices') openNodesTab('pool');
    else if (kind === 'canvas') ui.setView('canvas');
    else if (kind === 'workspace' && projectId !== null) ui.openProjectFiles(projectId);
    else ui.setView('board');
  };

  const heading =
    mode === 'orchestrate'
      ? `发送前检查发现 ${copies.length} 个需要处理的问题，本次编排暂未发出`
      : `发送前检查发现 ${copies.length} 个需要处理的问题，本条消息暂未发出`;

  return (
    <section
      className="cmp-preflight"
      role="alert"
      aria-labelledby={titleId}
      data-testid="preflight-banner"
      data-preflight-mode={mode}
      data-issue-count={copies.length}
    >
      <div className="cmp-preflight-head">
        <span className="cmp-preflight-ico" aria-hidden="true">
          <Icon icon={ShieldAlert} size="sm" />
        </span>
        <strong id={titleId} className="cmp-preflight-title">
          {heading}
        </strong>
        <button type="button" className="icon-btn sm" aria-label="关闭发送前检查提示" onClick={onDismiss}>
          <Icon icon={X} size="xs" />
        </button>
      </div>
      <ul className="cmp-preflight-list">
        {copies.map((copy) => (
          <li key={copy.key} className="cmp-preflight-item" data-check={copy.check} data-code={copy.code}>
            <span className={`dot ${copy.check === 'policy' ? 'warn' : 'err'}`} aria-hidden="true" />
            <div className="cmp-preflight-text">
              <span className="cmp-preflight-item-title">{copy.title}</span>
              <span className="cmp-preflight-item-body">{copy.body}</span>
            </div>
            {copy.action && (
              <button
                type="button"
                className="btn-subtle btn-sm"
                data-action={copy.action.kind}
                onClick={() => run(copy.action!.kind)}
              >
                {copy.action.label}
              </button>
            )}
          </li>
        ))}
      </ul>
      <div className="cmp-preflight-actions">
        <span className="cmp-preflight-note">修复后点击右侧按钮，会重新检查并自动发送。</span>
        <button type="button" className="btn-solid btn-sm" onClick={onRecheck} disabled={busy}>
          <Icon icon={RefreshCw} size="xs" />
          {busy ? '正在重新检查…' : '重新检查并发送'}
        </button>
      </div>
    </section>
  );
}
