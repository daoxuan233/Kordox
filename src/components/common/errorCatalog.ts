/**
 * ErrorCard 文案目录（FE-02）：把 AppError.code 映射为友好的中文标题 / 正文 / 操作指引与视觉语气。
 *
 * - 37 个后端错误码 + 4 个前端错误码全部有标题；没有专门文案的按分组（解析 / 进程 / 存储 …）给出通用说明。
 * - 重点场景（定稿 §4.4.3 / §9.3）：
 *   · LOCAL_ANTHROPIC_FORBIDDEN / EXECUTABLE_DISABLED：U-01 锁，Claude 只能在远端 Mac 运行；
 *   · BRIDGE_*：各自的处置方式；BRIDGE_RESULT_UNKNOWN 禁止重放、BRIDGE_CONFIRM_REQUIRED 不代替用户补传 --confirm；
 *   · agy 的 FAILED_PRECONDITION（映射为 AGY_PROXY_PRECONDITION，或出现在其他错误的原文中）：代理变量指引。
 * - action 只是「建议的界面操作」标识，由使用方决定是否提供（例如 openNodes → 打开 NodesModal）。
 */

import type { AppError, AppErrorCode } from '../../ipc/errors';
import { BRIDGE_AUTH_RECOVERY, isBridgeErrorCode, isResolveErrorCode, isU01ErrorCode } from '../../ipc/errors';

export type ErrorTone = 'error' | 'warn' | 'lock' | 'info';
export type ErrorActionHint = 'openNodes' | 'linkProject' | 'checkConsole';

export interface ErrorCopy {
  title: string;
  body: string;
  hint: string | null;
  tone: ErrorTone;
  action: ErrorActionHint | null;
}

const PROXY_HINT =
  '在系统环境变量中配置 HTTPS_PROXY / HTTP_PROXY（注意大小写与端口），重启 Arrangement Studio 让子进程继承后，到「算力池」执行一键复检。';

type CopyEntry = Omit<ErrorCopy, 'tone' | 'action'> & Partial<Pick<ErrorCopy, 'tone' | 'action'>>;

const COPY: Partial<Record<AppErrorCode, CopyEntry>> = {
  /* ── U-01 ── */
  LOCAL_ANTHROPIC_FORBIDDEN: {
    title: '本机已禁止运行 Claude',
    body: '按当前策略，Claude 模型仅允许经远端节点运行；应用不会在本机拉起 claude 进程，也不会改走其他代理运行。',
    hint: '改选远端 Claude 节点，或改用本机的其他可用角色。',
    tone: 'lock',
  },
  EXECUTABLE_DISABLED: {
    title: '该 CLI 不允许在本机运行',
    body: '目标 executable 已禁用，或被策略锁定为仅限远端（例如 claude 受 U-01 约束 localEnabled = false）。',
    hint: '在「算力池」查看禁用原因；Claude 请改选远端 Mac 节点。',
    tone: 'lock',
    action: 'openNodes',
  },

  /* ── mac-bridge 远端链路 ── */
  BRIDGE_UNAVAILABLE: {
    title: 'mac-bridge 传输不可用',
    body: '无法启动 node / bridge.mjs，或本机 sync-console 服务没有响应，远端 Claude 通道暂不可用。本机角色不受影响。',
    hint: '确认 node 已安装、scriptPath 指向的 bridge.mjs 存在且 sync-console 正在运行，然后到「算力池」一键复检。',
    tone: 'warn',
    action: 'openNodes',
  },
  BRIDGE_AUTH_FAILED: {
    title: 'mac-bridge 鉴权失败',
    body: 'sync-console 拒绝了鉴权（HTTP 401 / 403，可能是会话或 CSRF 已过期）。',
    hint: BRIDGE_AUTH_RECOVERY,
    action: 'openNodes',
  },
  BRIDGE_PROJECT_UNMAPPED: {
    title: '项目尚未关联 sync-console',
    body: '当前项目没有对应的 sync-console 项目 ID，远端任务无法确定执行位置。',
    hint: '在项目菜单中「关联 sync-console 项目 ID」后重试。',
    tone: 'warn',
    action: 'linkProject',
  },
  BRIDGE_CONFIRM_REQUIRED: {
    title: '远端任务需要人工确认',
    body: 'mac-bridge 返回退出码 3：该操作需要显式确认。Arrangement 不会代替你确认，也不提供一键重试。',
    hint: '请先核对任务状态；可用的评审操作需要单独确认。其余操作请在 sync-console 中核对后处理。',
    tone: 'warn',
  },
  BRIDGE_RESULT_UNKNOWN: {
    title: '远端结果不明',
    body: '提交远端任务时写请求超时或返回 502（退出码 4），无法确定远端是否已创建任务。为避免重复执行，应用禁止自动重放 tasks create。',
    hint: '到 sync-console 核对该项目最近的任务；确认未创建后再手动重新发送。',
    tone: 'warn',
    action: 'checkConsole',
  },
  BRIDGE_TASK_FAILED: {
    title: '远端任务失败',
    body: '远端 Claude 任务以失败或阻塞状态结束，远端报告原文已归档到原始流。',
    hint: '展开原始流查看远端报告；修正后可重新发送（不会自动重试）。',
  },
  REMOTE_NODE_OFFLINE: {
    title: '远端节点离线',
    body: '目标节点当前离线。固定节点不自动改派；自动路由也不会跨厂商回落。',
    hint: '到「算力池」复检 mac-1 / mac-2 并预览路由。',
    tone: 'warn',
    action: 'openNodes',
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
    body: '后端报告的 ipcVersion 与前端期望不符，继续运行可能导致数据错乱。',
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
  MERGE_CONFLICT: {
    title: '合入与目标修改冲突',
    body: '无法按审阅时的基线合入目标文件。',
    hint: '检查目标文件和 Git 暂存区，再重新审阅差异。',
    tone: 'warn',
  },
  INTERRUPT_GUARD_TRIGGERED: {
    title: '高危指令已安全拦截',
    body: '检测到潜在破坏性命令、越界写入或敏感凭据读取，已即时中止活跃子进程，已产出文件完整保留。',
    hint: '在决策卡片选择「Claude 重编」「断点重试」或「中控全停」。',
    tone: 'lock',
  },
  PATH_OUTSIDE_PROJECT: { title: '路径越出项目根', body: '只允许访问项目目录内的文件。', hint: null, tone: 'lock' },
  FILE_TOO_LARGE: { title: '文件过大', body: '文件超过预览上限，仅显示元信息。', hint: null, tone: 'info' },
};

function groupCopy(code: AppErrorCode): Omit<ErrorCopy, 'tone' | 'action'> & { tone?: ErrorTone } {
  if (isResolveErrorCode(code)) {
    return {
      title: '模型别名解析失败',
      body: '目标角色 / 别名 / effort / 节点的组合无法解析（不做静默降级）。',
      hint: '在「模型映射」页查看可用组合与 verified 状态。',
      tone: 'warn',
    };
  }
  if (isBridgeErrorCode(code)) {
    return { title: '远端链路错误', body: 'mac-bridge 远端链路返回错误。', hint: '到「算力池」一键复检。' };
  }
  return { title: '操作失败', body: '请求没有成功完成。', hint: null };
}

/** 文案中的通用标题（未列出的解析类错误码给出具体名称，方便定位）。 */
const RESOLVE_TITLES: Partial<Record<AppErrorCode, string>> = {
  ROLE_UNKNOWN: '未知角色',
  ALIAS_NOT_FOUND: '别名不存在',
  ALIAS_DISABLED: '别名已禁用',
  ALIAS_NOT_ALLOWED_FOR_ROLE: '该角色不允许使用此别名',
  EFFORT_UNSUPPORTED: '不支持该 effort（不做降级）',
  MODEL_UNVERIFIED: '模型尚未实测（pending）',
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

/** 取 ErrorCard 文案（纯函数）。 */
export function describeError(error: Pick<AppError, 'code' | 'message' | 'detail'>): ErrorCopy {
  const code = error.code;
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
