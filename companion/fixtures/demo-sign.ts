// 演示夹具：所见即所签（CONFIRMATION_REQUIRED 的 detail 一律 satisfies ConfirmationRequiredDetail）。
// merge 一例逐字取自 crates/arr-ccp/vectors/challenge.json（expectedChallengeHex 即其 challenge_hex）；
// 其余三例按同一口径（ccp/digest.ts 的 webauthnChallenge）离线算出，单测在 TS 实现上逐例重算对拍。

import type { SignCase } from '../src/app/view';

const DEVICE_ID = 'demo-phone-1';
const SESSION_ID = '44444444444444444444444444444444';

const MERGE_PATHS = Array.from(
  { length: 60 },
  (_, index) => `demo-web/src/pages/page-${String(index + 1).padStart(2, '0')}.tsx`,
);

export const DEMO_SIGN_MERGE = {
  id: 'merge',
  title: '合入 demo-web 沙箱产出',
  tier: 't2',
  request: {
    method: 'merge.apply',
    action: 'merge.apply',
    tier: 't2',
    deviceId: DEVICE_ID,
    sessionId: SESSION_ID,
    requestId: 'demo-request-1',
  },
  detail: {
    confirm: {
      reason: 'merge_apply',
      digest: '2222222222222222222222222222222222222222222222222222222222222222',
      summary: {
        title: '合入 demo-web 沙箱产出',
        project: 'demo-web',
        target: 'main',
        files: 60,
        rollbackMinutes: 15,
        policyEcho: { allowNetwork: false, reviewer: 'demo-reviewer' },
      },
    },
    params: {
      digest: '3333333333333333333333333333333333333333333333333333333333333333',
      normalized: {
        runId: 'run-merge-1',
        taskCardId: 'card-1',
        expectedOutputsDigest: '0a1b2c3d4e5f6a7b0a1b2c3d4e5f6a7b0a1b2c3d4e5f6a7b0a1b2c3d4e5f6a7b',
        expectedTargetState: 'clean',
        approvedOutOfScopePaths: [],
        paths: MERGE_PATHS,
        allowRemerge: false,
      },
    },
    webauthn: { nonce: 'ERERERERERERERERERERERERERERERERERERERERERE', rpId: 'example.com', expiresAt: 1765250300000 },
  },
  expectedChallengeHex: '32cd61166e6bbc9cf5d8c6f11a267c2199728e734cf25b31b48ac348cf840036',
} satisfies SignCase;

export const DEMO_SIGN_DISPATCH = {
  id: 'dispatch',
  title: '派发沙箱任务到 demo-api',
  tier: 't2',
  request: {
    method: 'orch.start',
    action: 'sandbox_write',
    tier: 't2',
    deviceId: DEVICE_ID,
    sessionId: SESSION_ID,
    requestId: 'demo-request-2',
  },
  detail: {
    confirm: {
      reason: 'task_dispatch',
      digest: '5555555555555555555555555555555555555555555555555555555555555555',
      summary: { title: '派发沙箱任务到 demo-api', project: 'demo-api', isolation: '独立工作树' },
    },
    params: {
      digest: '6666666666666666666666666666666666666666666666666666666666666666',
      normalized: {
        projectId: 'demo-api',
        mode: 'sandbox_write',
        prompt: '为预算熔断补充按项目粒度的校验，并补齐单元测试。',
        refs: ['demo-api/src/budget/guard.ts'],
        maxBudgetTokens: 150000,
      },
    },
    webauthn: { nonce: 'IiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiI', rpId: 'example.com', expiresAt: 1765250300000 },
  },
  expectedChallengeHex: 'ba4ebef86fed7c85edaaef0696074ddea46971d5904081fd34668a9540802c4b',
  budgetField: 'maxBudgetTokens',
} satisfies SignCase;

export const DEMO_SIGN_BUDGET = {
  id: 'budget',
  title: '为熔断任务追加预算',
  tier: 't2',
  request: {
    method: 'decision.resolve',
    action: 'budget_extend',
    tier: 't2',
    deviceId: DEVICE_ID,
    sessionId: SESSION_ID,
    requestId: 'demo-request-3',
  },
  detail: {
    confirm: {
      reason: 'budget_extend',
      digest: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      summary: { title: '为熔断任务追加预算', project: 'demo-api' },
    },
    params: {
      digest: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      normalized: {
        runId: 'run-fuse-1',
        decisionId: 'dec-fuse-1',
        expectedRev: 2,
        choice: 'extend',
        addBudgetTokens: 100000,
      },
    },
    webauthn: { nonce: 'MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzM', rpId: 'example.com', expiresAt: 1765250300000 },
  },
  expectedChallengeHex: 'd85f527d30cd190b228fc0483cbf7be3b9f0d4fcaed218593c0676f4260fe181',
  budgetField: 'addBudgetTokens',
} satisfies SignCase;

export const DEMO_SIGN_REMOTE = {
  id: 'remote',
  title: '在远端节点重试任务',
  tier: 't3',
  request: {
    method: 'decision.resolve',
    action: 'remote_redispatch',
    tier: 't3',
    deviceId: DEVICE_ID,
    sessionId: SESSION_ID,
    requestId: 'demo-request-4',
  },
  detail: {
    confirm: {
      reason: 'remote_redispatch',
      digest: '7777777777777777777777777777777777777777777777777777777777777777',
      summary: { title: '在远端节点重试任务', project: 'demo-cli', node: 'demo-node-1' },
    },
    params: {
      digest: '8888888888888888888888888888888888888888888888888888888888888888',
      normalized: {
        runId: 'run-remote-1',
        decisionId: 'dec-remote-1',
        expectedRev: 5,
        choice: 'retry',
        ackPriorRemoteJob: {
          remoteJobId: 'job-7',
          priorSummaryDigest: '9999999999999999999999999999999999999999999999999999999999999999',
        },
      },
    },
    webauthn: { nonce: 'REREREREREREREREREREREREREREREREREREREREREQ', rpId: 'example.com', expiresAt: 1765250300000 },
    confirmCode: { length: 4 },
  },
  expectedChallengeHex: 'd3a88d9f2acaebbf8a7c92f9fc4acb3c7a48ab2c14eec0a95ea09b082f9e4aee',
} satisfies SignCase;
