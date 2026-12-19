import type { CommandReq, EvidenceReportGetRes, EvidenceReportView } from '../types';

export function createEvidenceMock(
  enabled: () => boolean,
  sealed: ReadonlyMap<string, EvidenceReportView> = new Map(),
) {
  return ({ batchId }: CommandReq<'evidence_report_get'>): EvidenceReportGetRes => {
    const stored = sealed.get(batchId);
    if (!stored) return { view: null };
    const view = structuredClone(stored);
    if (!enabled()) {
      view.reportState = 'disabled';
      view.markdown = null;
      view.markdownTruncated = false;
    }
    return { view };
  };
}
