/**
 * 「添加自定义 CLI」声明式 3 步向导（V1.1 · DriverSpec v1 · docs/V1.1/architecture.html §03.2 / ADR-11）。
 *
 *   ① 工具与命令：显示名称 · 唯一标识（随名称自动生成，可改）· 可执行命令 · 版本检测参数（默认 --version）·
 *      模型列表参数（可选）· 登录检测参数（可选）
 *   ② 调用方式与解析：基础参数 · 提示词传入方式（标准输入 / 命令行参数 / 临时文件 + 参数名）· 思考强度传递（可选）·
 *      输出解析方式 · 默认模型 · 需透传的凭据变量名（仅建议，是否透传由安全策略白名单决定）· 高级参数
 *   ③ 体检与连通试跑：保存（driver_upsert）后自动零消耗体检（driver_probe live = false），展示解析路径、版本、
 *      登录状态与自报模型；「实测连通」必须在展开的确认区中再次确认后才调用 live = true（消耗少量额度）。
 *
 * - 由 CustomDriversPanel / 初始化向导以 React.lazy 按需加载（独立 chunk，FA-13）；以 portal 渲染为独立模态：
 *   role="dialog" + aria-modal，Tab 在向导内循环，Esc 关闭（先收起确认区），按键不再冒泡到外层模态。
 * - 校验规则与后端 DriverSpec::validate 一致，提示为自然中文；颜色只来自 tokens（FA-01）。
 * - 放置规则要求确认（M1-F04-A）：不再当作「体检请求没有完成」展示（不进入 probeErrors），改用统一的
 *   PlacementConfirmPanel（ConfirmGate）；确认后只用冻结的体检请求附服务端 confirm 重发。携票重发被判定失效时转
 *   「确认已过期 / 确认内容已变化」，只有用户点击「重新提交以获取最新确认」才以同一冻结请求不附确认发送一次，绝不自动重发。
 *   切换项目 / 会话 / 运行或重新保存该工具后确认立即失效；离开第 3 步或关闭向导即放弃挂起的确认。
 */

import { Suspense, lazy, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, ArrowRight, Check, RefreshCw, Terminal, X, Zap } from 'lucide-react';
import { Icon } from '../Icon';
import type { AppError } from '../../ipc/errors';
import type { CustomDriver, DriverEffort, DriverPromptMode, ParserId } from '../../ipc/types';
import {
  CUSTOM_PARSERS,
  EFFORT_MODES,
  EFFORT_SEPARATORS,
  PROMPT_MODES,
  draftToSpec,
  emptyDraft,
  slugifyDriverId,
  specToDraft,
  validateDraftStep,
  type DraftErrors,
  type DraftField,
  type DriverDraft,
} from '../../state/customDriverDraft';
import { driverProbeTone, revokeProbePlacement, useCustomDriversStore } from '../../state/customDrivers';
import { isPlacementOpen } from '../../state/preflight';
import '../../styles/policy.css';

/** 放置确认面板（统一 ConfirmGate）：独立 chunk，只在体检 / 实测连通收到放置挑战时加载（AD-20）。 */
const PlacementConfirmPanel = lazy(() => import('../composer/PlacementConfirmPanel'));

export const WIZARD_STEPS = ['工具与命令', '调用方式与解析', '体检与连通试跑'] as const;

export const PROMPT_MODE_LABEL: Readonly<Record<DriverPromptMode, string>> = {
  stdin: '标准输入',
  arg: '命令行参数',
  'file-ref': '临时文件',
  pointer: '文件指引',
};

const PROMPT_FLAG_HINT: Readonly<Record<DriverPromptMode, string>> = {
  stdin: '可选：例如 -，表示从标准输入读取提示词',
  arg: '可选：例如 --message，提示词作为它的值；留空则直接作为最后一个参数',
  'file-ref': '可选：例如 --file，后面跟随临时提示词文件的路径',
  pointer: '可选：命令行只传一句简短指引，提示工具去读取工作目录中的提示词文件',
};

export const EFFORT_MODE_LABEL: Readonly<Record<DriverEffort['mode'], string>> = {
  none: '不传递',
  args: '附加参数',
  'model-suffix': '模型名后缀',
  env: '环境变量',
};

export const PARSER_LABEL: Readonly<Record<ParserId, string>> = {
  'plain-text': '纯文本（逐行输出）',
  'jsonl-text': 'JSON Lines（每行一个 JSON）',
  'claude-stream-json': '流式 JSON（Claude Code 格式）',
  'agy-stream-json': '流式 JSON（Gemini / Antigravity 格式）',
  'codex-exec-json': '事件 JSON（Codex 格式）',
  'transport-events': '远端传输事件',
};

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/** 体检 / 保存失败的自然中文说明（不显示裸错误码）。 */
export function describeDriverError(error: { code: string; message: string } | null | undefined): string | null {
  if (!error) return null;
  const message = error.message.toLowerCase();
  switch (error.code) {
    case 'EXECUTABLE_NOT_FOUND':
      return '没有找到这个命令。请确认工具已安装、在终端中可以直接运行，或改填完整路径。';
    case 'PLACEMENT_RULE_DENIED':
      return '当前放置规则禁止运行此工具，可在「安全策略」页中检查规则。';
    case 'CONFIRMATION_REQUIRED':
      // 放置规则的确认挑战由确认区单独处理（不经这里）；其余原因的确认要求只做说明
      return '在此设备上运行此工具需要先确认，请重新体检后在确认区中核对。';
    case 'CONFIRM_DIGEST_MISMATCH':
      return '之前的确认已失效，请重新体检以获取最新确认。';
    case 'PROCESS_TIMEOUT':
      return '工具在规定时间内没有响应，请检查网络、登录状态或调大超时时间。';
    case 'PROCESS_EXIT_NONZERO':
      return '工具运行后返回了错误，请检查参数是否正确、是否已登录。';
    case 'PROCESS_SPAWN_FAILED':
      return '无法启动这个命令，请检查路径与执行权限。';
    case 'UNSAFE_ARGUMENT':
      return '命令或参数中包含不安全的字符，请删除 & | ; < > 等符号后重试。';
    case 'MODEL_UNVERIFIED':
      return '还没有可用的模型：请填写默认模型，或填写模型列表参数后重新体检。';
    case 'INVALID_ARGUMENT':
      if (message.includes('conflict')) return '唯一标识与已有的工具或模型重名，请返回第 1 步修改。';
      if (message.includes('reserved') || message.includes('identity')) return '唯一标识不可用（可能被内置工具占用），请返回第 1 步修改。';
      if (message.includes('--version')) return '版本检测参数需以 --version 开头。';
      if (message.includes('effort')) return '思考强度的传递设置不正确，请返回第 2 步检查。';
      if (message.includes('prompt')) return '提示词参数名不正确，请返回第 2 步检查。';
      return '配置未通过校验，请返回检查各项参数。';
    default:
      return '操作没有成功，请稍后重试；如果持续失败，可在开发者模式中查看诊断信息。';
  }
}

interface FieldProps {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  optional?: boolean;
  children: ReactNode;
}

function Field({ id, label, hint, error, optional = false, children }: FieldProps) {
  return (
    <div className={`cdw-field${error ? ' has-error' : ''}`}>
      <label className="cdw-label" htmlFor={id}>
        {label}
        {optional && <span className="cdw-optional">可选</span>}
      </label>
      {children}
      {error ? (
        <span className="cdw-error" id={`${id}-msg`} role="alert">
          {error}
        </span>
      ) : hint ? (
        <span className="cdw-hint" id={`${id}-msg`}>
          {hint}
        </span>
      ) : null}
    </div>
  );
}

export interface CustomDriverWizardProps {
  /** 编辑已有自定义 CLI（缺省 = 新建）。 */
  driver?: CustomDriver | null;
  /** 已被占用的标识（内置工具、模型别名、其他自定义 CLI）。 */
  takenIds: readonly string[];
  onClose: () => void;
  /** 保存成功（第 3 步自动保存）后回调。 */
  onSaved?: (driver: CustomDriver) => void;
}

export function CustomDriverWizard({ driver = null, takenIds, onClose, onSaved }: CustomDriverWizardProps) {
  const base = useId();
  const titleId = `${base}-title`;
  const boxRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [draft, setDraft] = useState<DriverDraft>(() => (driver ? specToDraft(driver.spec) : emptyDraft()));
  const [errors, setErrors] = useState<DraftErrors>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<AppError | null>(null);
  const [savedId, setSavedId] = useState<string | null>(driver?.spec.id ?? null);
  const [confirmLive, setConfirmLive] = useState(false);
  const [restoreTarget] = useState<HTMLElement | null>(() =>
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  /**
   * 生命周期：alive = 仍挂载；seq = 「保存并体检」的请求代次（再次提交、返回上一步、卸载即递增，只有最新一次提交的保存结果才
   * 继续）；probed = 本向导已发起且尚未撤销（离开第 3 步即撤销并清空）体检的工具 ID。
   */
  const life = useRef({ alive: true, seq: 0, probed: null as string | null });

  const upsert = useCustomDriversStore((state) => state.upsert);
  const probeDriver = useCustomDriversStore((state) => state.probe);
  const probe = useCustomDriversStore((state) => (savedId ? state.probes[savedId] : undefined));
  const probing = useCustomDriversStore((state) => (savedId ? state.probing[savedId] : undefined));
  const probeError = useCustomDriversStore((state) => (savedId ? state.probeErrors[savedId] : undefined));
  // 放置规则要求确认：独立于 probeErrors，由统一的确认区展示（挑战 / 已失效 / 已收敛）
  const placement = useCustomDriversStore((state) => (savedId ? state.placements[savedId] : undefined));
  const placementBusy = placement?.busy === true;
  const placementOpen = isPlacementOpen(placement);
  // 确认待处理 / 携票重发在途：体检与实测连通按钮锁定
  const placementLocked = placementBusy || placementOpen;
  const placementLockTitle = placementOpen ? '请先在确认区中确认或放弃' : undefined;

  const editingId = driver?.spec.id ?? null;
  const taken = useMemo(() => takenIds.filter((id) => id !== editingId), [takenIds, editingId]);
  const fieldId = (field: DraftField): string => `${base}-${field}`;

  // 打开即聚焦第一个输入；关闭后焦点回到触发按钮
  useEffect(() => {
    bodyRef.current?.querySelector<HTMLElement>('input, select, textarea, button')?.focus();
  }, [step]);
  useEffect(
    () => () => {
      if (restoreTarget && restoreTarget.isConnected) restoreTarget.focus();
    },
    [restoreTarget],
  );
  // 确认区只在第 3 步出现：离开第 3 步、换成另一个工具或关闭向导时直接撤销体检槽位所有权（M03）——挂起的确认随之放弃，
  // 尚未返回的体检 / 携票重发迟到时静默丢弃，不会在向导关闭后再发布确认或写入结果
  useEffect(() => {
    if (step !== 3 || savedId === null) return undefined;
    const id = savedId;
    const current = life.current;
    return () => {
      // 撤销即交还本向导的体检所有权（R4 · M03）：之后卸载不再按 ID 跨代撤销他人后来新建的同 ID 体检槽位
      current.probed = null;
      revokeProbePlacement(id);
    };
  }, [step, savedId]);
  // 生命周期（R3 · M03）：卸载即标记离场并作废在途的「保存并体检」——新建工具保存返回前 savedId 仍为 null，上面的清理无从得知
  // 将要生成的 ID；迟到的保存结果据此不再设置状态、不发起体检（见 saveAndProbe）。本向导已发起且尚未撤销的体检一并撤销槽位
  // （savedId 尚未提交渲染时同样覆盖）。
  useEffect(() => {
    const current = life.current;
    current.alive = true;
    return () => {
      current.alive = false;
      current.seq += 1;
      if (current.probed !== null) revokeProbePlacement(current.probed);
    };
  }, []);

  const update = <K extends DraftField>(field: K, value: DriverDraft[K]): void => {
    setDraft((current) => {
      const next: DriverDraft = { ...current, [field]: value };
      if (field === 'displayName' && !current.idTouched && editingId === null) {
        next.id = slugifyDriverId(String(value), taken);
      }
      if (field === 'id') next.idTouched = true;
      return next;
    });
    if (errors[field]) setErrors((current) => ({ ...current, [field]: undefined }));
  };

  const inputProps = (field: DraftField) => ({
    id: fieldId(field),
    'aria-invalid': errors[field] ? true : undefined,
    'aria-describedby': `${fieldId(field)}-msg`,
  });

  const focusFirstError = (found: DraftErrors): void => {
    const first = (Object.keys(found) as DraftField[]).find((key) => found[key]);
    if (!first) return;
    setTimeout(() => document.getElementById(fieldId(first))?.focus(), 0);
  };

  const saveAndProbe = async (): Promise<void> => {
    const seq = ++life.current.seq;
    setSaving(true);
    setSaveError(null);
    setConfirmLive(false);
    const result = await upsert(draftToSpec(draft), driver ? driver.enabled : true);
    // 保存返回前已关闭 / 卸载向导或已切离（返回上一步、再次提交）：立即结束——不写任何状态 / 错误 / 结果、不回调、不发起体检。
    // 本次流程既未发起体检也未占用槽位，绝不撤销同 ID 的槽位（他人之后发起的体检照常进行，R4 · M03）
    if (!life.current.alive || seq !== life.current.seq) return;
    setSaving(false);
    if (!result.ok) {
      setSaveError(result.error);
      return;
    }
    setSavedId(result.value.spec.id);
    onSaved?.(result.value);
    life.current.probed = result.value.spec.id;
    await probeDriver(result.value.spec.id, { live: false });
  };

  const goNext = (): void => {
    if (step === 3) return;
    const found = validateDraftStep(draft, step, { taken, editingId });
    if (Object.values(found).some(Boolean)) {
      setErrors(found);
      focusFirstError(found);
      return;
    }
    setErrors({});
    if (step === 1) {
      setStep(2);
      return;
    }
    setStep(3);
    void saveAndProbe();
  };

  const goBack = (): void => {
    if (step === 1 || saving) return;
    life.current.seq += 1;
    setConfirmLive(false);
    setStep(step === 3 ? 2 : 1);
  };

  const runLive = (): void => {
    if (!savedId || probing) return;
    setConfirmLive(false);
    const model = draft.defaultModel.trim() || probe?.models[0] || null;
    void probeDriver(savedId, { live: true, model });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // 向导是独立模态：按键不再冒泡到外层「设备与模型」或初始化向导
    event.stopPropagation();
    if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (confirmLive) setConfirmLive(false);
      else onClose();
      return;
    }
    if (event.key !== 'Tab' || !boxRef.current) return;
    const items = Array.from(boxRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const tone = driverProbeTone(probe, probing !== undefined);
  const probeText = describeDriverError(probe?.error ?? null);

  const stepOne = (
    <div className="cdw-grid">
      <Field id={fieldId('displayName')} label="显示名称" hint="在设备列表与角色分配中显示，例如 Aider" error={errors.displayName}>
        <input
          {...inputProps('displayName')}
          className="pol-input"
          value={draft.displayName}
          maxLength={128}
          placeholder="例如 Aider"
          onChange={(event) => update('displayName', event.target.value)}
        />
      </Field>
      <Field
        id={fieldId('id')}
        label="唯一标识"
        hint={editingId ? '已保存的工具不能修改标识' : '只能包含小写字母、数字和 . _ -；默认根据名称自动生成'}
        error={errors.id}
      >
        <input
          {...inputProps('id')}
          className="pol-input mono"
          value={draft.id}
          maxLength={64}
          spellCheck={false}
          readOnly={editingId !== null}
          placeholder="例如 aider"
          onChange={(event) => update('id', event.target.value.trim().toLowerCase())}
        />
      </Field>
      <Field id={fieldId('command')} label="可执行命令" hint="命令名（需在 PATH 中）或完整路径，例如 aider" error={errors.command}>
        <input
          {...inputProps('command')}
          className="pol-input mono"
          value={draft.command}
          spellCheck={false}
          placeholder="例如 aider"
          onChange={(event) => update('command', event.target.value)}
        />
      </Field>
      <Field id={fieldId('versionArgs')} label="版本检测参数" hint="只读取版本号，不消耗额度" error={errors.versionArgs}>
        <input
          {...inputProps('versionArgs')}
          className="pol-input mono"
          value={draft.versionArgs}
          spellCheck={false}
          onChange={(event) => update('versionArgs', event.target.value)}
        />
      </Field>
      <Field
        id={fieldId('listModelsArgs')}
        label="模型列表参数"
        optional
        hint="填写后，体检时会让工具自报可用模型，例如 --list-models"
        error={errors.listModelsArgs}
      >
        <input
          {...inputProps('listModelsArgs')}
          className="pol-input mono"
          value={draft.listModelsArgs}
          spellCheck={false}
          placeholder="例如 --list-models"
          onChange={(event) => update('listModelsArgs', event.target.value)}
        />
      </Field>
      <Field
        id={fieldId('authCheckArgs')}
        label="登录检测参数"
        optional
        hint="用于确认是否已登录，不会调用模型"
        error={errors.authCheckArgs}
      >
        <input
          {...inputProps('authCheckArgs')}
          className="pol-input mono"
          value={draft.authCheckArgs}
          spellCheck={false}
          placeholder="例如 auth status"
          onChange={(event) => update('authCheckArgs', event.target.value)}
        />
      </Field>
    </div>
  );

  const stepTwo = (
    <div className="cdw-grid">
      <Field
        id={fieldId('baseArgs')}
        label="基础参数"
        optional
        hint="每次调用都会带上；可用 {model} 代表模型、{effort} 代表思考强度"
        error={errors.baseArgs}
      >
        <input
          {...inputProps('baseArgs')}
          className="pol-input mono"
          value={draft.baseArgs}
          spellCheck={false}
          placeholder="例如 --yes-always --model {model}"
          onChange={(event) => update('baseArgs', event.target.value)}
        />
      </Field>
      <div className="cdw-field">
        <span className="cdw-label" id={`${base}-prompt-label`}>
          提示词传入方式
        </span>
        <div className="pol-seg" role="radiogroup" aria-labelledby={`${base}-prompt-label`}>
          {PROMPT_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={draft.promptMode === mode}
              className={`pol-seg-opt${draft.promptMode === mode ? ' is-on' : ''}`}
              data-mode={mode}
              onClick={() => update('promptMode', mode)}
            >
              {PROMPT_MODE_LABEL[mode]}
            </button>
          ))}
        </div>
      </div>
      <Field id={fieldId('promptFlag')} label="提示词参数名" optional hint={PROMPT_FLAG_HINT[draft.promptMode]} error={errors.promptFlag}>
        <input
          {...inputProps('promptFlag')}
          className="pol-input mono"
          value={draft.promptFlag}
          spellCheck={false}
          onChange={(event) => update('promptFlag', event.target.value)}
        />
      </Field>
      <Field id={fieldId('effortMode')} label="思考强度传递" optional hint="工具支持调节推理强度时再设置">
        <select
          {...inputProps('effortMode')}
          className="pol-input"
          value={draft.effortMode}
          onChange={(event) => update('effortMode', event.target.value as DriverEffort['mode'])}
        >
          {EFFORT_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {EFFORT_MODE_LABEL[mode]}
            </option>
          ))}
        </select>
      </Field>
      {draft.effortMode === 'args' && (
        <Field id={fieldId('effortArgs')} label="思考强度参数" hint="可用 {effort} 代表强度档位，例如 --effort {effort}" error={errors.effortArgs}>
          <input
            {...inputProps('effortArgs')}
            className="pol-input mono"
            value={draft.effortArgs}
            spellCheck={false}
            placeholder="例如 --effort {effort}"
            onChange={(event) => update('effortArgs', event.target.value)}
          />
        </Field>
      )}
      {draft.effortMode === 'model-suffix' && (
        <Field id={fieldId('effortSeparator')} label="模型名与强度的连接符" hint="例如 model-high 使用 -" error={errors.effortSeparator}>
          <select
            {...inputProps('effortSeparator')}
            className="pol-input mono"
            value={draft.effortSeparator}
            onChange={(event) => update('effortSeparator', event.target.value)}
          >
            {EFFORT_SEPARATORS.map((separator) => (
              <option key={separator} value={separator}>
                {separator}
              </option>
            ))}
          </select>
        </Field>
      )}
      {draft.effortMode === 'env' && (
        <Field id={fieldId('effortEnv')} label="强度环境变量名" hint="需以 _EFFORT 结尾，例如 MYCLI_EFFORT" error={errors.effortEnv}>
          <input
            {...inputProps('effortEnv')}
            className="pol-input mono"
            value={draft.effortEnv}
            spellCheck={false}
            onChange={(event) => update('effortEnv', event.target.value)}
          />
        </Field>
      )}
      <Field id={fieldId('outputParser')} label="输出解析方式" hint="不确定时选择纯文本" error={errors.outputParser}>
        <select
          {...inputProps('outputParser')}
          className="pol-input"
          value={draft.outputParser}
          onChange={(event) => update('outputParser', event.target.value as ParserId)}
        >
          {CUSTOM_PARSERS.map((parser) => (
            <option key={parser} value={parser}>
              {PARSER_LABEL[parser]}
            </option>
          ))}
        </select>
      </Field>
      <Field id={fieldId('defaultModel')} label="默认模型" optional hint="体检未发现模型时使用" error={errors.defaultModel}>
        <input
          {...inputProps('defaultModel')}
          className="pol-input mono"
          value={draft.defaultModel}
          spellCheck={false}
          onChange={(event) => update('defaultModel', event.target.value)}
        />
      </Field>
      <Field
        id={fieldId('envNames')}
        label="需透传的凭据变量名"
        optional
        hint="仅作建议，例如 OPENAI_API_KEY；是否真正透传由「安全策略」中的白名单决定"
        error={errors.envNames}
      >
        <input
          {...inputProps('envNames')}
          className="pol-input mono"
          value={draft.envNames}
          spellCheck={false}
          onChange={(event) => update('envNames', event.target.value)}
        />
      </Field>
      <details className="cdw-advanced">
        <summary>高级参数</summary>
        <div className="cdw-grid">
          <Field id={fieldId('readonlyArgs')} label="只读模式附加参数" optional error={errors.readonlyArgs}>
            <input
              {...inputProps('readonlyArgs')}
              className="pol-input mono"
              value={draft.readonlyArgs}
              spellCheck={false}
              placeholder="例如 --dry-run"
              onChange={(event) => update('readonlyArgs', event.target.value)}
            />
          </Field>
          <Field
            id={fieldId('writeArgs')}
            label="可写模式附加参数"
            optional
            hint="留空表示该工具不参与写入步骤"
            error={errors.writeArgs}
          >
            <input
              {...inputProps('writeArgs')}
              className="pol-input mono"
              value={draft.writeArgs}
              spellCheck={false}
              onChange={(event) => update('writeArgs', event.target.value)}
            />
          </Field>
          <Field id={fieldId('timeoutSec')} label="超时（秒）" error={errors.timeoutSec}>
            <input
              {...inputProps('timeoutSec')}
              className="pol-input mono"
              inputMode="numeric"
              value={draft.timeoutSec}
              onChange={(event) => update('timeoutSec', event.target.value)}
            />
          </Field>
          <Field id={fieldId('maxConcurrent')} label="并发上限" error={errors.maxConcurrent}>
            <input
              {...inputProps('maxConcurrent')}
              className="pol-input mono"
              inputMode="numeric"
              value={draft.maxConcurrent}
              onChange={(event) => update('maxConcurrent', event.target.value)}
            />
          </Field>
        </div>
      </details>
    </div>
  );

  const authText = probe?.authenticated === true ? '已登录' : probe?.authenticated === false ? '需要先登录' : '未检测';

  /** 第 3 步的状态标题：放置确认（挑战 / 已失效 / 携票重发在途）优先于普通的体检失败说明。 */
  const probeHeadline =
    probing === 'passive'
      ? '正在体检（只执行版本命令，不消耗额度）…'
      : probing === 'live'
        ? '正在实测连通…'
        : placementBusy
          ? '已确认，正在按发起时的请求继续…'
          : placementOpen && placement?.phase.kind === 'invalidated'
            ? '之前的确认已失效，是否重新提交由你决定'
            : placementOpen
              ? '需要你确认后才能继续'
              : probeError
                ? '体检请求没有完成'
                : !probe
                  ? '等待体检'
                  : tone === 'ok'
                    ? '体检通过，可以在编排中使用'
                    : tone === 'idle'
                      ? '没有找到这个工具'
                      : '体检完成，但还需要处理';

  const stepThree = (
    <div className="cdw-result" data-probe-tone={tone}>
      {saving ? (
        <p className="np-status" role="status" aria-busy="true">
          <span className="dot run" aria-hidden="true" /> 正在保存配置…
        </p>
      ) : saveError ? (
        <div className="cdw-save-error" role="alert" data-testid="driver-save-error">
          <strong>保存没有成功</strong>
          <p>{describeDriverError(saveError)}</p>
        </div>
      ) : (
        <>
          <div className="cdw-probe-head">
            <span className={`dot ${tone === 'run' ? 'run pulse' : tone}`} aria-hidden="true" />
            <strong role="status">{probeHeadline}</strong>
          </div>
          {(probeText || probeError) && (
            <p className="cdw-probe-note">{probeText ?? describeDriverError(probeError ?? null)}</p>
          )}
          {placement !== undefined && savedId !== null && (
            <Suspense fallback={null}>
              <PlacementConfirmPanel
                state={placement}
                action={placement.kind === 'live' ? '实测连通' : '体检'}
                target={draft.displayName.trim() || savedId}
              />
            </Suspense>
          )}
          {probe && (
            <dl className="np-kv-grid cdw-kv" aria-label="体检结果">
              <div className="np-kv wide">
                <dt>解析路径</dt>
                <dd className="mono">{probe.resolvedPath ?? '未找到'}</dd>
              </div>
              <div className="np-kv">
                <dt>版本</dt>
                <dd className="mono">{probe.version ?? '—'}</dd>
              </div>
              <div className="np-kv">
                <dt>登录状态</dt>
                <dd>{authText}</dd>
              </div>
              <div className="np-kv wide">
                <dt>自报模型</dt>
                <dd>
                  {probe.models.length > 0 ? (
                    <span className="np-chips" role="list" aria-label="自报模型">
                      {probe.models.map((model) => (
                        <code key={model} className="np-chip" role="listitem">
                          {model}
                        </code>
                      ))}
                    </span>
                  ) : (
                    <span className="np-muted">未发现（可在第 1 步填写模型列表参数，或在第 2 步填写默认模型）</span>
                  )}
                </dd>
              </div>
              {probe.liveOk !== null && (
                <div className="np-kv wide">
                  <dt>实测连通</dt>
                  <dd data-live-ok={String(probe.liveOk)}>{probe.liveOk ? '成功：模型已正常回复' : '未通过'}</dd>
                </div>
              )}
            </dl>
          )}
          <div className="cdw-probe-actions">
            <button
              type="button"
              className="btn-subtle btn-sm"
              disabled={!savedId || probing !== undefined || placementLocked}
              title={placementLockTitle}
              onClick={() => savedId && void probeDriver(savedId, { live: false })}
            >
              <Icon icon={RefreshCw} size="xs" />
              重新体检
            </button>
            <button
              type="button"
              className="btn-subtle btn-sm"
              aria-expanded={confirmLive}
              disabled={!savedId || probing !== undefined || placementLocked || !probe?.resolvedPath}
              title={placementLockTitle}
              onClick={() => setConfirmLive((value) => !value)}
            >
              <Icon icon={Zap} size="xs" />
              实测连通（消耗少量额度）
            </button>
          </div>
          {confirmLive && (
            <div className="np-confirm" role="alertdialog" aria-modal="false" aria-label="确认实测连通">
              <p className="np-confirm-warn">实测连通会用一条极短的提示真实调用一次模型，消耗少量额度。</p>
              <div className="np-confirm-actions">
                <button type="button" className="btn-subtle btn-sm" onClick={() => setConfirmLive(false)}>
                  取消
                </button>
                <button type="button" className="btn-danger btn-sm" onClick={runLive}>
                  <Icon icon={Zap} size="xs" />
                  确认实测连通
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );

  const content = (
    <div
      className="modal-backdrop cdw-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <div
        ref={boxRef}
        className="modal-box cdw-box"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="custom-driver-wizard"
        data-step={step}
        onKeyDown={handleKeyDown}
      >
        <div className="modal-head">
          <div>
            <h2 id={titleId}>
              <Icon icon={Terminal} size="sm" />
              {editingId ? '编辑自定义 CLI' : '添加自定义 CLI'}
            </h2>
            <p>只要工具支持命令行调用（标准输入、参数或文件传入提示词），就能接入算力池并分配给协作角色。</p>
          </div>
          <button type="button" className="icon-btn sm" aria-label="关闭自定义 CLI 向导（Esc）" onClick={onClose}>
            <Icon icon={X} size="sm" />
          </button>
        </div>

        <ol className="cdw-steps" aria-label="向导步骤">
          {WIZARD_STEPS.map((label, index) => {
            const n = index + 1;
            const state = n < step ? 'done' : n === step ? 'current' : 'todo';
            return (
              <li key={label} className={`cdw-step is-${state}`} aria-current={n === step ? 'step' : undefined}>
                <span className="cdw-step-n" aria-hidden="true">
                  {state === 'done' ? <Icon icon={Check} size="xs" /> : n}
                </span>
                {label}
              </li>
            );
          })}
        </ol>

        <div ref={bodyRef} className="cdw-body">
          {step === 1 ? stepOne : step === 2 ? stepTwo : stepThree}
        </div>

        <div className="modal-foot">
          <span className="modal-summary">
            第 {step} / {WIZARD_STEPS.length} 步 · {WIZARD_STEPS[step - 1]}
          </span>
          <div className="modal-actions">
            {step === 1 ? (
              <button type="button" className="btn-subtle btn-sm" onClick={onClose}>
                取消
              </button>
            ) : (
              <button type="button" className="btn-subtle btn-sm" onClick={goBack} disabled={saving}>
                <Icon icon={ArrowLeft} size="xs" />
                上一步
              </button>
            )}
            {step < 3 ? (
              <button type="button" className="btn-ink btn-sm" onClick={goNext}>
                {step === 2 ? '保存并体检' : '下一步'}
                <Icon icon={ArrowRight} size="xs" />
              </button>
            ) : saveError ? (
              <button type="button" className="btn-ink btn-sm" onClick={() => void saveAndProbe()} disabled={saving}>
                重新保存
              </button>
            ) : (
              <button type="button" className="btn-ink btn-sm" onClick={onClose} disabled={saving}>
                完成
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document === 'undefined' ? content : createPortal(content, document.body);
}
