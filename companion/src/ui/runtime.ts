// ★ 框架适配点（M2-UD-04 = A，AP-4）：整个 companion 中唯一允许 import preact / preact/* 的文件。
// 屏组件只从这里取框架能力，且只用 Preact 与 React 19 的交集 API（JSX、函数组件、基础 hooks、lazy / Suspense）；
// 改选 React 19 时只需把本文件的来源换成 react / react-dom，组件零改动。

export { Fragment, createContext, h, render } from 'preact';
export type { ComponentChildren, FunctionComponent, JSX, VNode } from 'preact';
export { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'preact/hooks';
export { lazy, Suspense } from 'preact/compat';
