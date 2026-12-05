/**
 * 工作看板 · 表格视图（M2-FE-04 · prototype `wb-table-host` · 阶梯图 / 泳道的等价文字替代，FA-15）。
 *
 * 列：项目 · 会话任务 · 角色 / CLI · 状态 · 调度形态 · ■ 文件 · ✦ Skill · ▲ MCP · ◆ 决策 · 操作。
 * 计数三态（ShapeCounts，后端按 parserCaps / 编排组规则判定）：null →「未记录」；0 → 0；正数照常显示。
 */

import { MessageSquare } from 'lucide-react';
import { Icon } from '../Icon';
import { Unrecorded } from '../common/Unrecorded';
import type { ShapeCounts } from '../../ipc/types';
import { openSessionInChat } from './boardNav';
import { SHAPE_META, type TableRow } from './timelineModel';

const COUNT_COLUMNS: ReadonlyArray<{ key: keyof ShapeCounts; label: string }> = [
  { key: 'file', label: '文件' },
  { key: 'skill', label: 'Skill' },
  { key: 'mcp', label: 'MCP' },
  { key: 'approval', label: '决策' },
];

const COUNT_REASON = '后端未提供该计数（解析器不报告该形状，或非编排组没有决策）';

export interface BoardTableProps {
  rows: readonly TableRow[];
  projectName: (projectId: string) => string;
}

export function BoardTable({ rows, projectName }: BoardTableProps) {
  return (
    <div className="wb-table-wrap wb-board-table-wrap">
      <table className="wb-table wb-board-table" aria-label="会话任务表格 · board_snapshot">
        <thead>
          <tr>
            <th scope="col">项目</th>
            <th scope="col">会话任务</th>
            <th scope="col">角色 / CLI</th>
            <th scope="col">状态</th>
            <th scope="col">调度形态</th>
            {COUNT_COLUMNS.map((col) => (
              <th key={col.key} scope="col" data-count-col={col.key}>
                <span aria-hidden="true">{SHAPE_META[col.key].glyph} </span>
                {col.label}
              </th>
            ))}
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} data-group={row.group.key} data-lane={row.lane.key} data-state={row.lane.state}>
              <td data-label="项目">
                <span className="sb-proj wb-proj-chip" title={row.group.projectId}>
                  {projectName(row.group.projectId)}
                </span>
              </td>
              <th scope="row" data-label="会话任务">
                <span className="wb-node-name">{row.group.title}</span>
                {row.group.waitingCount > 0 && (
                  <span className="pill-badge warn wb-row-wait">等你 {row.group.waitingCount} 件</span>
                )}
              </th>
              <td data-label="角色 / CLI">
                <span className="wb-node-name">{row.roleLabel}</span>
                <span className="wb-node-id">{row.sub}</span>
              </td>
              <td data-label="状态">
                <span className={`pill-badge ${row.stateBadge}`.trim()}>{row.stateLabel}</span>
              </td>
              <td data-label="调度形态" className="wb-pattern-cell">
                {row.patternText}
              </td>
              {COUNT_COLUMNS.map((col) => (
                <td
                  key={col.key}
                  data-label={`${SHAPE_META[col.key].glyph} ${col.label}`}
                  data-count={col.key}
                  className="wb-num"
                >
                  <Unrecorded value={row.lane.counts[col.key]} reason={COUNT_REASON} />
                </td>
              ))}
              <td data-label="操作">
                <button
                  type="button"
                  className="btn-subtle btn-sm"
                  aria-label={`进入对话：${row.group.title}`}
                  onClick={() => openSessionInChat(row.group.sessionId)}
                >
                  <Icon icon={MessageSquare} size="xs" />
                  进入对话
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
