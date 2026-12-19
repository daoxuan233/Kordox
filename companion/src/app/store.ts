// ★ 状态适配点（M2-UD-04 = A，AP-5）：唯一允许 import @preact/signals 的文件（不直接 import preact/hooks；
// 需要 hooks 时一律经 ../ui/runtime）。
//
// 对外只暴露 createStore / useStore：
// - createStore(initial) 返回 {get, set, update}，内部以 signal 持有状态，signal 对象从不导出；
// - useStore(store, selector) 在渲染期读取 useComputed(...).value，触发 Preact 自动订阅，只返回普通值；
// - Plain<T> 在类型层面禁止 selector 返回 Signal，运行期再兜底断言。
// 改选 React 19 时只需把实现换成 Zustand create() + selector，屏组件零改动。

import { Signal, signal, useComputed, type ReadonlySignal } from '@preact/signals';

export type Plain<T> = T extends ReadonlySignal<unknown> ? never : T;

export interface Store<S> {
  get(): S;
  set(next: S): void;
  update(updater: (current: S) => S): void;
}

const states = new WeakMap<object, Signal<unknown>>();

function stateOf<S>(store: Store<S>): Signal<S> {
  const state = states.get(store);
  if (!state) throw new TypeError('not a store created by createStore()');
  return state as Signal<S>;
}

export function createStore<S>(initial: S): Store<S> {
  const state = signal<S>(initial);
  const store: Store<S> = Object.freeze({
    get: () => state.peek(),
    set: (next: S) => {
      state.value = next;
    },
    update: (updater: (current: S) => S) => {
      state.value = updater(state.peek());
    },
  });
  states.set(store, state as Signal<unknown>);
  return store;
}

export function useStore<S, T>(store: Store<S>, selector: (state: S) => T): Plain<T> {
  const state = stateOf(store);
  const selected = useComputed(() => selector(state.value));
  const value: unknown = selected.value;
  if (value instanceof Signal) throw new TypeError('useStore selector must return a plain value, not a signal');
  return value as Plain<T>;
}
