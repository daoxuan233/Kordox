function detailRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function decodeToolDetail(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof value === 'string') {
    if (value.length > 64 * 1024 || !value.trimStart().startsWith('{')) return null;
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const record = detailRecord(parsed);
  if (!record) return null;

  // A stored trace contains the same metadata as the live call and result events.
  if (typeof value !== 'string' || !('callId' in record || 'call' in record || 'result' in record))
    return record;
  return { ...(detailRecord(record.call) ?? {}), ...(detailRecord(record.result) ?? {}) };
}
