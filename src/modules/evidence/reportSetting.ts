// Report data is owned by each panel. Only broadcast the committed setting.
const listeners = new Set<(enabled: boolean) => void>();

export function subscribeReportSetting(listener: (enabled: boolean) => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function publishReportSetting(enabled: boolean): void {
  for (const listener of listeners) listener(enabled);
}
