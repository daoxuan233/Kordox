/**
 * ErrorCard 文案目录（FE-02）：把 AppError.code 映射为友好的中文标题 / 正文 / 操作指引与视觉语气。
 *
 * - 没有专门文案的错误码按分组（解析 / 进程 / 存储 …）给出通用说明。
 * - 重点场景（定稿 §4.4.3 / §9.3）：
 *   · PLACEMENT_RULE_DENIED / EXECUTABLE_DISABLED：放置规则或驱动配置阻止执行；
 *   · 远端传输（REMOTE_* 错误码）：各自的处置方式；结果不明时禁止重放、需人工确认时不代替用户补传确认参数；
 *   · agy 的 FAILED_PRECONDITION（映射为 AGY_PROXY_PRECONDITION，或出现在其他错误的原文中）：代理变量指引；
 *   · LEGACY：历史记录中已退役的错误码，只读展示「历史错误」，不提供重试。
 * - action 只是「建议的界面操作」标识，由使用方决定是否提供（例如 openNodes → 打开 NodesModal）。
 */

import type { AppError, AppErrorCode } from '../../ipc/errors';
import {
  REMOTE_AUTH_RECOVERY,
  isExternalApprovalError,
  isRemoteErrorCode,
  isResolveErrorCode,
  isU01ErrorCode,
} from '../../ipc/errors';

export type ErrorTone = 'error' | 'warn' | 'lock' | 'info';
export type ErrorActionHint = 'openNodes' | 'linkProject' | 'checkRemote';

export interface ErrorCopy {
  title: string;
  body: string;
  hint: string | null;
  tone: ErrorTone;
  action: ErrorActionHint | null;
}

const PROXY_HINT =
  '在系统环境变量中配置 HTTPS_PROXY / HTTP_PROXY（注意大小写与端口），重启 Kordox 让子进程继承后，到「算力池」执行一键复检。';

type CopyEntry = Omit<ErrorCopy, 'tone' | 'action'> & Partial<Pick<ErrorCopy, 'tone' | 'action'>>;

const COPY: Partial<Record<AppErrorCode, CopyEntry>> = {
  EXECUTABLE_DISABLED: {
    title: '该 CLI 不允许在本机运行',
    body: '目标工具已禁用，或未配置为可在本机运行。',
    hint: '在「算力池」查看禁用原因。',
    tone: 'lock',
    action: 'openNodes',
  },

  /* ── 远端传输链路（REMOTE_* 错误码；远端人工确认见 EXTERNAL_APPROVAL_COPY） ── */
  REMOTE_UNAVAILABLE: {
    title: '远端传输不可用',
    body: '远端传输插件没有响应或尚未就绪，远端角色暂不可用。本机角色不受影响。',
    hint: '在「算力池」检查对应远端设备与传输插件的配置，然后一键复检。',
    tone: 'warn',
    action: 'openNodes',
  },
  REMOTE_AUTH_FAILED: {
    title: '远端传输鉴权失败',
    body: '远端拒绝了鉴权（HTTP 401 / 403，可能是会话凭据已过期）。',
    hint: REMOTE_AUTH_RECOVERY,
    action: 'openNodes',
  },
  REMOTE_RESULT_UNKNOWN: {
    title: '远端结果不明',
    body: '提交远端任务时写请求超时或网关返回错误，无法确定远端是否已创建任务。为避免重复执行，应用禁止自动重放创建请求。',
    hint: '先在远端核对该项目最近的任务；确认未创建后再手动重新发送。',
    tone: 'warn',
    action: 'checkRemote',
  },
  REMOTE_NODE_OFFLINE: {
    title: '远端节点离线',
    body: '目标节点当前离线。固定节点不自动改派；自动路由也不会跨厂商回落。',
    hint: '到「算力池」复检远端设备并预览路由。',
    tone: 'warn',
    action: 'openNodes',
  },

  PLACEMENT_RULE_DENIED: {
    title: '放置规则拒绝执行',
    body: '当前安全策略不允许在所选设备上运行该目标。',
    hint: '查看安全策略，或改选符合规则的设备。',
    tone: 'lock',
  },
  CONFIRMATION_REQUIRED: { title: '需要确认', body: '此操作需要显式确认，尚未执行。', hint: null, tone: 'warn' },
  CONFIRM_DIGEST_MISMATCH: { title: '确认与当前操作不符', body: '请重新核对当前操作并确认。', hint: null, tone: 'warn' },
  GUARD_FORBIDDEN: { title: '操作未获授权', body: '当前渠道或授权范围不允许此操作。', hint: null, tone: 'lock' },
  IDEMPOTENCY_CONFLICT: { title: '请求标识冲突', body: '相同请求标识已用于不同的操作内容。', hint: null },
  SANDBOX_MERGE_STALE: { title: '合入前置状态已变更', body: '请刷新合入预览后再确认。', hint: null, tone: 'warn' },
  SANDBOX_MERGE_DUPLICATE: { title: '产出已经合入', body: '此产出已有合入记录。', hint: null, tone: 'info' },

  /* ── 编排运行时 / 安全边界（M1-F05：补齐友好文案，不再落到通用「操作失败」） ── */
  ORCH_INVALID_TRANSITION: { title: '运行状态已变化', body: '该操作与运行的当前状态不符，未执行。', hint: '刷新后按最新状态操作。', tone: 'warn' },
  DECISION_STALE: { title: '决策已被处理或已更新', body: '这张决策卡已在别处处理，或内容已更新。', hint: '按最新内容重新决策。', tone: 'warn' },
  PLAN_OUTPUT_INVALID: { title: '规划结果格式不符', body: '规划步骤的产出不符合约定格式，未继续派发。', hint: '重新发起规划。', tone: 'warn' },
  SANDBOX_VIOLATION: { title: '越界操作已拦截', body: '执行过程试图越出隔离范围，已被拦截。', hint: '核对任务的写入范围后重新发起。', tone: 'lock' },
  EXECUTION_MODE_FORBIDDEN: { title: '不允许该执行方式', body: '当前设置不允许以所选方式执行。', hint: '改用允许的执行方式，或先完成实测。', tone: 'lock' },

  /* ── 验证 / 收割 / 工作树供给 / 上下文包 / 协议与能力核验 ── */
  VERIFY_FAILED: {
    title: '验证未通过',
    body: '任务产出没有通过验证命令，尚未进入后续步骤。',
    hint: '在决策卡片查看验证输出，选择修复后重试或跳过验证。',
    tone: 'warn',
  },
  VERIFY_UNTRUSTED: {
    title: '验证命令尚未受信',
    body: '该验证命令还没有获得信任，Kordox 不会自动执行它。',
    hint: '核对命令内容后在决策卡片中明确信任，或跳过本次验证。',
    tone: 'lock',
  },
  HARVEST_INTEGRITY_VIOLATION: {
    title: '收割产出完整性异常',
    body: '收回的产出与预期清单不一致（缺失、多出或摘要不符），已停止合入。',
    hint: '在决策卡片查看发现项后决定是否接受。',
    tone: 'lock',
  },
  WORKTREE_PROVISION_FAILED: {
    title: '无法准备隔离工作区',
    body: '为本次任务创建隔离工作区失败，任务尚未开始执行。',
    hint: '检查项目仓库状态与磁盘空间后重试。',
    tone: 'warn',
  },
  CONTEXT_BUNDLE_INCOMPLETE: {
    title: '任务上下文不完整',
    body: '发往执行设备的上下文包缺少必需内容，已拒绝派发。',
    hint: '刷新项目文件后重新发起。',
    tone: 'warn',
  },
  CNP_VERSION_UNSUPPORTED: {
    title: '算力节点协议版本不兼容',
    body: '目标设备使用的协议版本不受当前版本支持。',
    hint: '升级目标设备上的节点程序后到「算力池」一键复检。',
    tone: 'warn',
    action: 'openNodes',
  },
  CAPABILITY_UNVERIFIED: {
    title: '设备能力尚未核验',
    body: '目标设备声明的能力还没有通过核验，暂不向其派发任务。',
    hint: '到「算力池」对该设备一键复检。',
    tone: 'warn',
    action: 'openNodes',
  },
  LEGACY: {
    title: '历史错误',
    body: '这条记录来自旧版本，使用了已退役的错误码；原始消息仍完整保留，仅供查阅。',
    hint: '无需处理；如需重新执行，请按当前流程重新发起。',
    tone: 'info',
  },

  /* ── 随行设备通道：协议 / 配对 / 会话 / 请求签名与防重放 / 限流（M2 Companion · 12 个） ── */
  PROTOCOL_VERSION: {
    title: '随行端协议版本不兼容',
    body: '随行设备与桌面端使用的通信协议版本不一致，本次请求未执行。',
    hint: '把随行设备上的应用与桌面端更新到同一版本后再试。',
    tone: 'warn',
  },
  DEVICE_NOT_PROVISIONED: {
    title: '设备尚未完成配对',
    body: '该随行设备还没有在桌面端完成配对登记，暂不能发起操作。',
    hint: '在桌面端重新发起配对，并在随行设备上完成确认。',
    tone: 'lock',
  },
  DEVICE_REVOKED: {
    title: '设备授权已吊销',
    body: '该随行设备的授权已在桌面端吊销，它发出的请求都会被拒绝。',
    hint: '如需继续使用，请在桌面端重新配对该设备。',
    tone: 'lock',
  },
  SESSION_EXPIRED: {
    title: '连接会话已过期',
    body: '随行设备与桌面端之间的会话已超时失效，本次请求未执行。',
    hint: '重新连接桌面端，建立新会话后再试。',
    tone: 'warn',
  },
  SIGNATURE_INVALID: {
    title: '请求签名校验未通过',
    body: '请求的签名与已登记的设备密钥不符，已拒绝执行。',
    hint: '确认使用的是已配对的设备；若反复出现，请在桌面端重新配对。',
    tone: 'lock',
  },
  REQUEST_EXPIRED: {
    title: '请求已超出有效期',
    body: '请求的签发时间超出了允许的时间窗口，已拒绝执行。',
    hint: '校准随行设备的系统时间后重新发起。',
    tone: 'warn',
  },
  REQUEST_REPLAYED: {
    title: '重复的请求已拦截',
    body: '同一请求此前已经提交过；为防止重放，本次重复提交未执行。',
    hint: '刷新后按最新状态重新发起操作。',
    tone: 'lock',
  },
  RUN_STATE_STALE: {
    title: '运行快照已过期',
    body: '提交时依据的运行状态已不是最新，本次操作未执行。',
    hint: '刷新运行状态后重新操作。',
    tone: 'warn',
  },
  ROLLBACK_TARGET_DRIFTED: {
    title: '回滚状态不匹配',
    body: '目标中的文件状态与本次回滚请求的预期状态不一致，已停止回滚。',
    hint: '逐个核对列出的文件；若核对无误且桌面端提供强制回滚入口，可确认后强制回滚（会先为当前状态另建快照）。',
    tone: 'warn',
  },
  SHADOW_MISSING: {
    title: '所需快照缺失或无法验证',
    body: '找不到或无法验证这次合入前建立的快照与清单，无法执行回滚；目标文件保持不变。',
    hint: '如需撤销本次合入，请在目标中手动处理相应改动。',
    tone: 'warn',
  },
  WEBAUTHN_ALG_UNSUPPORTED: {
    title: '通行密钥算法不受支持',
    body: '该设备生成的通行密钥使用了不受支持的签名算法，无法完成登记或验证。',
    hint: '换用支持常见签名算法的浏览器或设备后重新登记。',
    tone: 'warn',
  },
  RATE_LIMITED: {
    title: '请求过于频繁',
    body: '短时间内的请求次数超过了上限，已暂时限流。',
    hint: '稍候片刻再试。',
    tone: 'warn',
  },

  /* ── 本机 CLI 前置条件 ── */
  AGY_PROXY_PRECONDITION: {
    title: 'agy 前置条件失败（FAILED_PRECONDITION）',
    body: 'agy 返回 FAILED_PRECONDITION (400)：多为子进程没有拿到代理环境变量，无法访问模型服务。',
    hint: PROXY_HINT,
    tone: 'warn',
    action: 'openNodes',
  },
  EXECUTABLE_NOT_FOUND: {
    title: '找不到 CLI 可执行文件',
    body: 'PATH 中找不到目标 CLI（agy / codex / node）。',
    hint: '安装对应 CLI 或修正 PATH 后重启应用，再到「算力池」一键复检。',
    tone: 'warn',
    action: 'openNodes',
  },

  /* ── 前端本地 ── */
  CLIENT_IPC_UNAVAILABLE: {
    title: '未连接到桌面后端',
    body: '当前页面不在 Tauri 运行时中，无法调用后端命令。',
    hint: '桌面端请通过 npm run tauri dev 启动；浏览器预览请使用 npm run dev:mock（仅开发构建可用）。',
    tone: 'warn',
  },
  CLIENT_IPC_VERSION_MISMATCH: {
    title: '前后端 IPC 版本不一致',
    body: '后端报告的接口版本与前端期望不符，继续运行可能导致数据错乱。',
    hint: '请同时重新构建前端与后端（npm run tauri dev / build）。',
  },
  CLIENT_PROTOCOL: {
    title: '后端返回了未约定的数据',
    body: '后端返回的错误码或负载形状不在契约之内。',
    hint: '复制诊断并反馈给开发者（附带后端版本）。',
  },
  CLIENT_UNKNOWN: {
    title: '发生未知错误',
    body: '出现了无法分类的异常。',
    hint: '复制诊断以便排查；可尝试重试。',
  },

  /* ── 通用 ── */
  NOT_IMPLEMENTED: {
    title: '功能尚未实现',
    body: '后端暂未提供该命令（对应的后端卡尚未合入）。',
    hint: null,
    tone: 'info',
  },
  INVALID_ARGUMENT: { title: '请求参数不合法', body: '后端拒绝了本次请求的参数。', hint: null },
  NOT_FOUND: { title: '目标不存在', body: '请求的对象不存在或已被删除。', hint: '刷新列表后重试。' },
  DB_ERROR: { title: '数据库错误', body: '本地数据库读写失败。', hint: '复制诊断并重试；若持续出现请检查磁盘空间与权限。' },
  CONFIG_NOT_FOUND: { title: '找不到配置文件', body: '未找到 model-aliases.json。', hint: '检查配置目录后在「模型映射」页重载。' },
  CONFIG_INVALID: {
    title: '配置文件校验失败',
    body: 'model-aliases.json 未通过校验，已保留上一版快照继续运行。',
    hint: '按校验问题列表修正配置后重载。',
    tone: 'warn',
  },
  CROSS_PROVIDER_FORBIDDEN: {
    title: '禁止跨厂商替身',
    body: '该角色不允许使用其他厂商的模型；应用永远不会静默替换为别家模型。',
    hint: '改选该角色允许的别名。',
    tone: 'lock',
  },
  NODE_UNAVAILABLE: { title: '节点不可用', body: '目标节点未启用或不属于该角色。', hint: '到「算力池」查看节点状态。', action: 'openNodes' },
  UNSAFE_ARGUMENT: { title: '参数未通过安全校验', body: '渲染后的命令行参数包含不允许的字符，已拒绝执行。', hint: null, tone: 'lock' },
  PROMPT_TOO_LARGE: { title: '输入内容过长', body: 'prompt 超过上限（128 KiB），未创建任何运行。', hint: '精简输入或减少引用文件后重试。', tone: 'warn' },
  PROCESS_SPAWN_FAILED: { title: '无法启动 CLI 进程', body: '子进程启动失败。', hint: '到「算力池」检查 CLI 路径与形态。', action: 'openNodes' },
  PROCESS_TIMEOUT: { title: '运行超时', body: '子进程在时限内没有结束，进程树已清理。', hint: null, tone: 'warn' },
  PROCESS_EXIT_NONZERO: { title: 'CLI 非零退出', body: '子进程以非零退出码结束。', hint: '展开原始流查看 stderr。' },
  RUN_NOT_ACTIVE: { title: '运行已结束', body: '该运行已处于终态，无法再取消。', hint: null, tone: 'info' },
  CANCELLED_BY_USER: { title: '已由用户取消', body: '该运行已按你的操作取消，已归档的原始行保持不变。', hint: null, tone: 'info' },
  APP_RESTARTED: { title: '应用重启导致运行中断', body: '应用退出时该运行仍在进行，已标记为中断。', hint: null, tone: 'info' },
  PROJECT_PATH_INVALID: { title: '项目路径无效', body: '所选路径不是可访问的目录。', hint: null, tone: 'warn' },
  PROJECT_ALREADY_REGISTERED: { title: '项目已登记', body: '该目录已经在项目列表中。', hint: null, tone: 'info' },
  PROJECT_WRITE_LOCKED: {
    title: '项目已有写入会话',
    body: '此项目同时只允许一个默认隔离模式的写入会话。',
    hint: '结束或取消现有会话，或改用 Git Worktree 隔离。',
    tone: 'lock',
  },
  MERGE_QUEUED: {
    title: '已加入合并队列',
    body: '当前产出已提交至合并队列，正等待前序条目与验证完成后自动推进。',
    hint: '可在工作流面板查看合并队列进度，无需重复操作。',
    tone: 'info',
  },
  MERGE_CONFLICT: {
    title: '合入与目标修改冲突',
    body: '无法按审阅时的基线合入目标文件。',
    hint: '检查目标文件和 Git 暂存区，再重新审阅差异。',
    tone: 'warn',
  },
  INTERRUPT_GUARD_TRIGGERED: {
    title: '高危指令已安全拦截',
    body: '检测到潜在破坏性命令、越界写入或敏感凭据读取，已即时中止活跃子进程，已产出文件完整保留。',
    hint: '在决策卡片选择「由规划席位重编任务卡」「断点重试」或「中控全停」。',
    tone: 'lock',
  },
  PATH_OUTSIDE_PROJECT: { title: '路径越出项目根', body: '只允许访问项目目录内的文件。', hint: null, tone: 'lock' },
  FILE_TOO_LARGE: { title: '文件过大', body: '文件超过预览上限，仅显示元信息。', hint: null, tone: 'info' },
};

function groupCopy(code: AppErrorCode): Omit<ErrorCopy, 'tone' | 'action'> & { tone?: ErrorTone } {
  if (isResolveErrorCode(code)) {
    return {
      title: '模型别名解析失败',
      body: '目标角色 / 别名 / 思考强度 / 节点的组合无法解析（不做静默降级）。',
      hint: '在「模型映射」页查看可用组合与实测状态。',
      tone: 'warn',
    };
  }
  if (isRemoteErrorCode(code)) {
    return { title: '远端链路错误', body: '远端传输链路返回错误。', hint: '到「算力池」一键复检。' };
  }
  return { title: '操作失败', body: '请求没有成功完成。', hint: null };
}

/** 文案中的通用标题（未列出的解析类错误码给出具体名称，方便定位）。 */
const RESOLVE_TITLES: Partial<Record<AppErrorCode, string>> = {
  ROLE_UNKNOWN: '未知角色',
  ALIAS_NOT_FOUND: '别名不存在',
  ALIAS_DISABLED: '别名已禁用',
  ALIAS_NOT_ALLOWED_FOR_ROLE: '该角色不允许使用此别名',
  EFFORT_UNSUPPORTED: '不支持该思考强度（不做降级）',
  MODEL_UNVERIFIED: '模型尚未实测',
};

/** 原文是否带有 agy 的 FAILED_PRECONDITION 特征（错误码未映射时的兜底识别）。 */
export function mentionsFailedPrecondition(error: Pick<AppError, 'message' | 'detail'>): boolean {
  if (/FAILED_PRECONDITION/i.test(error.message)) return true;
  try {
    return /FAILED_PRECONDITION/i.test(JSON.stringify(error.detail ?? null));
  } catch {
    return false;
  }
}

/**
 * 远端任务需要在远端人工批准（CONFIRMATION_REQUIRED + reason = remote_redispatch，且没有本机可签名的摘要）。
 * Kordox 不会代替用户确认，也不提供一键重试（C-14）。
 */
export const EXTERNAL_APPROVAL_COPY: Readonly<ErrorCopy> = Object.freeze({
  title: '远端任务需要人工确认',
  body: '远端返回「需要显式确认」，该操作尚未继续。Kordox 不会代替你确认，也不提供一键重试。',
  hint: '请先在远端核对该任务与操作并明确批准；可用的评审操作需要单独确认，其余操作请在远端处理后再重试。',
  tone: 'warn',
  action: null,
});

/** 取 ErrorCard 文案（纯函数）。 */
export function describeError(error: Pick<AppError, 'code' | 'message' | 'detail'>): ErrorCopy {
  const code = error.code;
  if (isExternalApprovalError(error)) return { ...EXTERNAL_APPROVAL_COPY };
  const entry = COPY[code];
  const base = entry ?? groupCopy(code);
  const copy: ErrorCopy = {
    title: entry ? entry.title : (RESOLVE_TITLES[code] ?? base.title),
    body: base.body,
    hint: base.hint,
    tone: base.tone ?? (isU01ErrorCode(code) ? 'lock' : 'error'),
    action: entry?.action ?? null,
  };
  // agy 的 FAILED_PRECONDITION 若以其他错误码出现（如 PROCESS_EXIT_NONZERO），补上代理指引
  if (code !== 'AGY_PROXY_PRECONDITION' && mentionsFailedPrecondition(error)) {
    copy.hint = PROXY_HINT;
    copy.action = 'openNodes';
    if (copy.tone === 'error') copy.tone = 'warn';
  }
  return copy;
}
