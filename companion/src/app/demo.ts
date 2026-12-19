// 演示数据适配点：src/** 中唯一允许引用 fixtures/** 的模块（纪律单测断言）。
// 本阶段十二个静态交互屏全部由 demo-* 夹具驱动；接入真实会话后只需把本模块换成会话数据源，
// 屏组件只消费下列只读常量，形状由 src/ccp/bindings 与 ./view 的类型约束（夹具侧以 satisfies 绑定）。

export { DEMO_HELLO, DEMO_PATHS } from '../../fixtures/demo-hello';
export { DEMO_CONNECTION, DEMO_PUSH_SAMPLE, DEMO_SESSION } from '../../fixtures/demo-session';
export { DEMO_INBOX, DEMO_INBOX_EVENTS } from '../../fixtures/demo-inbox';
export {
  DEMO_FILE_SEARCH,
  DEMO_ORCH_DRAFT,
  DEMO_PROJECTS,
  DEMO_RACE_SEATS,
  DEMO_RACE_START,
} from '../../fixtures/demo-compose';
export { DEMO_PAIRING } from '../../fixtures/demo-pair';
export { DEMO_DECISION, DEMO_DECISION_DRAFT, DEMO_FUSE, DEMO_FUSE_ACCEPT } from '../../fixtures/demo-decision';
export { DEMO_ACK_PRIOR_REMOTE_JOB, DEMO_GUARD_FORBIDDEN, DEMO_PRIOR_JOB } from '../../fixtures/demo-boundary';
export {
  DEMO_DIFF_CLEAN,
  DEMO_DIFF_OUT_OF_SCOPE,
  DEMO_MERGE_DRAFT,
  DEMO_PREVIEW_CLEAN,
  DEMO_PREVIEW_OUT_OF_SCOPE,
} from '../../fixtures/demo-diff';
export { DEMO_SIGN_BUDGET, DEMO_SIGN_DISPATCH, DEMO_SIGN_MERGE, DEMO_SIGN_REMOTE } from '../../fixtures/demo-sign';
export { DEMO_EVIDENCE, DEMO_RACE_RESULT, DEMO_SEAT_OUTCOMES, DEMO_VERIFIER } from '../../fixtures/demo-evidence';
export {
  DEMO_RESUME_CURSOR,
  DEMO_RESUME_EVENTS,
  DEMO_RESUME_GAP,
  DEMO_RESUME_OK,
  DEMO_STALE,
} from '../../fixtures/demo-resume';
