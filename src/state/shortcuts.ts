/**
 * 全局快捷键判定（FE-02 · CP §8.4）。纯函数，供 AppShell 的 keydown 监听与单测共用。
 *
 * Ctrl/⌘+B（收起 / 展开侧栏）的处理规范：
 *   1. 只认「Ctrl 或 ⌘ + B」且不带 Alt / Shift（Ctrl+Shift+B 等组合留给浏览器 / 系统）；按住不放的自动重复
 *      只拦截、不重复切换。
 *   2. 输入法组合输入期间（isComposing / keyCode 229）一律忽略，不打断候选词。
 *   3. 富文本编辑区（contenteditable）中 Ctrl+B 是「加粗」，不拦截；普通 input / textarea / select 没有
 *      Ctrl+B 的默认语义，照常切换侧栏（与 VS Code 一致），并 preventDefault 避免宿主浏览器的同名快捷键。
 *   4. 组件若要自行处理 Ctrl+B，在自身的 keydown 中 preventDefault 即可；全局监听跳过 defaultPrevented 事件。
 * 键位优先按 `key` 判定（尊重 Dvorak 等布局）；`key` 不是拉丁字母时（如俄文布局）退回物理键位 `KeyB`。
 */

export interface ShortcutKeyEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

/** 输入法组合输入中（Chromium 在组合期间报告 keyCode 229）。 */
export function isComposingEvent(event: Pick<ShortcutKeyEvent, 'isComposing' | 'keyCode'>): boolean {
  return event.isComposing === true || event.keyCode === 229;
}

export function isToggleSidebarShortcut(event: ShortcutKeyEvent): boolean {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return false;
  if (isComposingEvent(event)) return false;
  const key = typeof event.key === 'string' ? event.key : '';
  if (key.toLowerCase() === 'b') return true;
  return event.code === 'KeyB' && !/^[a-z]$/i.test(key);
}

function asElement(target: EventTarget | null): HTMLElement | null {
  return typeof HTMLElement !== 'undefined' && target instanceof HTMLElement ? target : null;
}

/** 富文本编辑区（contenteditable）：Ctrl+B 属于「加粗」，全局快捷键不拦截。 */
export function isRichTextTarget(target: EventTarget | null): boolean {
  const element = asElement(target);
  if (!element) return false;
  if (element.isContentEditable) return true;
  const attr = element.closest('[contenteditable]')?.getAttribute('contenteditable');
  return attr !== undefined && attr !== null && attr.toLowerCase() !== 'false';
}

/** 任意可编辑目标（input / textarea / select / contenteditable）。 */
export function isEditableTarget(target: EventTarget | null): boolean {
  const element = asElement(target);
  if (!element) return false;
  if (isRichTextTarget(element)) return true;
  const tag = element.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform ?? nav.platform ?? '';
  return /mac|iphone|ipad/i.test(platform);
}

/** 快捷键的显示文案：macOS 显示 ⌘B，其余平台显示 Ctrl+B。 */
export function modKeyLabel(key: string, mac: boolean = isMacPlatform()): string {
  return mac ? `⌘${key.toUpperCase()}` : `Ctrl+${key.toUpperCase()}`;
}
