/**
 * 节点属性 · 评审多样性（懒加载小节，受控绑定模板级 WorkflowTemplateDocument.smdp）。
 *
 * - 模式：关闭 / 轻量 / 自定义 / 自动（未提供修改入口时只读显示）。各模式的生效层级与后端 arr-mod-smdp · score 一致：
 *   关闭 = 不启用；轻量 = L0、L2；自定义 = 下方勾选的 L0–L4；自动 = 评审与作者同属一个模型系列（或只有一个模型系列）时
 *   启用 L0–L4，否则不启用。
 * - L3 复现核验不成立的评审意见可自动撤销（l3AutoDismiss）。
 * - 同一（厂商，模型系列）被多个节点的首选席位使用时即时给出只读提示：按别名快照把席位解析为 (provider, model_family)
 *   （与后端 aliases/model.rs · model_family 同一规则：模型 = 档位模型 ?? 别名模型 ?? 别名 ID，去掉尾部版本号与
 *   latest / preview / 档位后缀），不同工具或不同别名命中同一模型系列同样提示；不订阅运行中的实时事件。
 */

import { useId } from 'react';
import type { AliasView, ExecutionSeat, SmdpConfig, SmdpLayer, SmdpMode, WorkflowNode } from '../../ipc/types';
import { DEFAULT_SMDP, nodeTitle } from '../canvas/workflowModel';
import './drawerSections.css';

export const SMDP_MODES: readonly SmdpMode[] = ['off', 'lightweight', 'custom', 'auto'];

export const SMDP_MODE_LABEL: Readonly<Record<SmdpMode, string>> = {
  off: '关闭',
  lightweight: '轻量',
  custom: '自定义',
  auto: '自动',
};

export const SMDP_LAYERS: readonly SmdpLayer[] = ['L0', 'L1', 'L2', 'L3', 'L4'];

/** 已有明确运行语义的层级说明（L0 盲评、L2 评审证据核对、L3 按任务卡复现核验）；其余层级只显示层级名。 */
export const SMDP_LAYER_HINT: Readonly<Partial<Record<SmdpLayer, string>>> = {
  L0: '盲评',
  L2: '证据核对',
  L3: '复现核验',
};

function layerText(layer: SmdpLayer): string {
  const hint = SMDP_LAYER_HINT[layer];
  return hint ? `${layer} · ${hint}` : layer;
}

/** 非自定义模式下由后端决定的层级说明。 */
export const SMDP_MODE_NOTE: Readonly<Record<Exclude<SmdpMode, 'custom'>, string>> = {
  off: '不启用评审多样性层级。',
  lightweight: '固定启用 L0、L2。',
  auto: '评审与作者同属一个模型系列（或只有一个模型系列）时启用 L0–L4，否则不启用。',
};

export const L3_AUTO_DISMISS_LABEL = '复现核验不成立的评审意见自动撤销';

export interface ModelFamilyKey {
  provider: string;
  modelFamily: string;
}

const FAMILY_SUFFIX: ReadonlySet<string> = new Set(['latest', 'preview', 'low', 'medium', 'high', 'xhigh', 'max']);

/** 模型名 → 模型系列（移植后端 family_name：ASCII 小写、按 - _ : . 拆分，去掉尾部版本号与 latest / preview / 档位后缀）。 */
export function familyName(model: string): string {
  const parts = model
    .replace(/[A-Z]/g, (ch) => ch.toLowerCase())
    .split(/[-_:.]/)
    .filter((part) => part !== '');
  while (parts.length > 1) {
    const last = parts[parts.length - 1];
    const number = last.startsWith('v') ? last.slice(1) : last;
    if ((number !== '' && /^\d+$/.test(number)) || FAMILY_SUFFIX.has(last)) parts.pop();
    else break;
  }
  return parts.join('-');
}

/** 席位 → (厂商, 模型系列)；别名不在快照中时为 null（无法解析，不参与提示）。 */
export function seatFamily(seat: Pick<ExecutionSeat, 'aliasId' | 'effort'>, aliases: readonly AliasView[]): ModelFamilyKey | null {
  const alias = aliases.find((item) => item.id === seat.aliasId);
  if (!alias) return null;
  const model = alias.efforts.find((item) => item.effort === seat.effort)?.cliModel ?? alias.cliModel ?? alias.id;
  return { provider: alias.provider, modelFamily: familyName(model) };
}

export interface FamilyDuplicate extends ModelFamilyKey {
  nodes: string[];
}

/**
 * 按（厂商，模型系列）归并各节点的首选席位，返回被两个及以上节点共用的组合。厂商按原值比较（区分大小写），与后端
 * arr-types · seat.rs 的 (provider, model_family) 判定完全一致：Acme 与 acme 视为不同厂商。
 */
export function familyDuplicates(
  nodes: readonly Pick<WorkflowNode, 'id' | 'label' | 'kind' | 'binding'>[],
  aliases: readonly AliasView[],
): FamilyDuplicate[] {
  const groups = new Map<string, FamilyDuplicate>();
  for (const node of nodes) {
    const seat = node.binding?.seats[0];
    const family = seat ? seatFamily(seat, aliases) : null;
    if (!family) continue;
    const key = JSON.stringify([family.provider, family.modelFamily]);
    const group = groups.get(key) ?? { ...family, nodes: [] };
    group.nodes.push(nodeTitle(node));
    groups.set(key, group);
  }
  return [...groups.values()].filter((group) => group.nodes.length > 1);
}

export interface SmdpSectionProps {
  smdp?: SmdpConfig | null;
  onSmdpChange?: (next: SmdpConfig) => void;
  nodes?: readonly WorkflowNode[];
  /** 别名快照（解析席位的厂商与模型系列）。 */
  aliases?: readonly AliasView[];
}

export default function SmdpSection({ smdp = null, onSmdpChange, nodes = [], aliases = [] }: SmdpSectionProps) {
  const layersId = useId();
  const current = smdp ?? DEFAULT_SMDP;
  const editable = onSmdpChange !== undefined;
  const duplicates = familyDuplicates(nodes, aliases);
  const toggleLayer = (layer: SmdpLayer): void => {
    const on = current.layers.includes(layer);
    const layers = on ? current.layers.filter((item) => item !== layer) : SMDP_LAYERS.filter((item) => item === layer || current.layers.includes(item));
    onSmdpChange?.({ ...current, layers });
  };

  return (
    <section className="dsx-section" aria-label="评审多样性">
      <div className="wfe-field">
        <span className="wfe-label">评审多样性</span>
        <div className="wfe-seg" role="radiogroup" aria-label="评审多样性">
          {SMDP_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={current.mode === mode}
              className={`wfe-seg-opt${current.mode === mode ? ' is-on' : ''}`}
              disabled={!editable}
              onClick={() => onSmdpChange?.({ ...current, mode })}
            >
              {SMDP_MODE_LABEL[mode]}
            </button>
          ))}
        </div>
      </div>

      <div className="wfe-field">
        <span className="wfe-label" id={layersId}>
          目标层级
        </span>
        <div className="dsx-layers" role="group" aria-labelledby={layersId}>
          {SMDP_LAYERS.map((layer) => (
            <label key={layer} className="wfe-check">
              <input
                type="checkbox"
                aria-label={`层级 ${layer}`}
                checked={current.layers.includes(layer)}
                disabled={!editable || current.mode !== 'custom'}
                onChange={() => toggleLayer(layer)}
              />
              <span>{layerText(layer)}</span>
            </label>
          ))}
        </div>
        <p className="dsx-note" data-testid="smdp-mode-note">
          {current.mode === 'custom' ? '按勾选的层级执行。' : `${SMDP_MODE_NOTE[current.mode]}改选「自定义」后可逐级勾选。`}
        </p>
        <label className="wfe-check">
          <input
            type="checkbox"
            checked={current.l3AutoDismiss}
            disabled={!editable}
            onChange={(event) => onSmdpChange?.({ ...current, l3AutoDismiss: event.target.checked })}
          />
          <span>{L3_AUTO_DISMISS_LABEL}</span>
        </label>
        {duplicates.map((group) => (
          <p key={`${group.provider}-${group.modelFamily}`} className="dsx-note" role="note" data-testid="family-duplicate">
            {group.nodes.join('、')} 使用同一厂商与模型系列（{group.provider} · {group.modelFamily}），评审独立性降低。
          </p>
        ))}
      </div>
    </section>
  );
}
