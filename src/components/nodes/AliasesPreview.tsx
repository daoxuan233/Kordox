/**
 * 模型映射页 · 指令预览（FE-07 · CP §8.3「aliases_preview 指令预览」· 定稿 §6.3 #18–20）。
 *
 * - 交互选择 role / alias / effort / node（选项来自快照：角色允许的别名、角色 ∩ 别名的 effort、角色节点），
 *   选择变化即调用 aliases_preview（过期响应丢弃），「重新预览」强制再请求一次。
 * - 展示：实际 program、resolvedPath、逐项 args（运行期占位符 `<promptFile>` / `<remoteProject>` 高亮、原样保留）、
 *   完整命令行（仅展示用引号规则）、promptDelivery、envRemoved / envSetKeys（只有变量名）与 warnings。
 * - 解析失败（如 pending → MODEL_UNVERIFIED、未启用节点 → NODE_UNAVAILABLE）以 ErrorCard 展示错误码，不降级、不改写选择。
 * - 节点选项列出角色的全部节点（state/aliases.ts previewNodes）；本机是否允许运行由安全策略的放置规则判定，
 *   预览不做额外过滤，被规则禁止的组合由后端以错误码返回。
 */

import { useMemo, useState } from 'react';
import { Check, Copy, RotateCw, TriangleAlert } from 'lucide-react';
import { Icon } from '../Icon';
import type { AliasSnapshot, CommandPreview, Effort, Role } from '../../ipc/types';
import {
  defaultSelection,
  formatCommandLine,
  isRuntimePlaceholder,
  normalizeSelection,
  selectionOptions,
  toPreviewRequest,
  useAliasesPreview,
  type PreviewOption,
  type PreviewSelection,
} from '../../state/aliases';
import { copyText } from '../common/diagnostics';
import { ErrorCard } from '../common/ErrorCard';
import { NameChips, Unrecorded } from './format';

function SelectField({
  label,
  hint,
  value,
  options,
  onChange,
}: {
  label: string;
  hint: string;
  value: string;
  options: PreviewOption[];
  onChange: (value: string) => void;
}) {
  return (
    <label className="np-field">
      <span className="np-field-label">
        {label}
        <span className="np-field-hint">{hint}</span>
      </span>
      <select
        value={value}
        aria-label={`${label}（${hint}）`}
        onChange={(event) => onChange(event.target.value)}
        disabled={options.length === 0}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

function PreviewResult({ preview }: { preview: CommandPreview }) {
  const [copied, setCopied] = useState<'idle' | 'done' | 'failed'>('idle');
  const commandLine = formatCommandLine(preview);

  const copy = async (): Promise<void> => {
    const ok = await copyText(commandLine);
    setCopied(ok ? 'done' : 'failed');
  };

  return (
    <div className="np-preview-result">
      <dl className="np-kv-grid">
        <div className="np-kv">
          <dt>program</dt>
          <dd className="mono">{preview.program}</dd>
        </div>
        <div className="np-kv wide">
          <dt>resolvedPath</dt>
          <dd className="mono">
            <Unrecorded value={preview.resolvedPath} />
          </dd>
        </div>
        <div className="np-kv wide">
          <dt>promptDelivery</dt>
          <dd>{preview.promptDelivery}</dd>
        </div>
      </dl>

      <div className="np-cmd">
        <div className="np-cmd-head">
          <span>命令行（运行期占位符保持 &lt;…&gt; 原样，真实值只在运行时生成）</span>
          <button type="button" className="btn-subtle btn-sm" onClick={() => void copy()}>
            <Icon icon={copied === 'done' ? Check : Copy} size="xs" />
            {copied === 'done' ? '已复制' : copied === 'failed' ? '复制失败' : '复制命令行'}
          </button>
        </div>
        <pre className="np-code" aria-label="完整命令行">
          <code>{commandLine}</code>
        </pre>
      </div>

      <div className="np-args-wrap">
        <span className="np-sub-title">args（{preview.args.length} 项，逐项传参，不经 shell 拼接）</span>
        <ol className="np-args" aria-label="args 逐项">
          {preview.args.map((arg, index) => {
            const placeholder = isRuntimePlaceholder(arg);
            return (
              <li key={`${index}-${arg}`} data-placeholder={placeholder ? 'true' : undefined}>
                <span className="np-arg-idx" aria-hidden="true">
                  {index}
                </span>
                <code className={placeholder ? 'np-arg is-ph' : 'np-arg'} title={placeholder ? '运行期占位符' : undefined}>
                  {arg}
                </code>
              </li>
            );
          })}
        </ol>
      </div>

      <div className="np-env-grid">
        <div className="np-env-col">
          <span className="np-sub-title">envRemoved（仅变量名）</span>
          <NameChips names={preview.envRemoved} label="envRemoved 变量名" />
        </div>
        <div className="np-env-col">
          <span className="np-sub-title">envSetKeys（仅变量名）</span>
          <NameChips names={preview.envSetKeys} label="envSetKeys 变量名" />
        </div>
      </div>

      {preview.warnings.length > 0 ? (
        <ul className="np-warnings" aria-label="warnings">
          {preview.warnings.map((warning) => (
            <li key={warning}>
              <Icon icon={TriangleAlert} size="xs" />
              <span>{warning}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="np-note">warnings：无</p>
      )}
    </div>
  );
}

export function AliasesPreview({ snapshot }: { snapshot: AliasSnapshot }) {
  const [selection, setSelection] = useState<PreviewSelection | null>(() => defaultSelection(snapshot));
  const [nonce, setNonce] = useState(0);
  // 快照重载后把选择夹回合法范围（派生，不在 effect 中回写 state）
  const current = useMemo(
    () => (selection ? normalizeSelection(snapshot, selection) : defaultSelection(snapshot)),
    [snapshot, selection],
  );
  const options = useMemo(() => (current ? selectionOptions(snapshot, current) : null), [snapshot, current]);
  const request = useMemo(() => (current ? toPreviewRequest(current) : null), [current]);
  const state = useAliasesPreview(request, nonce);

  if (!current || !options) {
    return <p className="np-empty">别名快照中没有任何角色，无法生成指令预览。</p>;
  }

  const update = (patch: Partial<PreviewSelection>): void => {
    setSelection(normalizeSelection(snapshot, { ...current, ...patch }));
  };

  return (
    <div className="np-preview">
      <div className="np-preview-form">
        <SelectField
          label="角色"
          hint="role"
          value={current.role}
          options={options.roles}
          onChange={(value) => setSelection(defaultSelection(snapshot, value as Role))}
        />
        <SelectField
          label="别名"
          hint="alias"
          value={current.alias}
          options={options.aliases}
          onChange={(value) => update({ alias: value })}
        />
        <SelectField
          label="Effort"
          hint="effort"
          value={current.effort}
          options={options.efforts}
          onChange={(value) => update({ effort: value as Effort })}
        />
        <SelectField
          label="节点"
          hint="node"
          value={current.node}
          options={options.nodes}
          onChange={(value) => update({ node: value })}
        />
        <button type="button" className="btn-subtle btn-sm np-preview-run" onClick={() => setNonce((n) => n + 1)}>
          <Icon icon={RotateCw} size="xs" />
          重新预览
        </button>
      </div>

      <div className="np-preview-out" aria-live="polite" aria-busy={state.status === 'loading'}>
        {state.status === 'error' && state.error ? (
          <ErrorCard error={state.error} where="模型映射 · 指令预览" compact live={false} />
        ) : state.preview ? (
          <PreviewResult preview={state.preview} />
        ) : (
          <p className="np-empty">正在生成指令预览…</p>
        )}
      </div>
    </div>
  );
}
