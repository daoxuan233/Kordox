/**
 * 节点属性懒加载小节（槽位与席位 / 写入与隔离 / 验证要求 / 评审多样性 / 调度调整文案）与席位确认载荷解析的单测。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AliasView, DecisionView, ExeCaps, IsolationDefaults, NodeBinding, WorkflowNode } from '../../../ipc/types';
import SlotSeatSection, { LEGACY_ROLE_LABEL, LEGACY_SLOT, UNVERIFIED_SEAT_HINT, WORKFLOW_SLOTS, seatVerified } from '../SlotSeatSection';
import IsolationSection, { DIRECT_WRITE_LABEL, ISOLATION_NOTE } from '../IsolationSection';
import VerifierSection, { VERIFY_REISSUE_LABEL, readVerifyPreview } from '../VerifierSection';
import SmdpSection, { L3_AUTO_DISMISS_LABEL, familyDuplicates, familyName } from '../SmdpSection';
import { ROLE_SLOT_LABEL } from '../../canvas/workflowModel';
import { ROUTE_ADJUSTMENT_TITLE, SWITCH_SEAT_NOTE, routeAdjustmentText } from '../routeAdjustmentCopy';
import { readSeat } from '../../chat/decisionPayload';
import DecisionDetails, { type DecisionDetailsPolicy } from '../../chat/DecisionDetails';

const ipcMock = vi.hoisted(() => ({
  exeCapsList: vi.fn(),
  verifyProfileGet: vi.fn(),
  cardVerifyOverride: vi.fn(),
}));
vi.mock('../../../ipc/client', () => ({ ipc: ipcMock }));

function node(patch: Partial<WorkflowNode> = {}): WorkflowNode {
  return {
    id: 'n1', label: '执行', kind: 'execute', slot: null, writePermission: 'sandbox_write', promptTemplate: '',
    binding: null, x: 0, y: 0, ...patch,
  };
}

const VERIFIED = { declared: true, declaredBy: 'probe', verified: { via: 'probe', at: 1, probeVersion: 1 } };
const UNVERIFIED = { declared: true, declaredBy: 'manifest', verified: null };

function caps(flag: typeof VERIFIED | typeof UNVERIFIED): ExeCaps {
  return {
    headlessEdit: flag, sandbox: { ...flag, declared: { kind: 'wrappable' } }, supportsFreshSession: flag,
    supportsJsonSchema: flag, supportsMcp: flag, readsAgentsMd: flag, deliveries: [], launch: null,
  } as ExeCaps;
}

function bindingOf(seats: NodeBinding['seats']): NodeBinding {
  return {
    deviceId: null, driverId: null, modelId: null, effort: null, allowCrossVendorFallback: false,
    allowUnverifiedModels: false, seats,
  };
}

function aliasView(patch: Partial<AliasView> & Pick<AliasView, 'id' | 'executable'>): AliasView {
  return { display: patch.id, provider: 'acme', enabled: true, cliModel: null, efforts: [], notes: null, ...patch };
}

function effortView(effort: AliasView['efforts'][number]['effort'], cliModel: string | null = null): AliasView['efforts'][number] {
  return { effort, cliModel, verified: 'live', verifiedAt: null, verifiedVia: null };
}

/** 后端 approval/service.rs 的确认挑战（CONFIRMATION_REQUIRED · detail = { reason, digest, summary }）。 */
function confirmRequired(digest: string, reason = 'accept_unverified') {
  return { code: 'CONFIRMATION_REQUIRED', message: 'confirmation required', retryable: false, detail: { reason, digest, summary: 'Accept unverified output' } };
}

beforeEach(() => {
  ipcMock.exeCapsList.mockResolvedValue({ entries: [], enabledModules: [] });
  ipcMock.verifyProfileGet.mockResolvedValue(null);
  ipcMock.cardVerifyOverride.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('槽位与执行席位', () => {
  it('六个职能槽位取代厂商角色，旧角色只读显示并自动对应', () => {
    const onChange = vi.fn();
    render(<SlotSeatSection node={node({ slot: 'lead' })} onChange={onChange} setBinding={vi.fn()} />);
    const select = screen.getByLabelText('逻辑槽位') as HTMLSelectElement;
    expect(WORKFLOW_SLOTS).toHaveLength(6);
    expect(select.options).toHaveLength(7);
    expect(select.value).toBe(LEGACY_SLOT.lead);
    expect(screen.getByTestId('legacy-slot').textContent).toContain('规划');
    fireEvent.change(select, { target: { value: 'executor' } });
    expect(onChange).toHaveBeenCalledWith({ slot: 'executor' });
  });

  it('未实测席位不置灰，开启使用前需知情确认', async () => {
    ipcMock.exeCapsList.mockResolvedValue({
      entries: [{ executableId: 'codex', deviceId: 'local', caps: caps(UNVERIFIED) }], enabledModules: [],
    });
    const setBinding = vi.fn();
    const seats = [{ executableId: 'codex', aliasId: 'gpt', effort: 'high' as const, deviceId: 'local' }];
    const binding = {
      deviceId: null, driverId: null, modelId: null, effort: null, allowCrossVendorFallback: false,
      allowUnverifiedModels: false, seats,
    };
    render(<SlotSeatSection node={node({ binding })} onChange={vi.fn()} setBinding={setBinding} />);
    expect(await screen.findByText('能力未实测')).toBeTruthy();
    expect((screen.getByRole('button', { name: '移除席位' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: '允许使用未实测的席位' }));
    expect(setBinding).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认允许未实测的席位' }));
    await waitFor(() => expect(setBinding).toHaveBeenCalledWith({ allowUnverifiedModels: true }));
    expect(seatVerified(caps(VERIFIED))).toBe(true);
    expect(seatVerified(null)).toBe(false);
  });

  it('覆盖后端全部历史槽位：只读显示来源并对应到新槽位', () => {
    expect(Object.keys(LEGACY_SLOT).sort()).toEqual(
      ['claude', 'codex', 'collaborator', 'dispatcher', 'execute', 'gemini', 'lead', 'review', 'summarize', 'synthesis', 'triage', 'verify'],
    );
    expect(LEGACY_SLOT).toMatchObject({
      dispatcher: 'controller', triage: 'controller', summarize: 'controller', claude: 'planner', lead: 'planner',
      gemini: 'reviewer', collaborator: 'reviewer', review: 'reviewer', synthesis: 'synthesizer', codex: 'executor',
      execute: 'executor', verify: 'verifier',
    });
    for (const [legacy, slot] of Object.entries(LEGACY_SLOT)) {
      const { unmount } = render(<SlotSeatSection node={node({ slot: legacy })} onChange={vi.fn()} setBinding={vi.fn()} />);
      expect((screen.getByLabelText('逻辑槽位') as HTMLSelectElement).value).toBe(slot);
      const note = screen.getByTestId('legacy-slot').textContent ?? '';
      expect(note).toContain(`「${LEGACY_ROLE_LABEL[legacy]}」`);
      expect(note).toContain(`「${ROLE_SLOT_LABEL[slot]}」`);
      unmount();
    }
    // 新槽位不显示历史来源提示
    render(<SlotSeatSection node={node({ slot: 'verifier' })} onChange={vi.fn()} setBinding={vi.fn()} />);
    expect(screen.queryByTestId('legacy-slot')).toBeNull();
  });

  it('空模板可按可执行程序 → 模型别名 → 思考强度 → 设备添加席位，未实测席位提示知情确认', async () => {
    const setBinding = vi.fn();
    const aliases = [
      aliasView({ id: 'gpt', executable: 'codex', efforts: [effortView('high'), effortView('xhigh', 'gpt-large-xhigh')] }),
      aliasView({ id: 'sonnet', executable: 'claude', efforts: [effortView('high')] }),
      aliasView({ id: 'retired', executable: 'codex', enabled: false }),
    ];
    render(
      <SlotSeatSection
        node={node()}
        onChange={vi.fn()}
        setBinding={setBinding}
        executables={[{ id: 'codex', label: 'Codex' }]}
        devices={[{ id: 'mac-mini', label: 'Mac mini' }]}
        aliases={aliases}
      />,
    );
    expect(screen.getByText('未指定席位，按槽位自动匹配。')).toBeTruthy();
    const exe = screen.getByLabelText('席位可执行程序') as HTMLSelectElement;
    // 别名快照中出现的可执行程序自动补入
    expect([...exe.options].map((option) => option.value)).toEqual(['codex', 'claude']);
    const alias = screen.getByLabelText('席位模型别名') as HTMLSelectElement;
    expect([...alias.options].map((option) => option.value)).toEqual(['gpt']);
    const effort = screen.getByLabelText('席位思考强度') as HTMLSelectElement;
    expect([...effort.options].map((option) => option.value)).toEqual(['high', 'xhigh']);
    fireEvent.change(effort, { target: { value: 'xhigh' } });
    fireEvent.change(screen.getByLabelText('席位设备'), { target: { value: 'mac-mini' } });
    fireEvent.click(screen.getByRole('button', { name: '添加席位' }));
    expect(setBinding).toHaveBeenCalledWith({ seats: [{ executableId: 'codex', aliasId: 'gpt', effort: 'xhigh', deviceId: 'mac-mini' }] });
    expect(screen.getByTestId('seat-add-note').textContent).toContain('已添加第 1 个席位');
    expect(screen.getByTestId('unverified-seat-hint').textContent).toBe(UNVERIFIED_SEAT_HINT);

    // 切换可执行程序后别名与思考强度按新程序重新列出
    fireEvent.change(exe, { target: { value: 'claude' } });
    expect([...(screen.getByLabelText('席位模型别名') as HTMLSelectElement).options].map((option) => option.value)).toEqual(['sonnet']);
    await waitFor(() => expect(ipcMock.exeCapsList).toHaveBeenCalled());
  });

  it('已有席位的模板追加到列表末尾，重复席位不再加入', () => {
    const setBinding = vi.fn();
    const existing = { executableId: 'codex', aliasId: 'gpt', effort: 'high' as const, deviceId: 'local' };
    const aliases = [aliasView({ id: 'gpt', executable: 'codex', efforts: [effortView('high'), effortView('xhigh')] })];
    render(<SlotSeatSection node={node({ binding: bindingOf([existing]) })} onChange={vi.fn()} setBinding={setBinding} aliases={aliases} />);
    // 默认选中与已有席位相同的组合（本机 · 高）
    fireEvent.click(screen.getByRole('button', { name: '添加席位' }));
    expect(setBinding).not.toHaveBeenCalled();
    expect(screen.getByTestId('seat-add-note').textContent).toBe('这个席位已经在列表中。');
    fireEvent.change(screen.getByLabelText('席位思考强度'), { target: { value: 'xhigh' } });
    fireEvent.click(screen.getByRole('button', { name: '添加席位' }));
    expect(setBinding).toHaveBeenCalledWith({ seats: [existing, { ...existing, effort: 'xhigh' }] });
  });
});

describe('写入与隔离', () => {
  it('执行节点默认卡级隔离工作区；单写锁仍经隔离，切换不做本地假确认', () => {
    const onIsolationChange = vi.fn();
    const isolation: IsolationDefaults = { execution: 'sandbox', writeIsolation: 'git_worktree' };
    const { rerender } = render(
      <IsolationSection node={node()} onChange={vi.fn()} isolation={isolation} onIsolationChange={onIsolationChange} />,
    );
    expect(screen.getByTestId('sandbox-guard')).toBeTruthy();
    expect(screen.getByRole('radio', { name: '卡级隔离工作区（默认）' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('isolation-note').textContent).toBe(ISOLATION_NOTE.git_worktree);
    fireEvent.click(screen.getByRole('radio', { name: '单写锁' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onIsolationChange).toHaveBeenCalledWith({ ...isolation, writeIsolation: 'write_lock' });
    rerender(
      <IsolationSection
        node={node()}
        onChange={vi.fn()}
        isolation={{ ...isolation, writeIsolation: 'write_lock' }}
        onIsolationChange={onIsolationChange}
      />,
    );
    expect(screen.getByTestId('isolation-note').textContent).toContain('并不是直接写入');
  });

  it('直接写入工作区是独立选择：只记录意图，确认由服务端在发起编排时签发', () => {
    const onDirectChange = vi.fn();
    const isolation: IsolationDefaults = { execution: 'sandbox', writeIsolation: 'git_worktree' };
    const props = { node: node(), onChange: vi.fn(), isolation, onIsolationChange: vi.fn(), onDirectChange };
    const { rerender } = render(<IsolationSection {...props} />);
    expect(screen.queryByTestId('unsandboxed-note')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: DIRECT_WRITE_LABEL }));
    expect(onDirectChange).toHaveBeenCalledWith(true);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    rerender(<IsolationSection {...props} direct />);
    expect(screen.getByTestId('unsandboxed-note').textContent).toContain('服务端会为每次运行签发确认');
    fireEvent.click(screen.getByRole('checkbox', { name: DIRECT_WRITE_LABEL }));
    expect(onDirectChange).toHaveBeenLastCalledWith(false);
  });

  it('写入权限可在只读与允许修改之间切换', () => {
    const onChange = vi.fn();
    render(<IsolationSection node={node()} onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: '仅只读分析' }));
    expect(onChange).toHaveBeenCalledWith({ writePermission: 'read_only' });
    expect(screen.queryByRole('radio', { name: '单写锁' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: DIRECT_WRITE_LABEL })).toBeNull();
  });
});

describe('验证要求', () => {
  const card = { runId: 'run-1', taskCardId: 'card-1', rev: 3 };
  const DIGEST_A = 'a'.repeat(64);
  const DIGEST_B = 'b'.repeat(64);

  it('模板编辑中（无任务卡）跳过验证只做本地知情确认，不发出请求', async () => {
    render(<VerifierSection />);
    fireEvent.click(screen.getByRole('radio', { name: '跳过验证' }));
    fireEvent.click(screen.getByRole('button', { name: '确认跳过验证' }));
    await waitFor(() => expect(screen.getByRole('radio', { name: '跳过验证' }).getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(screen.getByRole('radio', { name: '仅提示' }));
    expect(screen.getByRole('radio', { name: '仅提示' }).getAttribute('aria-checked')).toBe('true');
    expect(ipcMock.cardVerifyOverride).not.toHaveBeenCalled();
  });

  it('运行中的任务卡：accept_unverified 挑战经确认后以同一冻结请求附票重发', async () => {
    ipcMock.cardVerifyOverride.mockRejectedValueOnce(confirmRequired(DIGEST_A)).mockResolvedValueOnce(undefined);
    render(<VerifierSection card={card} />);
    fireEvent.click(screen.getByRole('radio', { name: '跳过验证' }));
    await waitFor(() => expect(ipcMock.cardVerifyOverride).toHaveBeenCalledTimes(1));
    const first = ipcMock.cardVerifyOverride.mock.calls[0][0];
    expect(first).toEqual({ requestId: expect.any(String), ...card, mode: 'skip' });
    expect(first).not.toHaveProperty('confirm');
    // 服务端挑战经 ConfirmGate 展示（摘要与说明），确认前不重发
    expect(await screen.findByTestId('verify-summary')).toBeTruthy();
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(ipcMock.cardVerifyOverride).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '确认跳过验证' }));
    await waitFor(() => expect(ipcMock.cardVerifyOverride).toHaveBeenCalledTimes(2));
    expect(ipcMock.cardVerifyOverride.mock.calls[1][0]).toEqual({ ...first, confirm: { reason: 'accept_unverified', digest: DIGEST_A } });
    await waitFor(() => expect(screen.getByRole('radio', { name: '跳过验证' }).getAttribute('aria-checked')).toBe('true'));
    expect(screen.queryByRole('alertdialog')).toBeNull();

    // 非跳过的模式直接提交（新请求 ID，不附票）；跳过验证成功后服务端已令该卡 rev + 1，再次覆写携带递增后的修订号（R3 · M08）
    fireEvent.click(screen.getByRole('radio', { name: '仅提示' }));
    await waitFor(() => expect(ipcMock.cardVerifyOverride).toHaveBeenCalledTimes(3));
    const advisory = ipcMock.cardVerifyOverride.mock.calls[2][0];
    expect(advisory).toMatchObject({ ...card, rev: card.rev + 1, mode: 'advisory' });
    expect(advisory.requestId).not.toBe(first.requestId);
    expect(advisory).not.toHaveProperty('confirm');
  });

  it('携票重发遇 CONFIRM_DIGEST_MISMATCH：旧票作废、转确认已失效，只在用户点击后以同一冻结请求不附票重发', async () => {
    ipcMock.cardVerifyOverride
      .mockRejectedValueOnce(confirmRequired(DIGEST_A))
      .mockRejectedValueOnce({ code: 'CONFIRM_DIGEST_MISMATCH', message: 'digest mismatch', retryable: false, detail: { diagnostic: 'changed' } })
      .mockRejectedValueOnce(confirmRequired(DIGEST_B))
      .mockResolvedValueOnce(undefined);
    render(<VerifierSection card={card} />);
    fireEvent.click(screen.getByRole('radio', { name: '跳过验证' }));
    await screen.findByTestId('verify-summary');
    const first = ipcMock.cardVerifyOverride.mock.calls[0][0];
    fireEvent.click(screen.getByRole('button', { name: '确认跳过验证' }));
    const reissue = await screen.findByRole('button', { name: VERIFY_REISSUE_LABEL });
    expect(screen.getByRole('alertdialog').textContent).toContain('确认内容已变化');
    // 铁律：失效后不自动发出任何请求
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ipcMock.cardVerifyOverride).toHaveBeenCalledTimes(2);
    fireEvent.click(reissue);
    await waitFor(() => expect(ipcMock.cardVerifyOverride).toHaveBeenCalledTimes(3));
    expect(ipcMock.cardVerifyOverride.mock.calls[2][0]).toEqual(first);
    // 重新提交换来新挑战：确认后附新票重发（仍是同一 requestId）
    await waitFor(() => expect(screen.getByRole('button', { name: '确认跳过验证' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '确认跳过验证' }));
    await waitFor(() => expect(ipcMock.cardVerifyOverride).toHaveBeenCalledTimes(4));
    expect(ipcMock.cardVerifyOverride.mock.calls[3][0]).toEqual({ ...first, confirm: { reason: 'accept_unverified', digest: DIGEST_B } });
    await waitFor(() => expect(screen.getByRole('radio', { name: '跳过验证' }).getAttribute('aria-checked')).toBe('true'));
  });

  it('放弃失效的确认：不发出请求，验证要求保持原值', async () => {
    ipcMock.cardVerifyOverride
      .mockRejectedValueOnce(confirmRequired(DIGEST_A))
      .mockRejectedValueOnce({ code: 'CONFIRM_DIGEST_MISMATCH', message: 'digest mismatch', retryable: false, detail: { diagnostic: 'expired' } });
    render(<VerifierSection card={card} />);
    fireEvent.click(screen.getByRole('radio', { name: '跳过验证' }));
    await screen.findByTestId('verify-summary');
    fireEvent.click(screen.getByRole('button', { name: '确认跳过验证' }));
    await screen.findByRole('button', { name: VERIFY_REISSUE_LABEL });
    expect(screen.getByRole('alertdialog').textContent).toContain('确认已过期');
    fireEvent.click(screen.getByRole('button', { name: '放弃' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(ipcMock.cardVerifyOverride).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('radio', { name: '必须通过' }).getAttribute('aria-checked')).toBe('true');
  });

  it('只读预览检查清单、信任状态与自动修复上限', async () => {
    const configToml = '[defaults]\nself_heal_max = 3\n[[checks]]\nid = "lint"\n[[checks]]\nid = "test"\n';
    ipcMock.verifyProfileGet.mockResolvedValue({
      id: 'vp-1', source: 'repo', configSha256: 'a'.repeat(64), configToml, trustedAt: 5, trustedAuditSeq: 1, suggestions: [],
    });
    render(<VerifierSection projectId="p-1" />);
    const preview = await screen.findByTestId('verify-preview');
    expect(ipcMock.verifyProfileGet).toHaveBeenCalledWith({ projectId: 'p-1', runId: null });
    expect(preview.textContent).toContain('已信任');
    expect(preview.textContent).toContain('最多 3 轮');
    expect(preview.textContent).toContain('lint');
    expect(readVerifyPreview({ configToml: '', trustedAt: null })).toEqual({ checks: [], trusted: false, selfHealMax: null });
  });
});

describe('评审多样性', () => {
  /** 两个不同工具、不同别名，但实际模型属于同一（厂商，模型系列）。 */
  const familyAliases = [
    aliasView({ id: 'writer-fast', executable: 'codex', provider: 'Acme', cliModel: 'writer-v2.3-high' }),
    aliasView({ id: 'writer-deep', executable: 'agy', provider: 'Acme', cliModel: 'other-1', efforts: [effortView('xhigh', 'writer-4-preview')] }),
    aliasView({ id: 'writer-rival', executable: 'claude', provider: 'rival', cliModel: 'writer-2' }),
  ];
  const seatNode = (id: string, label: string, aliasId: string, executableId: string, effort: 'high' | 'xhigh' = 'high') =>
    node({ id, label, kind: 'review', binding: bindingOf([{ executableId, aliasId, effort, deviceId: 'local' }]) });

  it('按（厂商，模型系列）去重：不同工具、不同别名命中同一系列同样提示', () => {
    expect(familyName('writer-v2.3-high')).toBe('writer');
    expect(familyName('writer-4-preview')).toBe('writer');
    expect(familyName('Writer-Latest')).toBe('writer');
    const nodes = [
      seatNode('a', '甲', 'writer-fast', 'codex'),
      seatNode('b', '乙', 'writer-deep', 'agy', 'xhigh'),
      seatNode('c', '丙', 'writer-rival', 'claude'),
      seatNode('d', '丁', 'missing-alias', 'codex'),
    ];
    expect(familyDuplicates(nodes, familyAliases)).toEqual([{ provider: 'Acme', modelFamily: 'writer', nodes: ['甲', '乙'] }]);
    // 档位模型优先：同一别名在 high 档回落别名模型（other 系列），不再与甲同系列
    expect(familyDuplicates([nodes[0], seatNode('b', '乙', 'writer-deep', 'agy', 'high')], familyAliases)).toEqual([]);
    // 同工具同别名但不同厂商不合并；别名不在快照中的节点不参与
    expect(familyDuplicates([nodes[2], nodes[3]], familyAliases)).toEqual([]);
    render(<SmdpSection nodes={nodes} aliases={familyAliases} />);
    const note = screen.getByTestId('family-duplicate').textContent ?? '';
    expect(note).toContain('甲、乙');
    expect(note).toContain('Acme · writer');
    expect((screen.getByRole('radio', { name: '自动' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('checkbox', { name: '层级 L0' }) as HTMLInputElement).disabled).toBe(true);
  });

  it('R2 · M09（DEC-02）：厂商按原样大小写敏感比较（与后端 seat.rs 一致）——Acme 与 acme 不合并为同一系列', () => {
    const caseAliases = [
      aliasView({ id: 'writer-upper', executable: 'codex', provider: 'Acme', cliModel: 'writer-v2.3-high' }),
      aliasView({ id: 'writer-lower', executable: 'agy', provider: 'acme', cliModel: 'writer-4-preview' }),
    ];
    const nodes = [seatNode('a', '甲', 'writer-upper', 'codex'), seatNode('b', '乙', 'writer-lower', 'agy')];
    expect(familyDuplicates(nodes, caseAliases)).toEqual([]);
    render(<SmdpSection nodes={nodes} aliases={caseAliases} />);
    expect(screen.queryByTestId('family-duplicate')).toBeNull();
    // 同一厂商（大小写一致）仍按系列合并
    const sameCase = [caseAliases[0], { ...caseAliases[1], provider: 'Acme' }];
    expect(familyDuplicates(nodes, sameCase)).toEqual([{ provider: 'Acme', modelFamily: 'writer', nodes: ['甲', '乙'] }]);
  });

  it('提供修改入口时可切换模式', () => {
    const onSmdpChange = vi.fn();
    render(<SmdpSection smdp={{ mode: 'off', layers: [], l3AutoDismiss: false }} onSmdpChange={onSmdpChange} />);
    fireEvent.click(screen.getByRole('radio', { name: '轻量' }));
    expect(onSmdpChange).toHaveBeenCalledWith({ mode: 'lightweight', layers: [], l3AutoDismiss: false });
    // 非自定义模式下层级由后端决定，开关只读
    expect((screen.getByRole('checkbox', { name: '层级 L2' }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByTestId('smdp-mode-note').textContent).toContain('不启用');
  });

  it('自定义模式可逐级开关 L0–L4 目标层级（按层级顺序保存），并配置复现核验自动撤销', () => {
    const onSmdpChange = vi.fn();
    const smdp = { mode: 'custom' as const, layers: ['L2' as const, 'L4' as const], l3AutoDismiss: true };
    render(<SmdpSection smdp={smdp} onSmdpChange={onSmdpChange} />);
    for (const layer of ['L0', 'L1', 'L2', 'L3', 'L4']) {
      expect((screen.getByRole('checkbox', { name: `层级 ${layer}` }) as HTMLInputElement).disabled).toBe(false);
    }
    expect((screen.getByRole('checkbox', { name: '层级 L2' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: '层级 L0' }));
    expect(onSmdpChange).toHaveBeenLastCalledWith({ ...smdp, layers: ['L0', 'L2', 'L4'] });
    fireEvent.click(screen.getByRole('checkbox', { name: '层级 L3' }));
    expect(onSmdpChange).toHaveBeenLastCalledWith({ ...smdp, layers: ['L2', 'L3', 'L4'] });
    fireEvent.click(screen.getByRole('checkbox', { name: '层级 L2' }));
    expect(onSmdpChange).toHaveBeenLastCalledWith({ ...smdp, layers: ['L4'] });
    fireEvent.click(screen.getByRole('checkbox', { name: L3_AUTO_DISMISS_LABEL }));
    expect(onSmdpChange).toHaveBeenLastCalledWith({ ...smdp, l3AutoDismiss: false });
  });
});

describe('调度调整文案', () => {
  it('覆盖全部调整类型，并给出不可用原因', () => {
    expect(Object.keys(ROUTE_ADJUSTMENT_TITLE)).toHaveLength(10);
    const from = { executableId: 'codex', aliasId: 'gpt', deviceId: 'mac' };
    expect(routeAdjustmentText({ kind: 'seat_unavailable', slot: 'executor', from, to: from, reason: 'user_switched' }))
      .toContain('用户选择改用其他席位');
    expect(routeAdjustmentText({ kind: 'quota_exhausted', slot: 'executor', from, to: null, retryAfterMs: null }))
      .toBe('额度用尽，暂无可替代的席位');
    for (const [mode, action] of [['suggested', '建议采用'], ['applied', '已自动采用']] as const) {
      expect(routeAdjustmentText({
        kind: 'data_driven', slot: 'executor', from, to: { ...from, aliasId: 'gpt-next' },
        prefix: 'test', lowerBoundPermille: 725, samples: 12, mode,
      })).toBe(`${action} gpt-next（有效样本 12，胜率下限 72.5%）`);
    }
    expect(SWITCH_SEAT_NOTE).toContain('改用其他席位');
  });
});

describe('席位确认载荷', () => {
  const challenge = {
    runId: 'run-1', cardKey: 'TC-01', nodeId: 'exec', slot: 'executor',
    seat: { executableId: 'codex', aliasId: 'gpt', effort: 'high', deviceId: 'mac-mini' },
    provider: 'codex', model: 'gpt-large', rule: null, reason: 'unsandboxed_write', unverified: ['sandbox'],
  };

  /** 后端 placement.rs 的真实 PlacementRule 对象（SeatChallenge.rule 为 Option<PlacementRule>，不是字符串）。 */
  const placementRule = {
    id: 'rule-remote-codex', enabled: true,
    selector: { executable: 'codex', deviceScope: { device: 'mac-mini' } },
    effect: 'confirm', origin: 'user', reason: '远端设备需人工确认',
  };
  const placementChallenge = { ...challenge, reason: 'placement_confirm', rule: placementRule, unverified: [] };

  function renderPolicy(context: unknown): DecisionDetailsPolicy {
    let policy: DecisionDetailsPolicy | null = null;
    const decision = {
      id: 'd-1', kind: 'seat_confirm', state: 'pending', taskCardId: null, stepId: null, anchorSpanId: null, title: '',
      context: JSON.stringify(context), options: [], choice: null, note: null, createdAt: 0, resolvedAt: null, rev: 1,
    } as unknown as DecisionView;
    render(
      <DecisionDetails decision={decision}>
        {(next) => {
          policy = next;
          return next.panel(false);
        }}
      </DecisionDetails>,
    );
    return policy as unknown as DecisionDetailsPolicy;
  }

  it('解析后端真实的席位挑战结构（不含候选席位列表）', () => {
    expect(readSeat(JSON.stringify(challenge))).toEqual({
      rule: null, ruleRequired: false, device: 'mac-mini', seat: 'codex · gpt-large', reason: 'unsandboxed_write',
      unverified: ['sandbox'],
    });
    expect(readSeat(JSON.stringify(placementChallenge))).toEqual({
      rule: '设备 mac-mini · 可执行文件 codex → 需确认（远端设备需人工确认）', ruleRequired: true, device: 'mac-mini',
      seat: 'codex · gpt-large', reason: 'placement_confirm', unverified: [],
    });
    // 本机席位显示为「本机」；模型缺省时退回席位别名
    expect(readSeat(JSON.stringify({ ...placementChallenge, model: null, seat: { ...challenge.seat, deviceId: 'local' } })))
      .toMatchObject({ device: '本机', seat: 'codex · gpt' });
  });

  it('放置规则对象形状不完整时视为无法识别命中规则', () => {
    for (const rule of [null, { ...placementRule, effect: 'maybe' }, { ...placementRule, selector: { deviceScope: 'nowhere' } }]) {
      expect(readSeat(JSON.stringify({ ...placementChallenge, rule }))).toMatchObject({ rule: null, ruleRequired: true });
    }
  });

  it('非放置规则的确认不因缺少命中规则而禁用，确认原因随挑战走', () => {
    const current = renderPolicy(challenge);
    expect(current.blockedReason('confirm_seat')).toBeNull();
    expect(current.challengeReason('confirm_seat')).toBe('unsandboxed_write');
    expect(screen.getByText('隔离沙箱尚未验证')).toBeTruthy();
    expect(screen.getByText(SWITCH_SEAT_NOTE)).toBeTruthy();
    expect(screen.queryByText('命中规则')).toBeNull();
  });

  it('放置规则确认：真实 PlacementRule 对象可识别，确认可用并展示中文规则摘要；无候选席位时说明由调度自动改派', () => {
    const current = renderPolicy(placementChallenge);
    expect(current.blockedReason('confirm_seat')).toBeNull();
    expect(current.challengeReason('confirm_seat')).toBe('placement_confirm');
    expect(screen.getByText('设备 mac-mini · 可执行文件 codex → 需确认（远端设备需人工确认）')).toBeTruthy();
    expect(screen.getByTestId('seat-switch-pick').textContent).toContain('自动挑选下一个可用席位');
    expect(document.body.textContent).not.toContain('rule-remote-codex');
  });

  it('放置规则确认缺少规则对象时只禁用确认', () => {
    const current = renderPolicy({ ...placementChallenge, rule: null });
    expect(current.blockedReason('confirm_seat')).toContain('无法识别命中规则');
  });
});
