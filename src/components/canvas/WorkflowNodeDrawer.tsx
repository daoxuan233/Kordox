/**
 * 编排编辑器 · 节点属性侧栏（V1.1 · 开放式自定义编排；只随 WorkflowEditor 按需加载）。
 *
 * 编辑节点名称、类型、写入权限（仅只读分析 / 允许在隔离沙箱修改代码，后者显示安全护栏说明）、职责提示词、
 * 逻辑槽位，以及执行器与设备绑定（缺省自动匹配；可选内置 CLI 与用户接入的自定义 CLI、具体设备、模型与思考强度）。
 */

import { ShieldCheck, Trash2 } from 'lucide-react';
import { Icon } from '../Icon';
import { EFFORTS, type Effort, type NodeBinding, type WorkflowNode, type WorkflowNodeKind, type WriteScope } from '../../ipc/types';
import {
  NODE_KINDS,
  NODE_KIND_LABEL,
  ROLE_SLOTS,
  ROLE_SLOT_LABEL,
  SANDBOX_GUARD_NOTE,
  SLOT_REUSE_HINT,
  WRITE_SCOPE_LABEL,
} from './workflowModel';

export interface ChoiceOption {
  id: string;
  label: string;
}

export interface WorkflowNodeDrawerProps {
  node: WorkflowNode;
  drivers: readonly ChoiceOption[];
  devices: readonly ChoiceOption[];
  onChange: (patch: Partial<WorkflowNode>) => void;
  onDelete: () => void;
}

const EFFORT_LABEL: Readonly<Record<Effort, string>> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
};

const SCOPES: readonly WriteScope[] = ['read_only', 'sandbox_write'];

const EMPTY_BINDING: NodeBinding = {
  deviceId: null,
  driverId: null,
  modelId: null,
  effort: null,
  allowCrossVendorFallback: false,
};

/** 合并绑定补丁；全部为缺省值时返回 null（= 自动匹配）。 */
export function mergeBinding(current: NodeBinding | null, patch: Partial<NodeBinding>): NodeBinding | null {
  const next: NodeBinding = { ...EMPTY_BINDING, ...current, ...patch };
  const empty = !next.deviceId && !next.driverId && !next.modelId && !next.effort && !next.allowCrossVendorFallback;
  return empty ? null : next;
}

function isEffort(value: string): value is Effort {
  return (EFFORTS as readonly string[]).includes(value);
}

export function WorkflowNodeDrawer({ node, drivers, devices, onChange, onDelete }: WorkflowNodeDrawerProps) {
  const binding = node.binding;
  const sandbox = node.writePermission === 'sandbox_write';
  const setBinding = (patch: Partial<NodeBinding>): void => onChange({ binding: mergeBinding(binding, patch) });
  const knownDriver = !binding?.driverId || drivers.some((item) => item.id === binding.driverId);
  const knownDevice = !binding?.deviceId || devices.some((item) => item.id === binding.deviceId);

  return (
    <aside className="wfe-drawer" aria-label="节点属性" data-node-id={node.id}>
      <h3 className="wfe-drawer-title">节点属性</h3>

      <label className="wfe-field">
        <span className="wfe-label">节点名称</span>
        <input
          className="wfe-input"
          aria-label="节点名称"
          value={node.label}
          maxLength={60}
          onChange={(event) => onChange({ label: event.target.value })}
        />
      </label>

      <label className="wfe-field">
        <span className="wfe-label">节点类型</span>
        <select
          className="wfe-input"
          aria-label="节点类型"
          value={node.kind}
          onChange={(event) => {
            const kind = event.target.value as WorkflowNodeKind;
            onChange(kind === 'execute' ? { kind, writePermission: 'sandbox_write' } : { kind });
          }}
        >
          {NODE_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {NODE_KIND_LABEL[kind]}
            </option>
          ))}
        </select>
      </label>

      <div className="wfe-field">
        <span className="wfe-label" id={`wfe-scope-${node.id}`}>
          写入权限
        </span>
        <div className="wfe-seg" role="radiogroup" aria-labelledby={`wfe-scope-${node.id}`}>
          {SCOPES.map((scope) => (
            <button
              key={scope}
              type="button"
              role="radio"
              aria-checked={node.writePermission === scope}
              className={`wfe-seg-opt${node.writePermission === scope ? ' is-on' : ''}`}
              onClick={() => onChange({ writePermission: scope })}
            >
              {scope === 'sandbox_write' && <Icon icon={ShieldCheck} size="xs" />}
              {WRITE_SCOPE_LABEL[scope]}
            </button>
          ))}
        </div>
        {sandbox && (
          <p className="wfe-guard" role="note" data-testid="sandbox-guard">
            <Icon icon={ShieldCheck} size="xs" />
            <span>{SANDBOX_GUARD_NOTE}</span>
          </p>
        )}
      </div>

      <label className="wfe-field">
        <span className="wfe-label">职责提示词</span>
        <textarea
          className="wfe-input wfe-textarea"
          aria-label="职责提示词"
          rows={4}
          value={node.promptTemplate}
          onChange={(event) => onChange({ promptTemplate: event.target.value.replaceAll('\0', '') })}
        />
      </label>

      <label className="wfe-field">
        <span className="wfe-label" title={SLOT_REUSE_HINT}>
          逻辑槽位
        </span>
        <select
          className="wfe-input"
          aria-label="逻辑槽位"
          value={node.roleSlot ?? ''}
          onChange={(event) => onChange({ roleSlot: event.target.value === '' ? null : event.target.value })}
        >
          <option value="">不指定</option>
          {ROLE_SLOTS.map((slot) => (
            <option key={slot} value={slot}>
              {ROLE_SLOT_LABEL[slot]}
            </option>
          ))}
        </select>
      </label>

      <fieldset className="wfe-binding">
        <legend className="wfe-label">执行器与设备</legend>
        <select
          className="wfe-input"
          aria-label="执行器"
          value={binding?.driverId ?? ''}
          onChange={(event) => setBinding({ driverId: event.target.value === '' ? null : event.target.value })}
        >
          <option value="">自动匹配</option>
          {drivers.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
          {!knownDriver && binding?.driverId && <option value={binding.driverId}>{binding.driverId}</option>}
        </select>
        <select
          className="wfe-input"
          aria-label="设备"
          value={binding?.deviceId ?? ''}
          onChange={(event) => setBinding({ deviceId: event.target.value === '' ? null : event.target.value })}
        >
          <option value="">自动匹配</option>
          {devices.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
          {!knownDevice && binding?.deviceId && <option value={binding.deviceId}>{binding.deviceId}</option>}
        </select>
        <input
          className="wfe-input"
          aria-label="模型"
          placeholder="留空使用默认模型"
          value={binding?.modelId ?? ''}
          maxLength={128}
          onChange={(event) => setBinding({ modelId: event.target.value.trim() === '' ? null : event.target.value.trim() })}
        />
        <select
          className="wfe-input"
          aria-label="思考强度"
          value={binding?.effort ?? ''}
          onChange={(event) => setBinding({ effort: isEffort(event.target.value) ? event.target.value : null })}
        >
          <option value="">默认</option>
          {EFFORTS.map((effort) => (
            <option key={effort} value={effort}>
              {EFFORT_LABEL[effort]}
            </option>
          ))}
        </select>
        <label className="wfe-check">
          <input
            type="checkbox"
            checked={binding?.allowCrossVendorFallback ?? false}
            onChange={(event) => setBinding({ allowCrossVendorFallback: event.target.checked })}
          />
          <span>所选工具不可用时允许改用其他厂商的工具</span>
        </label>
      </fieldset>

      <div className="wfe-coords">
        <label className="wfe-field">
          <span className="wfe-label">横坐标</span>
          <input
            className="wfe-input"
            type="number"
            aria-label="横坐标"
            value={node.x}
            onChange={(event) => {
              const x = Number(event.target.value);
              if (Number.isFinite(x)) onChange({ x: Math.round(x) });
            }}
          />
        </label>
        <label className="wfe-field">
          <span className="wfe-label">纵坐标</span>
          <input
            className="wfe-input"
            type="number"
            aria-label="纵坐标"
            value={node.y}
            onChange={(event) => {
              const y = Number(event.target.value);
              if (Number.isFinite(y)) onChange({ y: Math.round(y) });
            }}
          />
        </label>
      </div>

      <button type="button" className="btn-subtle btn-sm wf-danger" onClick={onDelete}>
        <Icon icon={Trash2} size="xs" />
        删除节点
      </button>
    </aside>
  );
}
