/**
 * M0-F01 · 前端扩展插槽注册表（UI extension slots）
 *
 * 功能模块（src/modules/<id>/**）只经本文件把 UI 片段挂进宿主预留的 6 个标准插槽；宿主在挂载点调用
 * useSlot(slot, ctx) 读取并渲染。import 边界由 eslint.config.js 强制：
 * - 宿主代码（src/** 除 src/modules/**）不得引用 src/modules/**，唯一例外是 src/main.tsx 的 `import './modules'`；
 * - src/modules/<id>/** 之间不得互相引用，也不得反向引用装配入口，跨模块协作只经 src/kernel/**。
 *
 * 语义约定：
 * - id 全局唯一：重复注册直接抛错，绝不静默覆盖（避免热插拔时两个模块争夺同一扩展位）；
 * - 排序：order 升序；order 相同按注册先后（注销后再注册视为新注册，排到同 order 末尾）；
 * - 过滤：when?.(ctx) 在每次读取时以调用方传入的 ctx 求值，必须是无副作用的纯函数；
 * - 通知按插槽隔离：只有被改动插槽的快照换新引用，其它插槽上的 useSlot 不会因此重渲染；
 * - 注册内容入库时浅拷贝并冻结，调用方事后改动原对象不影响注册表。
 */
import { useCallback, useMemo, useSyncExternalStore, type ComponentType } from 'react';

/** 6 个标准插槽（顺序即文档顺序）。新增插槽须同步宿主挂载点与 V1.2 统一方案。 */
export const UI_SLOTS = [
  'decision-card.section',
  'nodes-modal.tab',
  'topbar.capsule',
  'merge-review.panel',
  'workflow-drawer.section',
  'settings.section',
] as const;

/**
 * 'decision-card.section' | 'nodes-modal.tab' | 'topbar.capsule' | 'merge-review.panel'
 * | 'workflow-drawer.section' | 'settings.section'
 */
export type UiSlot = (typeof UI_SLOTS)[number];

/** 插槽上下文：宿主在挂载点传入的只读对象，具体形状由各插槽的宿主与模块约定。 */
export type UiSlotContext = object;

/** 扩展组件收到的 props：宿主传给 useSlot 的同一个 ctx。 */
export interface UiExtensionProps<C extends UiSlotContext = UiSlotContext> {
  readonly ctx: C;
}

export interface UiExtension<C extends UiSlotContext = UiSlotContext> {
  /** 全局唯一 ID，建议 `<module>.<用途>`。 */
  readonly id: string;
  /** 所属模块 ID（与 src/modules/<module> 目录名一致），用于诊断。 */
  readonly module: string;
  readonly slot: UiSlot;
  /** 有限数值，升序；相同 order 按注册先后。 */
  readonly order: number;
  /** 可选显隐判定：每次读取时以宿主 ctx 求值，返回 false 则本次不出现在结果中。 */
  readonly when?: (ctx: C) => boolean;
  readonly Component: ComponentType<UiExtensionProps<C>>;
}

interface RegistryEntry {
  readonly extension: UiExtension;
  /** 全局单调递增的注册序号：同 order 时的稳定排序键。 */
  readonly seq: number;
}

const SLOT_SET: ReadonlySet<string> = new Set<string>(UI_SLOTS);

/** id → 注册记录。 */
const entries = new Map<string, RegistryEntry>();
/** 每个插槽已排序的快照：只在该插槽变更时失效，保证 useSyncExternalStore 的 getSnapshot 引用稳定。 */
const slotSnapshots = new Map<UiSlot, readonly UiExtension[]>();
const listeners = new Set<() => void>();
let nextSeq = 0;

export function isUiSlot(value: unknown): value is UiSlot {
  return typeof value === 'string' && SLOT_SET.has(value);
}

function reject(message: string): never {
  throw new Error(`[kernel/extensions] ${message}`);
}

function emitChange(): void {
  for (const listener of [...listeners]) listener();
}

function invalidate(slot: UiSlot): void {
  slotSnapshots.delete(slot);
  emitChange();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function slotSnapshot(slot: UiSlot): readonly UiExtension[] {
  let snapshot = slotSnapshots.get(slot);
  if (snapshot === undefined) {
    snapshot = Object.freeze(
      [...entries.values()]
        .filter((entry) => entry.extension.slot === slot)
        .sort((a, b) => a.extension.order - b.extension.order || a.seq - b.seq)
        .map((entry) => entry.extension),
    );
    slotSnapshots.set(slot, snapshot);
  }
  return snapshot;
}

function visibleFor<C extends UiSlotContext>(
  extensions: readonly UiExtension[],
  ctx: C,
): readonly UiExtension<C>[] {
  const visible = extensions.filter((extension) => extension.when?.(ctx) ?? true);
  // 类型契约：同一插槽的宿主与扩展约定同一 ctx 形状；注册表内部统一按 UiSlotContext 存放。
  return visible as unknown as readonly UiExtension<C>[];
}

/**
 * 注册一个 UI 扩展，返回只撤销本次注册的注销函数（同 id 注销后被重新注册时，旧注销函数不会误删新注册）。
 * 非法参数或重复 id 一律抛错，注册表保持不变。
 */
export function registerUiExtension<C extends UiSlotContext = UiSlotContext>(
  extension: UiExtension<C>,
): () => void {
  const { id, module, slot, order, when, Component } = extension;
  if (typeof id !== 'string' || id.trim() === '') {
    reject(`扩展 id 必须是非空字符串（module: ${String(module)}）`);
  }
  const existing = entries.get(id);
  if (existing !== undefined) {
    reject(
      `重复的扩展 id "${id}"：已由模块 "${existing.extension.module}" 注册到插槽 "${existing.extension.slot}"，拒绝覆盖`,
    );
  }
  if (typeof module !== 'string' || module.trim() === '') {
    reject(`扩展 "${id}" 的 module 必须是非空字符串（所属模块 ID）`);
  }
  if (!isUiSlot(slot)) {
    reject(`扩展 "${id}" 使用了未知插槽 "${String(slot)}"，只允许：${UI_SLOTS.join(' / ')}`);
  }
  if (typeof order !== 'number' || !Number.isFinite(order)) {
    reject(`扩展 "${id}" 的 order 必须是有限数值，收到 ${String(order)}`);
  }
  if (when !== undefined && typeof when !== 'function') {
    reject(`扩展 "${id}" 的 when 必须是函数或省略`);
  }
  if (typeof Component !== 'function' && (typeof Component !== 'object' || Component === null)) {
    reject(`扩展 "${id}" 缺少可渲染的 Component`);
  }

  const stored = Object.freeze({ id, module, slot, order, when, Component }) as unknown as UiExtension;
  const entry: RegistryEntry = { extension: stored, seq: nextSeq };
  nextSeq += 1;
  entries.set(id, entry);
  invalidate(slot);

  return () => {
    if (entries.get(id) !== entry) return;
    entries.delete(id);
    invalidate(slot);
  };
}

/** 按 id 注销；返回是否确实移除了一条注册。 */
export function unregisterUiExtension(id: string): boolean {
  const entry = entries.get(id);
  if (entry === undefined) return false;
  entries.delete(id);
  invalidate(entry.extension.slot);
  return true;
}

/** 仅供测试：清空全部注册与快照、重置注册序号，并通知所有已挂载的 useSlot。生产代码请用注销函数。 */
export function clearUiExtensionsForTest(): void {
  entries.clear();
  slotSnapshots.clear();
  nextSeq = 0;
  emitChange();
}

/** 非 React 读取：插槽内按 order / 注册序排好、并经 when?.(ctx) 过滤后的扩展列表（每次调用返回新数组）。 */
export function getExtensionsForSlot<C extends UiSlotContext>(
  slot: UiSlot,
  ctx: C,
): readonly UiExtension<C>[] {
  return visibleFor(slotSnapshot(slot), ctx);
}

/**
 * React 读取：经 useSyncExternalStore 订阅注册表，注册 / 注销即触发所在插槽重渲染。
 * 插槽快照与 ctx 引用都不变时返回同一数组引用；宿主希望 when 随 ctx 内容重新求值时，
 * 需传入新的 ctx 对象（推荐用 useMemo 构造）。
 */
export function useSlot<C extends UiSlotContext>(slot: UiSlot, ctx: C): readonly UiExtension<C>[] {
  const getSnapshot = useCallback(() => slotSnapshot(slot), [slot]);
  const registered = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useMemo(() => visibleFor(registered, ctx), [registered, ctx]);
}
