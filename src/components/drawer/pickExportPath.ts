import { save } from '@tauri-apps/plugin-dialog';
import { canUseSystemDirectoryDialog } from '../sidebar/pickDirectory';

export function replayFileName(runId: string): string {
  return `replay-${runId}.zip`;
}

export async function pickExportPath(runId: string): Promise<string | null | 'dialog-unavailable'> {
  if (!canUseSystemDirectoryDialog()) return 'dialog-unavailable';
  return save({
    defaultPath: replayFileName(runId),
    filters: [{ name: 'ZIP 归档', extensions: ['zip'] }],
    title: '导出编排复盘离线包',
  });
}
