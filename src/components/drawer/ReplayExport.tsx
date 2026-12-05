import { useEffect, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { toAppError, type AppError } from '../../ipc/errors';
import type { OrchExportRes } from '../../ipc/types';
import { Icon } from '../Icon';
import { ErrorCard } from '../common/ErrorCard';
import { formatBytes } from './artifactVerify';
import { pickExportPath, replayFileName } from './pickExportPath';

export function ReplayExport({
  runId,
  label,
  onExport,
}: {
  runId: string | null;
  label: string;
  onExport?: () => void;
}) {
  const [manual, setManual] = useState(false);
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<OrchExportRes | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef(false);

  useEffect(() => {
    if (manual) input.current?.focus();
    else if (receipt) trigger.current?.focus();
  }, [manual, receipt]);

  async function exportBundle(manualPath?: string) {
    if (!runId || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const outputPath = manualPath ?? (await pickExportPath(runId));
      if (outputPath === null) return;
      if (outputPath === 'dialog-unavailable') {
        setPath(replayFileName(runId));
        setManual(true);
        return;
      }
      setReceipt(await ipc.orchExportBundle({ runId, outputPath }));
      setManual(false);
      onExport?.();
    } catch (failure) {
      setError(toAppError(failure));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function cancelPath() {
    setManual(false);
    setError(null);
    trigger.current?.focus();
  }

  return (
    <div className="replay-export">
      <button
        ref={trigger}
        type="button"
        className="btn-subtle btn-sm"
        disabled={!runId || busy}
        aria-expanded={manual}
        onClick={() => (manual ? input.current?.focus() : void exportBundle())}
      >
        <Icon icon={Download} size="xs" />
        {busy && !manual ? '正在导出…' : label}
      </button>
      {manual && (
        <div
          className="replay-export-path"
          role="group"
          aria-label="复盘导出路径"
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229)
              return;
            event.preventDefault();
            if (!busy) cancelPath();
          }}
        >
          <label className="m4-field">
            保存路径
            <input
              ref={input}
              className="remedy-input"
              value={path}
              disabled={busy}
              spellCheck={false}
              onChange={(event) => setPath(event.target.value)}
            />
          </label>
          <div className="remedy-row">
            <button
              type="button"
              className="btn-subtle btn-sm"
              disabled={busy}
              onClick={cancelPath}
            >
              取消
            </button>
            <button
              type="button"
              className="btn-solid btn-sm"
              disabled={busy || !/\.zip$/i.test(path.trim())}
              onClick={() => void exportBundle(path.trim())}
            >
              {busy ? '正在导出…' : '导出 ZIP'}
            </button>
          </div>
        </div>
      )}
      {receipt && (
        <div className="replay-receipt" role="status">
          <strong>
            复盘包已导出 · {receipt.filesCount} 个文件 · {formatBytes(receipt.bytes)}（
            {receipt.bytes} 字节）
          </strong>
          <code>{receipt.outputPath}</code>
          <span>
            清单 SHA-256：<code>{receipt.manifestSha256}</code>
          </span>
        </div>
      )}
      {error && <ErrorCard compact error={error} where="导出复盘包" />}
    </div>
  );
}
