/**
 * 声明式自定义 CLI（V1.1 · DriverSpec v1 · docs/V1.1/architecture.html §03 / ADR-11）。
 *
 * - store：driver_list / driver_upsert / driver_delete / driver_probe 的前端状态（列表、最近一次体检结果、在途标记）。
 *   体检分两种：被动（live = false，只执行 --version / 模型列表 / 登录检测，零额度消耗）与实测连通（live = true，
 *   真实调用一次模型，必须由用户显式确认后才调用）。
 * - 纯函数：向导表单草稿 ⇄ DriverSpec（draftToSpec / specToDraft）、参数串拆分（splitArgs / joinArgs，支持引号）、
 *   唯一标识自动生成（slugifyDriverId）与逐步校验（validateDraftStep，规则与 src-tauri/src/drivers/mod.rs 的
 *   DriverSpec::validate 一致，提示为自然中文）。
 * - 只经 src/ipc/client.ts 访问后端（G0）。
 */

import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { toAppError, type AppError } from '../ipc/errors';
import type {
  CustomDriver,
  DriverEffort,
  DriverProbeResult,
  DriverPromptMode,
  DriverSpec,
  ParserId,
} from '../ipc/types';
import { normalizeEnvNames } from './policy';

/* ───────────────────────── 常量 ───────────────────────── */

/** 后端保留的内置标识（DriverSpec::validate）。 */
export const RESERVED_DRIVER_IDS: readonly string[] = ['agy', 'claude', 'codex', 'mac-bridge', 'custom-deepseek'];

/** 自定义 CLI 可选的输出解析器（mac-bridge-json 只供内置远端通道使用）。 */
export const CUSTOM_PARSERS: readonly ParserId[] = [
  'plain-text',
  'jsonl-text',
  'claude-stream-json',
  'agy-stream-json',
  'codex-exec-json',
];

export const PROMPT_MODES: readonly DriverPromptMode[] = ['stdin', 'arg', 'file-ref'];
export const EFFORT_MODES: readonly DriverEffort['mode'][] = ['none', 'args', 'model-suffix', 'env'];
export const EFFORT_SEPARATORS: readonly string[] = ['-', '_', ':', '.'];

export const DEFAULT_TIMEOUT_SEC = 1800;
export const DEFAULT_MAX_CONCURRENT = 2;

const DRIVER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/;
const UNSAFE_COMMAND_RE = /[&|;<>`$]/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/* ───────────────────────── 参数串 ───────────────────────── */

/** 按空白拆分参数，支持 "双引号" 与 '单引号' 包裹含空格的参数（引号本身不保留）。 */
export function splitArgs(text: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let pending = false;
  for (const ch of text) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      pending = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (pending) {
        out.push(current);
        current = '';
        pending = false;
      }
      continue;
    }
    current += ch;
    pending = true;
  }
  if (pending) out.push(current);
  return out;
}

/** splitArgs 的逆运算（含空白或为空的参数加引号）。 */
export function joinArgs(args: readonly string[] | null | undefined): string {
  if (!args) return '';
  return args
    .map((arg) => {
      if (arg !== '' && !/[\s"']/.test(arg)) return arg;
      return arg.includes('"') ? `'${arg}'` : `"${arg}"`;
    })
    .join(' ');
}

/** 由显示名称生成唯一标识：小写 ASCII、其余字符折叠为 -；避开保留标识与已占用标识。 */
export function slugifyDriverId(name: string, taken: readonly string[] = []): string {
  let slug = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-._]+$/, '')
    .slice(0, 48);
  if (slug === '') slug = 'my-cli';
  let candidate = RESERVED_DRIVER_IDS.includes(slug) ? `${slug}-custom` : slug;
  let n = 2;
  while (taken.includes(candidate)) {
    candidate = `${slug}-${n}`;
    n += 1;
  }
  return candidate.slice(0, 64);
}

/* ───────────────────────── 草稿 ⇄ DriverSpec ───────────────────────── */

export interface DriverDraft {
  displayName: string;
  id: string;
  /** 用户是否手动改过唯一标识（未改过时随显示名称自动生成）。 */
  idTouched: boolean;
  command: string;
  versionArgs: string;
  listModelsArgs: string;
  authCheckArgs: string;
  baseArgs: string;
  promptMode: DriverPromptMode;
  promptFlag: string;
  effortMode: DriverEffort['mode'];
  effortArgs: string;
  effortSeparator: string;
  effortEnv: string;
  outputParser: ParserId;
  envNames: string;
  defaultModel: string;
  readonlyArgs: string;
  writeArgs: string;
  timeoutSec: string;
  maxConcurrent: string;
  /** 编辑时原样保留（向导不提供编辑入口）。 */
  capabilities: string[];
}

export type DraftField = keyof DriverDraft;
export type DraftErrors = Partial<Record<DraftField, string>>;

export function emptyDraft(): DriverDraft {
  return {
    displayName: '',
    id: '',
    idTouched: false,
    command: '',
    versionArgs: '--version',
    listModelsArgs: '',
    authCheckArgs: '',
    baseArgs: '',
    promptMode: 'stdin',
    promptFlag: '',
    effortMode: 'none',
    effortArgs: '',
    effortSeparator: '-',
    effortEnv: '',
    outputParser: 'plain-text',
    envNames: '',
    defaultModel: '',
    readonlyArgs: '',
    writeArgs: '',
    timeoutSec: String(DEFAULT_TIMEOUT_SEC),
    maxConcurrent: String(DEFAULT_MAX_CONCURRENT),
    capabilities: [],
  };
}

function optionalArgs(text: string): string[] | null {
  const args = splitArgs(text);
  return args.length > 0 ? args : null;
}

function effortFromDraft(draft: DriverDraft): DriverEffort {
  switch (draft.effortMode) {
    case 'args':
      return { mode: 'args', args: splitArgs(draft.effortArgs) };
    case 'model-suffix':
      return { mode: 'model-suffix', separator: draft.effortSeparator };
    case 'env':
      return { mode: 'env', name: draft.effortEnv.trim() };
    default:
      return { mode: 'none' };
  }
}

export function draftToSpec(draft: DriverDraft): DriverSpec {
  const versionArgs = splitArgs(draft.versionArgs);
  const writeArgs = draft.writeArgs.trim();
  return {
    version: 1,
    id: draft.id.trim(),
    displayName: draft.displayName.trim(),
    source: 'user',
    command: draft.command.trim(),
    probe: {
      versionArgs: versionArgs.length > 0 ? versionArgs : ['--version'],
      listModelsArgs: optionalArgs(draft.listModelsArgs),
      authCheckArgs: optionalArgs(draft.authCheckArgs),
    },
    invoke: {
      baseArgs: splitArgs(draft.baseArgs),
      promptDelivery: { mode: draft.promptMode, flag: draft.promptFlag.trim() === '' ? null : draft.promptFlag.trim() },
      effortDelivery: effortFromDraft(draft),
      outputParser: draft.outputParser,
      capabilities: [...draft.capabilities],
    },
    profiles: {
      readonly: { extraArgs: splitArgs(draft.readonlyArgs) },
      workspace_write: writeArgs === '' ? null : { extraArgs: splitArgs(writeArgs) },
    },
    defaultModel: draft.defaultModel.trim() === '' ? null : draft.defaultModel.trim(),
    credentialPassthrough: { allowEnvNames: normalizeEnvNames(draft.envNames).names },
    timeoutSec: Number(draft.timeoutSec),
    maxConcurrent: Number(draft.maxConcurrent),
  };
}

export function specToDraft(spec: DriverSpec): DriverDraft {
  const effort = spec.invoke.effortDelivery;
  return {
    displayName: spec.displayName,
    id: spec.id,
    idTouched: true,
    command: spec.command,
    versionArgs: joinArgs(spec.probe.versionArgs),
    listModelsArgs: joinArgs(spec.probe.listModelsArgs),
    authCheckArgs: joinArgs(spec.probe.authCheckArgs),
    baseArgs: joinArgs(spec.invoke.baseArgs),
    promptMode: spec.invoke.promptDelivery.mode,
    promptFlag: spec.invoke.promptDelivery.flag ?? '',
    effortMode: effort.mode,
    effortArgs: effort.mode === 'args' ? joinArgs(effort.args) : '',
    effortSeparator: effort.mode === 'model-suffix' ? effort.separator : '-',
    effortEnv: effort.mode === 'env' ? effort.name : '',
    outputParser: spec.invoke.outputParser,
    envNames: spec.credentialPassthrough.allowEnvNames.join(', '),
    defaultModel: spec.defaultModel ?? '',
    readonlyArgs: joinArgs(spec.profiles.readonly.extraArgs),
    writeArgs: joinArgs(spec.profiles.workspace_write?.extraArgs),
    timeoutSec: String(spec.timeoutSec),
    maxConcurrent: String(spec.maxConcurrent),
    capabilities: [...spec.invoke.capabilities],
  };
}

/* ───────────────────────── 校验 ───────────────────────── */

export interface ValidateOptions {
  /** 已被占用的标识（内置工具、模型别名与其他自定义 CLI）。 */
  taken: readonly string[];
  /** 编辑已有驱动时的原标识（允许保持不变）。 */
  editingId?: string | null;
}

function integerIn(text: string, min: number, max: number): boolean {
  const value = Number(text);
  return /^\d+$/.test(text.trim()) && Number.isInteger(value) && value >= min && value <= max;
}

function argsProblem(text: string, max: number): string | null {
  const args = splitArgs(text);
  if (args.length > max) return `参数最多 ${max} 个`;
  if (args.some((arg) => CONTROL_RE.test(arg) || arg.length > 4096)) return '参数中不能包含控制字符';
  return null;
}

/** 第 1 步（工具与命令）与第 2 步（调用方式与解析）的字段校验；返回空对象表示通过。 */
export function validateDraftStep(draft: DriverDraft, step: 1 | 2, options: ValidateOptions): DraftErrors {
  const errors: DraftErrors = {};
  if (step === 1) {
    const name = draft.displayName.trim();
    if (name === '') errors.displayName = '请填写显示名称';
    else if (name.length > 128 || CONTROL_RE.test(name)) errors.displayName = '显示名称不超过 128 个字符，且不含控制字符';

    const id = draft.id.trim();
    if (id === '') errors.id = '请填写唯一标识';
    else if (!DRIVER_ID_RE.test(id)) errors.id = '唯一标识只能包含小写字母、数字和 . _ -，并以字母或数字开头';
    else if (RESERVED_DRIVER_IDS.includes(id)) errors.id = '这个标识已被内置工具占用，请换一个';
    else if (id !== options.editingId && options.taken.includes(id)) errors.id = '已有同名的工具或模型，请换一个标识';

    const command = draft.command.trim();
    if (command === '') errors.command = '请填写可执行命令或完整路径';
    else if (UNSAFE_COMMAND_RE.test(command) || CONTROL_RE.test(command)) {
      errors.command = '命令中不能包含 & | ; < > ` $ 等特殊字符';
    }

    const version = splitArgs(draft.versionArgs);
    if (version.length > 0 && version[0] !== '--version') {
      errors.versionArgs = '版本检测参数需以 --version 开头（只读取版本号，不消耗额度）';
    } else {
      const problem = argsProblem(draft.versionArgs, 32);
      if (problem) errors.versionArgs = problem;
    }
    const models = argsProblem(draft.listModelsArgs, 32);
    if (models) errors.listModelsArgs = models;
    const auth = argsProblem(draft.authCheckArgs, 32);
    if (auth) errors.authCheckArgs = auth;
    return errors;
  }

  const base = argsProblem(draft.baseArgs, 64);
  if (base) errors.baseArgs = base;
  const flag = draft.promptFlag.trim();
  if (flag !== '' && (!flag.startsWith('-') || /[{}\s]/.test(flag))) errors.promptFlag = '参数名需以 - 开头，例如 --message';
  if (draft.effortMode === 'args') {
    if (splitArgs(draft.effortArgs).length === 0) errors.effortArgs = '请填写思考强度参数，可用 {effort} 代表强度档位';
    else {
      const problem = argsProblem(draft.effortArgs, 32);
      if (problem) errors.effortArgs = problem;
    }
  } else if (draft.effortMode === 'env') {
    const env = draft.effortEnv.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*_EFFORT$/.test(env) || ['PATH', 'COMSPEC'].includes(env.toUpperCase())) {
      errors.effortEnv = '环境变量名需以 _EFFORT 结尾，例如 MYCLI_EFFORT';
    }
  } else if (draft.effortMode === 'model-suffix' && !EFFORT_SEPARATORS.includes(draft.effortSeparator)) {
    errors.effortSeparator = '请选择连接符';
  }
  if (!CUSTOM_PARSERS.includes(draft.outputParser)) errors.outputParser = '请选择输出解析方式';
  const env = normalizeEnvNames(draft.envNames);
  if (env.invalid.length > 0) errors.envNames = `以下变量名不合法：${env.invalid.join('、')}`;
  else if (env.names.length > 64) errors.envNames = '最多填写 64 个变量名';
  const model = draft.defaultModel.trim();
  if (model !== '' && !MODEL_RE.test(model)) errors.defaultModel = '模型名只能包含字母、数字和 . _ : / + -';
  const readonly = argsProblem(draft.readonlyArgs, 64);
  if (readonly) errors.readonlyArgs = readonly;
  const write = argsProblem(draft.writeArgs, 64);
  if (write) errors.writeArgs = write;
  if (!integerIn(draft.timeoutSec, 1, 7200)) errors.timeoutSec = '超时需为 1–7200 秒的整数';
  if (!integerIn(draft.maxConcurrent, 1, 8)) errors.maxConcurrent = '并发上限需为 1–8 的整数';
  return errors;
}

/* ───────────────────────── store ───────────────────────── */

export type DriversLoadStatus = 'idle' | 'loading' | 'ready' | 'error';
export type ProbeKind = 'passive' | 'live';

export type DriverMutation<T> = { ok: true; value: T } | { ok: false; error: AppError };

export interface CustomDriversSnapshot {
  status: DriversLoadStatus;
  drivers: CustomDriver[];
  error: AppError | null;
  /** driverId → 最近一次体检结果。 */
  probes: Record<string, DriverProbeResult>;
  /** driverId → 体检在途。 */
  probing: Record<string, ProbeKind>;
  /** driverId → 体检调用本身失败（不是体检结果中的 error）。 */
  probeErrors: Record<string, AppError>;
  /** driverId → 保存 / 删除 / 启停在途。 */
  busy: Record<string, true>;
}

export interface CustomDriversActions {
  load(options?: { force?: boolean }): Promise<void>;
  upsert(spec: DriverSpec, enabled?: boolean | null): Promise<DriverMutation<CustomDriver>>;
  remove(id: string): Promise<DriverMutation<null>>;
  setEnabled(driver: CustomDriver, enabled: boolean): Promise<DriverMutation<CustomDriver>>;
  /** live = true 只能在用户显式确认（会消耗额度）后调用。 */
  probe(id: string, options?: { live?: boolean; model?: string | null }): Promise<DriverProbeResult | null>;
}

export type CustomDriversStore = CustomDriversSnapshot & CustomDriversActions;

const INITIAL: CustomDriversSnapshot = {
  status: 'idle',
  drivers: [],
  error: null,
  probes: {},
  probing: {},
  probeErrors: {},
  busy: {},
};

function attempt<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

function omit<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  if (!(key in record)) return record as Record<string, T>;
  const next = { ...record };
  delete next[key];
  return next;
}

function isCustomDriver(value: unknown): value is CustomDriver {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as CustomDriver).enabled === 'boolean' &&
    typeof (value as CustomDriver).spec?.id === 'string'
  );
}

function upsertInList(list: readonly CustomDriver[], driver: CustomDriver): CustomDriver[] {
  const index = list.findIndex((item) => item.spec.id === driver.spec.id);
  if (index < 0) return [...list, driver];
  const next = [...list];
  next[index] = driver;
  return next;
}

let loadPromise: Promise<void> | null = null;

export const useCustomDriversStore = create<CustomDriversStore>()((set, get) => {
  const markBusy = (id: string, on: boolean): void => {
    set((state) => ({ busy: on ? { ...state.busy, [id]: true } : omit(state.busy, id) }));
  };

  return {
    ...INITIAL,

    load: ({ force = false } = {}) => {
      if (!force && loadPromise) return loadPromise;
      if (get().status !== 'ready') set({ status: 'loading' });
      const promise = attempt(() => ipc.driverList()).then(
        (list) => {
          if (loadPromise !== promise) return;
          set({ status: 'ready', drivers: Array.isArray(list) ? list.filter(isCustomDriver) : [], error: null });
        },
        (error: unknown) => {
          if (loadPromise !== promise) return;
          set({ status: 'error', error: toAppError(error) });
        },
      );
      loadPromise = promise;
      return promise;
    },

    upsert: async (spec, enabled = null) => {
      markBusy(spec.id, true);
      try {
        const driver = await attempt(() => ipc.driverUpsert({ spec, enabled }));
        if (!isCustomDriver(driver)) throw new Error('driver_upsert 返回了约定之外的形状');
        set((state) => ({ drivers: upsertInList(state.drivers, driver), status: 'ready' }));
        return { ok: true, value: driver };
      } catch (error) {
        return { ok: false, error: toAppError(error) };
      } finally {
        markBusy(spec.id, false);
      }
    },

    remove: async (id) => {
      markBusy(id, true);
      try {
        await attempt(() => ipc.driverDelete({ id }));
        set((state) => ({
          drivers: state.drivers.filter((item) => item.spec.id !== id),
          probes: omit(state.probes, id),
          probeErrors: omit(state.probeErrors, id),
        }));
        return { ok: true, value: null };
      } catch (error) {
        return { ok: false, error: toAppError(error) };
      } finally {
        markBusy(id, false);
      }
    },

    setEnabled: (driver, enabled) => get().upsert(driver.spec, enabled),

    probe: async (id, { live = false, model = null } = {}) => {
      if (get().probing[id]) return null;
      set((state) => ({ probing: { ...state.probing, [id]: live ? 'live' : 'passive' }, probeErrors: omit(state.probeErrors, id) }));
      try {
        const result = await attempt(() => ipc.driverProbe(model ? { id, live, model } : { id, live }));
        set((state) => ({ probing: omit(state.probing, id), probes: { ...state.probes, [id]: result } }));
        return result;
      } catch (error) {
        set((state) => ({ probing: omit(state.probing, id), probeErrors: { ...state.probeErrors, [id]: toAppError(error) } }));
        return null;
      }
    },
  };
});

/** 体检结果的状态色（统一 4 态：可用 ok / 需设置 warn / 未安装 idle / 检测中 run）。 */
export type DriverTone = 'ok' | 'warn' | 'idle' | 'run';

export function driverProbeTone(result: DriverProbeResult | null | undefined, probing = false): DriverTone {
  if (probing) return 'run';
  if (!result) return 'idle';
  if (result.error?.code === 'EXECUTABLE_NOT_FOUND') return 'idle';
  if (result.error || result.authenticated === false || result.liveOk === false) return 'warn';
  return result.resolvedPath === null ? 'idle' : 'ok';
}

/** 测试隔离。 */
export function resetCustomDriversStore(): void {
  loadPromise = null;
  useCustomDriversStore.setState(INITIAL);
}
