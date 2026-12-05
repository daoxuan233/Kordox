/**
 * 节点配置抽屉（M2-FE-05 · §3.5「节点配置抽屉」· prototype openNodeDrawer）。
 *
 * 经 registerDrawerPanel('node', NodeConfigDrawer) 注册（TopologyCanvas chunk 加载时），由壳层 DrawerSlot 渲染；
 * 当前配置哪个角色取自 canvasStore.selectedRole（画布点击模块卡写入）。
 *
 *   ┌ MOD-01 · Claude 主控 · 参数配置
 *   ├ 当前运行路由（run.route）/ 下次编排（roles.*.default + routePins）
 *   ├ 别名（alias · display）     — 禁用 / U-01 锁定的别名置灰并说明原因
 *   ├ Effort                       — 别名缺档、verified = pending 的档位置灰并说明原因
 *   ├ 节点                         — 只列同厂商节点（Claude 永不含 local-win）；未启用 / 离线置灰
 *   ├ 底层派发指令预览             — aliases_preview（运行期占位符原样显示）
 *   └ 保存为手动锁定（settings_update{ routeMode: 'manual', routePins }）· 清除此角色锁定
 */

import { useEffect, useId, useMemo, useState } from 'react';
import { Lock, RotateCcw, Save, TriangleAlert } from 'lucide-react';
import { Icon } from '../Icon';
import type { AliasSnapshot, Effort, Role, RoleView } from '../../ipc/types';
import {
  formatCommandLine,
  toPreviewRequest,
  useAliasesPreview,
  useAliasesStore,
  type PreviewSelection,
} from '../../state/aliases';
import { useCliStatusStore } from '../../state/cliStatus';
import type { DrawerPanelProps } from '../../state/drawerRegistry';
import { useOrchestrationStore } from '../../state/orchestration';
import { useWorkspaceStore } from '../../state/projects';
import { toast } from '../../state/toast';
import { useOrchComposerStore } from '../composer/orchComposerStore';
import {
  BAY_MODE_LABEL,
  NODE_SPECS,
  ROLE_DOT,
  bayFromDefaults,
  bayFromRun,
  isPinned,
  pickCanvasRuns,
  type RoleBay,
} from './canvasModel';
import { useCanvasStore } from './canvasStore';
import {
  aliasChoices,
  effortChoices,
  findRoleView,
  initialDraft,
  isSelectable,
  nodeChoices,
  pinsWith,
  pinsWithout,
  reconcileDraft,
  samePin,
  type ChoiceOption,
} from './nodeConfigModel';
import { saveRouteSettings } from './routeSettings';

function bayLine(bay: RoleBay): string {
  if (bay.status !== 'ready') return bay.status === 'loading' ? '读取中…' : '未记录';
  const mode = bay.mode ? ` · ${BAY_MODE_LABEL[bay.mode]}` : '';
  return `${bay.alias} · ${bay.effort} @ ${bay.location ?? bay.node}${mode}`;
}

interface ChoiceGroupProps<V extends string> {
  name: string;
  label: string;
  options: readonly ChoiceOption<V>[];
  value: string;
  onChange: (value: V) => void;
}

function ChoiceGroup<V extends string>({ name, label, options, value, onChange }: ChoiceGroupProps<V>) {
  const labelId = useId();
  const reasonsId = useId();
  const disabled = options.filter((option) => option.disabled);
  const current = options.find((option) => option.value === value) ?? null;
  return (
    <div className="nd-field" data-field={name}>
      <div className="nd-label" id={labelId}>
        {label}
      </div>
      <div className="choice-grid" role="group" aria-labelledby={labelId} data-choice={name}>
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            className={`choice-btn${option.value === value ? ' active' : ''}`}
            aria-pressed={option.value === value}
            disabled={option.disabled}
            data-value={option.value}
            title={option.reason ?? option.note ?? undefined}
            aria-describedby={option.disabled ? reasonsId : undefined}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
        {options.length === 0 && <span className="nd-empty">没有可选项</span>}
      </div>
      {current && !current.disabled && current.note && <p className="nd-note">{current.note}</p>}
      {current?.disabled && (
        <p className="nd-note is-warn" role="note">
          <Icon icon={TriangleAlert} size="xs" />
          当前取值不可用：{current.reason}
        </p>
      )}
      {disabled.length > 0 && (
        <ul className="nd-reasons" id={reasonsId} aria-label={`${label} · 置灰原因`}>
          {disabled.map((option) => (
            <li key={option.value} data-value={option.value}>
              <code>{option.value}</code>
              <span>{option.reason}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface NodeConfigFormProps {
  role: Role;
  roleView: RoleView;
  snapshot: AliasSnapshot;
}

function NodeConfigForm({ role, roleView, snapshot }: NodeConfigFormProps) {
  const statuses = useCliStatusStore((state) => state.nodes);
  const routeMode = useOrchComposerStore((state) => state.routeMode);
  const pins = useOrchComposerStore((state) => state.routePins);
  const sessionId = useWorkspaceStore((state) => state.activeSessionId);
  const runs = useOrchestrationStore((state) => state.runs);
  const pin = pins[role];
  const [draft, setDraft] = useState<PreviewSelection>(() => initialDraft(snapshot, roleView, pin, statuses));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const previewTitleId = useId();

  const aliases = useMemo(() => aliasChoices(snapshot, roleView), [snapshot, roleView]);
  const efforts = useMemo(() => effortChoices(snapshot, roleView, draft.alias), [snapshot, roleView, draft.alias]);
  const nodes = useMemo(
    () => nodeChoices(snapshot, roleView, draft.alias, statuses),
    [snapshot, roleView, draft.alias, statuses],
  );
  const valid =
    isSelectable(aliases, draft.alias) && isSelectable(efforts, draft.effort) && isSelectable(nodes, draft.node);
  const unchanged = routeMode === 'manual' && samePin(pin, draft);
  const preview = useAliasesPreview(valid ? toPreviewRequest(draft) : null);

  const run = useMemo(() => {
    const picked = pickCanvasRuns(runs, sessionId);
    return picked.current ?? picked.latest;
  }, [runs, sessionId]);
  const runBay = run ? bayFromRun(run, role, snapshot) : null;
  const nextBay = bayFromDefaults(snapshot, false, role, routeMode, pins);

  const save = async (): Promise<void> => {
    if (!valid || saving) return;
    setSaving(true);
    setSaveError(null);
    const selection = draft;
    const result = await saveRouteSettings({
      routeMode: 'manual',
      routePins: pinsWith(useOrchComposerStore.getState().routePins, selection),
    });
    setSaving(false);
    if (result.ok) {
      toast.success(`${NODE_SPECS[role].title} 已手动锁定`, {
        message: `${selection.alias} · ${selection.effort} @ ${selection.node}（下次「编排」发送时生效）`,
      });
    } else {
      setSaveError(`${result.error.code} · ${result.error.message}`);
      toast.error('节点锁定未保存', { message: result.error.message, code: result.error.code });
    }
  };

  const clearPin = async (): Promise<void> => {
    if (saving) return;
    setSaving(true);
    setSaveError(null);
    const current = useOrchComposerStore.getState();
    const result = await saveRouteSettings({ routeMode: current.routeMode, routePins: pinsWithout(current.routePins, role) });
    setSaving(false);
    if (result.ok) {
      toast.success(`已清除 ${NODE_SPECS[role].title} 的锁定`, { message: '该角色恢复按路由模式取值（下次「编排」发送时生效）。' });
    } else {
      setSaveError(`${result.error.code} · ${result.error.message}`);
      toast.error('清除锁定失败', { message: result.error.message, code: result.error.code });
    }
  };

  return (
    <>
      <dl className="nd-summary">
        {runBay && (
          <div>
            <dt>本次运行</dt>
            <dd data-field="run-route">{bayLine(runBay)}</dd>
          </div>
        )}
        <div>
          <dt>下次编排</dt>
          <dd data-field="next-route">{bayLine(nextBay)}</dd>
        </div>
      </dl>

      {role === 'claude' && (
        <p className="nd-lock">
          <Icon icon={Lock} size="xs" />
          策略锁定：Claude 当前只经远端节点运行，本机节点不会出现在可选列表。
        </p>
      )}

      <ChoiceGroup
        name="alias"
        label="别名（alias · display）"
        options={aliases}
        value={draft.alias}
        onChange={(alias) => setDraft((prev) => reconcileDraft(snapshot, roleView, { ...prev, alias }, statuses))}
      />
      <ChoiceGroup<Effort>
        name="effort"
        label="Effort"
        options={efforts}
        value={draft.effort}
        onChange={(effort) => setDraft((prev) => ({ ...prev, effort }))}
      />
      <ChoiceGroup
        name="node"
        label="节点（只列同厂商节点）"
        options={nodes}
        value={draft.node}
        onChange={(node) => setDraft((prev) => ({ ...prev, node }))}
      />

      <section className="nd-preview" aria-labelledby={previewTitleId}>
        <div className="nd-label" id={previewTitleId}>
          底层派发指令预览
        </div>
        {!valid ? (
          <p className="nd-status">当前选择包含置灰项，无法生成派发指令预览。</p>
        ) : preview.status === 'error' ? (
          <p className="nd-status is-err" role="alert">
            预览失败（{preview.error?.code ?? '未记录'}）：{preview.error?.message ?? ''}
          </p>
        ) : preview.preview ? (
          <>
            <pre className="code-box" data-testid="node-command-preview" aria-busy={preview.status === 'loading'}>
              {formatCommandLine(preview.preview)}
            </pre>
            <dl className="nd-preview-meta">
              <div>
                <dt>prompt 投递</dt>
                <dd>{preview.preview.promptDelivery}</dd>
              </div>
              <div>
                <dt>可执行</dt>
                <dd>{preview.preview.resolvedPath ?? '未记录'}</dd>
              </div>
              <div>
                <dt>剥离环境变量</dt>
                <dd>{preview.preview.envRemoved.length}</dd>
              </div>
            </dl>
            {preview.preview.warnings.length > 0 && (
              <ul className="nd-warnings">
                {preview.preview.warnings.map((warning) => (
                  <li key={warning}>
                    <Icon icon={TriangleAlert} size="xs" />
                    {warning}
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <p className="nd-status" aria-busy="true">
            正在生成派发指令预览…
          </p>
        )}
      </section>

      <div className="nd-actions">
        <button
          type="button"
          className="btn-solid btn-sm"
          disabled={!valid || saving || unchanged}
          title={unchanged ? '与当前锁定一致' : '写入 Settings.routePins，并切换为手动模式'}
          onClick={() => void save()}
        >
          <Icon icon={Save} size="xs" />
          {saving ? '保存中…' : '保存为手动锁定'}
        </button>
        {isPinned(pin) && (
          <button type="button" className="btn-subtle btn-sm" disabled={saving} onClick={() => void clearPin()}>
            <Icon icon={RotateCcw} size="xs" />
            清除此角色锁定
          </button>
        )}
      </div>
      {saveError && (
        <p className="nd-status is-err" role="alert">
          保存失败：{saveError}
        </p>
      )}
      <p className="nd-foot">锁定写入 Settings（routeMode = manual · routePins）；当前运行仍按启动时的路由执行。</p>
    </>
  );
}

export function NodeConfigDrawer({ close }: DrawerPanelProps) {
  const role = useCanvasStore((state) => state.selectedRole);
  const status = useAliasesStore((state) => state.status);
  const snapshot = useAliasesStore((state) => state.snapshot);
  const error = useAliasesStore((state) => state.error);
  const titleId = useId();

  useEffect(() => {
    void useAliasesStore.getState().load();
  }, []);

  if (role === null) {
    return (
      <div className="node-drawer is-empty" data-testid="node-config-drawer">
        <div className="drawer-empty">
          <strong>未选择节点</strong>
          <p>在编排画布上点击角色模块卡即可配置模型、思考强度与设备。</p>
          <button type="button" className="btn-subtle btn-sm" onClick={close}>
            关闭
          </button>
        </div>
      </div>
    );
  }

  const spec = NODE_SPECS[role];
  const roleView = snapshot ? findRoleView(snapshot, role) : null;
  return (
    <section className="node-drawer" aria-labelledby={titleId} data-role={role} data-testid="node-config-drawer">
      <header className="nd-head">
        <h3 id={titleId}>
          <span className={`dot ${ROLE_DOT[role]}`} aria-hidden="true" />
          <span>
            {spec.modId} · {spec.title} · 参数配置
          </span>
        </h3>
        <p className="nd-sub">{spec.desc}</p>
      </header>
      {snapshot === null ? (
        <p className="nd-status" aria-busy={status === 'loading' || status === 'idle'}>
          {error ? `别名快照读取失败（${error.code}）：${error.message}` : '正在读取别名快照…'}
        </p>
      ) : roleView === null ? (
        <p className="nd-status">别名快照中没有角色 {role}（未记录）。</p>
      ) : (
        <NodeConfigForm key={`${role}:${snapshot.revision}`} role={role} roleView={roleView} snapshot={snapshot} />
      )}
    </section>
  );
}
