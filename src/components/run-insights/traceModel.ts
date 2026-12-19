/**
 * `trace_inspect` 返回文本（`kordox-rollout/v1` JSONL）的只读类型守卫解析。
 *
 * 只取已脱敏头部中的公开字段（格式 / 脱敏版本、模板 {id, sha256, builtin}、引擎、驱动、模型别名）与事件行的
 * seq / kind / schemaVersion；事件载荷与 prompt / output / review 等其他行的内容一律不读取、不展示（只计数）。
 * 不扩展后端类型、不写入任何数据。
 */

export const TRACE_FORMAT = 'kordox-rollout/v1';
/** 单次展示的事件行上限（其余只计数）。 */
export const TRACE_EVENTS_SHOWN = 500;

export interface TraceHeader {
  format: string;
  redaction: number;
  template: { id: string; sha256: string; builtin: boolean };
  engine: string;
  drivers: { id: string; version: string }[];
  modelAliases: string[];
  synthetic: boolean;
}

export interface TraceEvent {
  seq: number;
  kind: string;
  schemaVersion: number;
}

export interface TraceInspection {
  /** null = 头部缺失或不符合 v1 契约（此时不展示任何头部字段）。 */
  header: TraceHeader | null;
  events: TraceEvent[];
  /** 事件行总数（可能多于展示上限）。 */
  eventCount: number;
  /** 非事件行（prompt / parser / output / review / 未知类型）数量：只计数，不展示内容。 */
  otherRows: number;
  /** 无法解析的行数。 */
  invalidRows: number;
}

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : null;
}

function name(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function positive(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** 头部严格按 v1 契约校验：任一必填字段缺失或类型不符即视为无法识别（失败即关闭，不部分展示）。 */
export function readTraceHeader(value: unknown): TraceHeader | null {
  const header = fields(value);
  const template = fields(header?.template);
  if (!header || !template || header.format !== TRACE_FORMAT) return null;
  const redaction = positive(header.redaction);
  const id = name(template.id);
  const sha256 = typeof template.sha256 === 'string' && /^[0-9a-f]{64}$/.test(template.sha256) ? template.sha256 : null;
  const engine = name(header.engine);
  if (redaction === null || id === null || sha256 === null || typeof template.builtin !== 'boolean' || engine === null) return null;
  if (!Array.isArray(header.drivers) || !Array.isArray(header.modelAliases)) return null;
  const drivers = header.drivers.map((item) => {
    const driver = fields(item);
    const driverId = name(driver?.id);
    const version = name(driver?.version);
    return driverId && version ? { id: driverId, version } : null;
  });
  const aliases = header.modelAliases.map(name);
  if (drivers.some((item) => item === null) || aliases.some((item) => item === null)) return null;
  return {
    format: TRACE_FORMAT,
    redaction,
    template: { id, sha256, builtin: template.builtin },
    engine,
    drivers: drivers.filter((item): item is { id: string; version: string } => item !== null),
    modelAliases: aliases.filter((item): item is string => item !== null),
    synthetic: header.synthetic === true,
  };
}

export function parseTrace(text: string): TraceInspection {
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  const out: TraceInspection = { header: null, events: [], eventCount: 0, otherRows: 0, invalidRows: 0 };
  if (lines.length === 0) return out;
  out.header = readTraceHeader(parseLine(lines[0]));
  for (const line of lines.slice(1)) {
    const row = fields(parseLine(line));
    if (!row || name(row.t) === null) {
      out.invalidRows += 1;
      continue;
    }
    if (row.t !== 'event') {
      out.otherRows += 1;
      continue;
    }
    const seq = positive(row.seq);
    const kind = name(row.kind);
    const schemaVersion = positive(row.schemaVersion);
    if (seq === null || kind === null || schemaVersion === null) {
      out.invalidRows += 1;
      continue;
    }
    out.eventCount += 1;
    if (out.events.length < TRACE_EVENTS_SHOWN) out.events.push({ seq, kind, schemaVersion });
  }
  return out;
}
