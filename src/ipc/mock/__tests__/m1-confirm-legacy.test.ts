/**
 * M1-F02 · mock 后端的两段式确认协议（与 crates 侧 confirm.rs / legacy_refs.rs 一致）：
 *
 * - UD-10 遗留隔离引用：legacy_refs_preview 只读列出旧命名空间下的引用（当前 SHA、是否并入 HEAD、可清理性）；
 *   legacy_refs_cleanup 先校验 targets（1..128、命名空间、SHA 形状、去重）→ 与预览比对（不可清理 / SHA 已变 → DECISION_STALE）
 *   → 确认门（缺门票 → CONFIRMATION_REQUIRED + legacy_ref_cleanup 挑战；门票不符 → CONFIRM_DIGEST_MISMATCH），
 *   门票正确才按 SHA 比较删除，并写入审批审计（legacy_ref.cleanup）。
 * - PlacementConfirm：放置规则 effect = confirm 时 run_start 先签发 placement_confirm 挑战（附 ruleId），不创建 span；
 *   门票原样回传才放行，其他原因或错误摘要一律 CONFIRM_DIGEST_MISMATCH。
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { ConfirmGate, PlacementRule } from '../../types';
import { LEGACY_ISO_REF_NAMESPACE } from '../legacyNamespace';
import { createMockBackend, type MockBackend } from '../index';

interface RejectedPayload {
  code: string;
  message: string;
  retryable?: boolean;
  detail?: Record<string, unknown>;
}

const HEX64 = /^[0-9a-f]{64}$/;
const created: MockBackend[] = [];

function mockBackend(stage: string): MockBackend {
  const backend = createMockBackend({ search: `?stage=${stage}`, latencyScale: 0 });
  created.push(backend);
  return backend;
}

afterEach(() => {
  for (const backend of created.splice(0)) backend.dispose();
});

function rejection(promise: Promise<unknown>): Promise<RejectedPayload> {
  return promise.then(
    () => {
      throw new Error('expected the mock backend to reject');
    },
    (error: RejectedPayload) => error,
  );
}

describe('UD-10 · legacy_refs_preview → legacy_refs_cleanup（两段式确认）', () => {
  it('预览只读；目标校验 → 比对预览 → 确认挑战 → 门票正确才删除，并写入审批审计', async () => {
    const backend = mockBackend('m4-guard');
    const ref = backend.state.legacyRefs.find(({ refName }) => refName.startsWith(LEGACY_ISO_REF_NAMESPACE));
    expect(ref).toBeDefined();
    const { projectId } = ref!;
    const before = structuredClone(backend.state.legacyRefs);

    // ① 只读预览：只列出本项目旧命名空间下的引用，不改变任何状态
    const preview = await backend.invoke('legacy_refs_preview', { projectId });
    expect(preview.length).toBeGreaterThan(0);
    for (const item of preview) {
      expect(item.projectId).toBe(projectId);
      expect(item.id.startsWith(LEGACY_ISO_REF_NAMESPACE)).toBe(true);
    }
    const row = preview.find(({ id }) => id === ref!.refName)!;
    expect(row).toMatchObject({
      currentSha: ref!.currentSha,
      baseSha: ref!.baseSha,
      mergedIntoHead: true,
      cleanable: true,
      blockedReason: null,
    });
    expect(row.currentSha).toMatch(/^[0-9a-f]{40}$/);
    expect(backend.state.legacyRefs).toEqual(before);

    const target = { id: row.id, expectedSha: row.currentSha! };
    const cleanup = (extra: Record<string, unknown> = {}, targets: unknown[] = [target]) =>
      backend.invoke('legacy_refs_cleanup', { projectId, targets, ...extra } as never);

    // ② 目标校验：空集合、命名空间不符、SHA 形状非法、重复条目 → INVALID_ARGUMENT
    await expect(cleanup({}, [])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(cleanup({}, [{ id: 'refs/heads/other/x', expectedSha: target.expectedSha }])).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(cleanup({}, [{ ...target, expectedSha: 'not-a-sha' }])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(cleanup({}, [target, target])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    // 与预览不一致（SHA 已变）→ DECISION_STALE，附当前 SHA
    await expect(cleanup({}, [{ ...target, expectedSha: 'b'.repeat(40) }])).rejects.toMatchObject({
      code: 'DECISION_STALE',
      detail: { id: target.id, currentSha: target.expectedSha },
    });

    // ③ 缺少门票：签发 legacy_ref_cleanup 挑战，引用保持不变
    const challenge = await rejection(cleanup());
    expect(challenge).toMatchObject({
      code: 'CONFIRMATION_REQUIRED',
      retryable: false,
      detail: { reason: 'legacy_ref_cleanup', tier: 't2' },
    });
    const digest = challenge.detail?.digest as string;
    expect(digest).toMatch(HEX64);
    expect(ref!.currentSha).toBe(target.expectedSha);

    // 门票与本次操作不符（摘要错误 / 原因错误）→ CONFIRM_DIGEST_MISMATCH，并重新附上正确挑战
    await expect(cleanup({ confirm: { reason: 'legacy_ref_cleanup', digest: 'f'.repeat(64) } })).rejects.toMatchObject({
      code: 'CONFIRM_DIGEST_MISMATCH',
      detail: { reason: 'legacy_ref_cleanup', digest },
    });
    await expect(cleanup({ confirm: { reason: 'placement_confirm', digest } })).rejects.toMatchObject({
      code: 'CONFIRM_DIGEST_MISMATCH',
    });
    expect(ref!.currentSha).toBe(target.expectedSha);

    // ④ 门票正确：按 SHA 比较删除
    const gate: ConfirmGate = { reason: 'legacy_ref_cleanup', digest };
    expect(await cleanup({ confirm: gate })).toEqual({ deleted: [target.id], skipped: [] });
    expect(ref!.currentSha).toBeNull();
    expect((await backend.invoke('legacy_refs_preview', { projectId })).find(({ id }) => id === target.id)).toMatchObject({
      currentSha: null,
      cleanable: false,
      blockedReason: 'already_cleaned',
    });
    // 重放同一门票：引用已清理 → DECISION_STALE（不会重复删除）
    await expect(cleanup({ confirm: gate })).rejects.toMatchObject({
      code: 'DECISION_STALE',
      detail: { blockedReason: 'already_cleaned' },
    });

    // ⑤ 审批审计：成功一条（含删除清单），其余拒绝 / 过期也各自留痕；链完整
    const audit = (await backend.invoke('approval_audit_list', { limit: 100 })).filter(
      ({ entry }) => entry.action === 'legacy_ref.cleanup',
    );
    expect(audit.map(({ entry }) => entry.outcome)).toEqual([
      'stale',
      'succeeded',
      'rejected',
      'rejected',
      'rejected',
      'stale',
      'rejected',
      'rejected',
      'rejected',
      'rejected',
    ]);
    expect(audit[1].entry).toMatchObject({
      target_id: projectId,
      tier: 't2',
      detail: { deleted: [target.id], skipped: [] },
    });
    expect(await backend.invoke('approval_audit_verify', undefined)).toMatchObject({ first_broken_seq: null });
  });

  it('未知项目 → NOT_FOUND；没有遗留引用的项目预览为空；remote_iso_gc 绝不绕过 UD-10 删掉 legacyRefs', async () => {
    const backend = mockBackend('chat');
    await expect(backend.invoke('legacy_refs_preview', { projectId: 'p-missing' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const projectId = backend.state.projects[0].id;
    expect(await backend.invoke('legacy_refs_preview', { projectId })).toEqual([]);

    // orch-done 同时有活跃 isoRefs 与历史 legacyRefs：remote_iso_gc({ dryRun: false }) 只能动活跃 isoRefs
    const done = mockBackend('orch-done');
    const doneProjectId = done.state.legacyRefs[0].projectId;
    const legacyBefore = await done.invoke('legacy_refs_preview', { projectId: doneProjectId });
    expect(legacyBefore.some((item) => item.cleanable)).toBe(true);
    const gcRes = await done.invoke('remote_iso_gc', {
      transportId: 'ssh',
      req: { dryRun: false },
    });
    expect(gcRes.deleted.length).toBeGreaterThan(0);
    expect(gcRes.deleted.every((item) => !item.refName.startsWith(LEGACY_ISO_REF_NAMESPACE))).toBe(true);
    expect(await done.invoke('legacy_refs_preview', { projectId: doneProjectId })).toEqual(legacyBefore);
    expect(
      (await done.invoke('approval_audit_list', { limit: 100 })).filter(({ entry }) => entry.action === 'legacy_ref.cleanup'),
    ).toEqual([]);
  });
});

describe('PlacementConfirm · run_start（两段式确认）', () => {
  it('confirm 规则命中时先签发 placement_confirm 挑战、不创建 span；门票原样回传才放行', async () => {
    const backend = mockBackend('chat');
    const rule: PlacementRule = {
      id: 'confirm-local-agy',
      enabled: true,
      selector: { executable: 'agy', deviceScope: 'local' },
      effect: 'confirm',
      origin: 'user',
      reason: 'Confirm local agy runs',
    };
    backend.state.aliases.policies.placementRules = [rule];
    const start = (confirm?: ConfirmGate) =>
      backend.invoke('run_start', {
        sessionId: 's-mock-2',
        prompt: '放置确认',
        refs: [],
        target: { role: 'controller' },
        ...(confirm && { confirm }),
      });
    const turnsBefore = (await backend.invoke('session_detail', { sessionId: 's-mock-2' })).turns.length;

    const challenge = await rejection(start());
    expect(challenge).toMatchObject({
      code: 'CONFIRMATION_REQUIRED',
      message: rule.reason,
      detail: { reason: 'placement_confirm', tier: 't2', ruleId: rule.id, summary: rule.reason },
    });
    const digest = challenge.detail?.digest as string;
    expect(digest).toMatch(HEX64);
    expect((await backend.invoke('session_detail', { sessionId: 's-mock-2' })).turns).toHaveLength(turnsBefore);

    // 摘要确定：再次请求得到同一挑战
    expect((await rejection(start())).detail?.digest).toBe(digest);
    // 错误摘要 / 错误原因 → CONFIRM_DIGEST_MISMATCH（附正确挑战与 ruleId）
    await expect(start({ reason: 'placement_confirm', digest: 'e'.repeat(64) })).rejects.toMatchObject({
      code: 'CONFIRM_DIGEST_MISMATCH',
      detail: { reason: 'placement_confirm', digest, ruleId: rule.id },
    });
    await expect(start({ reason: 'legacy_ref_cleanup', digest })).rejects.toMatchObject({ code: 'CONFIRM_DIGEST_MISMATCH' });
    expect((await backend.invoke('session_detail', { sessionId: 's-mock-2' })).turns).toHaveLength(turnsBefore);

    // 门票正确 → 放行
    const { spanId } = await start({ reason: 'placement_confirm', digest });
    expect(spanId).toEqual(expect.any(String));
    expect((await backend.invoke('session_detail', { sessionId: 's-mock-2' })).turns).toHaveLength(turnsBefore + 1);
  });

  it('deny 规则仍直接拒绝（PLACEMENT_RULE_DENIED），不签发确认挑战', async () => {
    const backend = mockBackend('chat');
    backend.state.aliases.policies.placementRules = [
      { id: 'deny-local-agy', enabled: true, selector: { executable: 'agy', deviceScope: 'local' }, effect: 'deny', origin: 'user' },
    ];
    const denied = await rejection(
      backend.invoke('run_start', { sessionId: 's-mock-2', prompt: 'hi', refs: [], target: { role: 'controller' } }),
    );
    expect(denied).toMatchObject({ code: 'PLACEMENT_RULE_DENIED', detail: { ruleId: 'deny-local-agy' } });
    expect(denied.detail).not.toHaveProperty('digest');
  });
});
