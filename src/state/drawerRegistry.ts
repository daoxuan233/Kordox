import type { ComponentType } from 'react';
import { create } from 'zustand';
import { isBuiltinDrawerPanel } from './ui';

export interface DrawerPanelProps {
  close: () => void;
}

type RegisteredPanel = ComponentType<DrawerPanelProps>;
interface DrawerRegistry {
  panels: ReadonlyMap<string, { Component: RegisteredPanel }>;
}

export const useDrawerRegistry = create<DrawerRegistry>()(() => ({ panels: new Map() }));

export function registerDrawerPanel(id: string, Component: RegisteredPanel): () => void {
  if (!id.trim() || isBuiltinDrawerPanel(id)) throw new Error(`Invalid custom drawer panel: ${id}`);
  const entry = { Component };
  useDrawerRegistry.setState(({ panels }) => ({ panels: new Map(panels).set(id, entry) }));
  return () => {
    useDrawerRegistry.setState((state) => {
      if (state.panels.get(id) !== entry) return state;
      const panels = new Map(state.panels);
      panels.delete(id);
      return { panels };
    });
  };
}

export function getDrawerPanel(id: string): RegisteredPanel | undefined {
  return useDrawerRegistry.getState().panels.get(id)?.Component;
}
