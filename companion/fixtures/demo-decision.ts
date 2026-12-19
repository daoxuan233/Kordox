// 演示夹具：决策详情（选项 + T1 滑块）与熔断预算（环形仪数据、验证结果、可选动作）。

import type { DecisionResolveParams } from '../src/ccp/bindings/DecisionResolveParams';
import type { DecisionView, FuseView } from '../src/app/view';

export const DEMO_DECISION = {
  title: '架构方案分歧',
  question: '沙箱网络策略采用哪种方案？',
  options: [
    {
      id: 'merge-both',
      title: '综合并标注分歧',
      detail: '两种方案都保留，分歧点标注后交给验证阶段裁决。',
      recommended: true,
    },
    {
      id: 'isolate-first',
      title: '先落地完整工作树隔离',
      detail: '暂不开放网络代理，后续再补网络策略。',
      recommended: false,
    },
    {
      id: 'offline-verify',
      title: '验证阶段默认断网',
      detail: '只放行包管理域名的代理。',
      recommended: false,
    },
  ],
} satisfies DecisionView;

export const DEMO_DECISION_DRAFT = {
  runId: 'run-decide-1',
  decisionId: 'dec-1',
  expectedRev: 3,
  choice: 'merge-both',
  auth: { requestId: 'demo-request-5', ts: 1765250000000, sig: 'AAAA' },
} satisfies DecisionResolveParams;

export const DEMO_FUSE = {
  title: '轮次已达上限，验证全部通过',
  consumedTokens: 142800,
  maxTokens: 800000,
  checks: [
    { label: '格式检查', ok: true },
    { label: '静态检查', ok: true },
    { label: '单元测试 47/47', ok: true },
  ],
  remaining: '仅余一条命名方面的次要建议。',
} satisfies FuseView;

export const DEMO_FUSE_ACCEPT = {
  runId: 'run-fuse-1',
  decisionId: 'dec-fuse-1',
  expectedRev: 2,
  choice: 'accept',
  auth: { requestId: 'demo-request-6', ts: 1765250000000, sig: 'AAAA' },
} satisfies DecisionResolveParams;
