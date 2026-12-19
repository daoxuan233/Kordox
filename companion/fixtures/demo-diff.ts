// 演示夹具：合入预览（MergePreviewResult）、逐行差异与合入草稿。
// run-merge-1 全部文件在写入范围内；run-merge-2 含一个越界文件且未获授予（合入按钮物理不渲染）。

import type { MergeApplyParams } from '../src/ccp/bindings/MergeApplyParams';
import type { MergePreviewResult } from '../src/ccp/bindings/MergePreviewResult';
import type { DiffHunk } from '../src/app/view';

export const DEMO_PREVIEW_CLEAN = {
  outputsDigest: '0a1b2c3d4e5f6a7b0a1b2c3d4e5f6a7b0a1b2c3d4e5f6a7b0a1b2c3d4e5f6a7b',
  targetHead: 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00',
  targetState: 'clean',
  files: [
    { path: 'demo-web/src/auth/session.ts', inScope: true },
    { path: 'demo-web/src/auth/session.test.ts', inScope: true },
    { path: 'demo-web/src/auth/index.ts', inScope: true },
  ],
  nextCursor: null,
} satisfies MergePreviewResult;

export const DEMO_PREVIEW_OUT_OF_SCOPE = {
  outputsDigest: '7b6a5f4e3d2c1b0a7b6a5f4e3d2c1b0a7b6a5f4e3d2c1b0a7b6a5f4e3d2c1b0a',
  targetHead: 'feed0000feed0000feed0000feed0000feed0000',
  targetState: 'clean',
  files: [
    { path: 'demo-cli/src/build.ts', inScope: true },
    { path: '.github/workflows/release.yml', inScope: false },
  ],
  nextCursor: null,
} satisfies MergePreviewResult;

export const DEMO_DIFF_CLEAN = [
  {
    path: 'demo-web/src/auth/session.ts',
    lines: [
      { no: 41, kind: 'ctx', text: 'export interface SessionPolicy {' },
      { no: 42, kind: 'del', text: '  allowAnonymous: boolean;' },
      { no: 42, kind: 'add', text: '  scopes: ReadonlySet<string>;' },
      { no: 43, kind: 'add', text: '  maxIdleMinutes: number;' },
      { no: 44, kind: 'ctx', text: '}' },
    ],
  },
  {
    path: 'demo-web/src/auth/session.test.ts',
    lines: [
      { no: 12, kind: 'ctx', text: "describe('session policy', () => {" },
      { no: 13, kind: 'add', text: "  it('rejects anonymous sessions', () => {" },
      { no: 14, kind: 'add', text: '    expect(createPolicy({}).scopes.size).toBe(0);' },
      { no: 15, kind: 'add', text: '  });' },
    ],
  },
  {
    path: 'demo-web/src/auth/index.ts',
    lines: [
      { no: 3, kind: 'del', text: "export { legacyPolicy } from './legacy';" },
      { no: 3, kind: 'add', text: "export { createPolicy } from './session';" },
    ],
  },
] satisfies DiffHunk[];

export const DEMO_DIFF_OUT_OF_SCOPE = [
  {
    path: 'demo-cli/src/build.ts',
    lines: [
      { no: 8, kind: 'ctx', text: 'export async function build(target: string) {' },
      { no: 9, kind: 'add', text: '  await clean(target);' },
      { no: 10, kind: 'ctx', text: '  return bundle(target);' },
    ],
  },
  {
    path: '.github/workflows/release.yml',
    lines: [
      { no: 21, kind: 'del', text: '      - run: npm run build' },
      { no: 21, kind: 'add', text: '      - run: npm run build -- --publish' },
    ],
  },
] satisfies DiffHunk[];

export const DEMO_MERGE_DRAFT = {
  runId: 'run-merge-1',
  taskCardId: 'card-1',
  expectedOutputsDigest: '0a1b2c3d4e5f6a7b0a1b2c3d4e5f6a7b0a1b2c3d4e5f6a7b0a1b2c3d4e5f6a7b',
  expectedTargetHead: 'c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00',
  expectedTargetState: 'clean',
  approvedOutOfScopePaths: [],
  allowRemerge: false,
  idempotencyKey: 'demo-merge-1',
  auth: { requestId: 'demo-request-1', ts: 1765250000000, sig: 'AAAA' },
} satisfies MergeApplyParams;
