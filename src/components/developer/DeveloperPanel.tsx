/**
 * 开发者面板（V1.1 M0 · 懒加载独立 chunk，经 developerDrawer.tsx 注册为 `developer` 抽屉面板）。
 *
 * 把原先散落在主界面上的开发态信息统一收纳到这里（缺省隐藏，只有开启「开发者模式」后才能打开）：
 *   1. 运行状态（原 MainStage 的 ShellDiagnostics）：版本 · IPC 版本与模式 · 平台 · 首帧上报 · 字体 · 主题 · mock 舞台；
 *   2. 壳层调试：Toast 示例（含本机 Claude 禁用示例）· 壳层组件样例抽屉；
 *   3. 模型映射底层字段：sourcePath / sourceSha256 / envStrip / limits（含 maxPromptBytes）· 原始快照 JSON；
 *   4. 底层派发指令预览（aliases_preview）；
 *   5. 隔离引用运维（IsoRefsTab · remote_iso_gc / remote_job_discard），按需展开后才加载并盘点。
 *
 * 数据只经 state 层访问后端（G0）；颜色只来自 token（FA-01）；不引用 board / canvas 代码（FA-13）。
 */

import { Suspense, lazy, useEffect, useId, useState, type ReactNode } from 'react';
import { Activity, Bell, Braces, GitBranch, LayoutTemplate, X } from 'lucide-react';
import { Icon } from '../Icon';
import type { AliasSnapshot } from '../../ipc/types';
import { useThemeState } from '../../lib/theme';
import { useAliasesStore } from '../../state/aliases';
import { FIRST_PAINT_FALLBACK_MS, type FontSummary } from '../../state/boot';
import type { DrawerPanelProps } from '../../state/drawerRegistry';
import { useShell } from '../../state/shell';
import { toast } from '../../state/toast';
import { useUiStore } from '../../state/ui';
import { AliasesPreviewSection } from '../nodes/AliasesTab';
import { NameChips } from '../nodes/format';
// M1-F01：nodes.css 已移出入口；本面板复用 .np-section / .np-kv / .np-status 等规则，随本 chunk 一并加载
import '../../styles/nodes.css';

const IsoRefsTab = lazy(() => import('../nodes/IsoRefsTab').then((mod) => ({ default: mod.IsoRefsTab })));

const FONT_LABEL: Readonly<Record<FontSummary, string>> = {
  pending: '探测中…',
  loaded: '已加载',
  missing: '未加载（回落系统字体）',
  timeout: '探测超时',
  unsupported: '环境不支持探测',
};

/** Toast 四种语气示例（含放置规则拒绝示例）。 */
export function demoToasts(): void {
  toast.info('Toast 示例 · 提示', { message: '四种语气：info / success / warn / error，悬停时暂停计时。' });
  toast.success('设置已保存', { message: '主题与侧栏状态已同步到本地镜像与数据库。' });
  toast.warn('agy 前置条件未满足', {
    message: '子进程未拿到 HTTPS_PROXY（示例）。',
    code: 'AGY_PROXY_PRECONDITION',
  });
  toast.error('放置规则拒绝执行', {
    message: '当前安全策略不允许在本机运行该模型（示例）。',
    code: 'PLACEMENT_RULE_DENIED',
  });
}

function Section({ title, icon, children, testId }: { title: string; icon: typeof Activity; children: ReactNode; testId: string }) {
  const titleId = useId();
  return (
    <section className="np-section dev-section" aria-labelledby={titleId} data-dev-section={testId}>
      <div className="np-section-head">
        <h3 id={titleId}>
          <Icon icon={icon} size="xs" />
          {title}
        </h3>
      </div>
      {children}
    </section>
  );
}

/** 运行状态（原 MainStage · ShellDiagnostics）。 */
export function ShellDiagnostics() {
  const { boot, mode, firstPaint, readyError, fonts } = useShell();
  const theme = useThemeState();
  const ready = boot.phase === 'ready';

  const firstPaintText =
    firstPaint !== null
      ? `${firstPaint.ms} ms · ${firstPaint.via === 'raf' ? '下一帧' : `${FIRST_PAINT_FALLBACK_MS} ms 兜底`}上报`
      : readyError
        ? `上报失败 · ${readyError.code}`
        : '上报中…';

  const items: ReadonlyArray<{ label: string; value: ReactNode }> = [
    { label: '版本', value: ready ? boot.info.version : '—' },
    { label: 'IPC', value: ready ? `v${boot.info.ipcVersion} · ${mode}` : mode },
    { label: '平台', value: ready ? boot.info.platform : '—' },
    { label: '首帧', value: firstPaintText },
    { label: '字体', value: `IBM Plex · ${FONT_LABEL[fonts]}` },
    { label: '主题', value: `${theme.preference} → ${theme.resolved}` },
  ];

  return (
    <div className="diag-card" data-testid="developer-diagnostics">
      <div className="diag-head">
        <span className={`pill-badge ${ready ? 'ok' : 'warn'}`}>{ready ? '后端已就绪' : '连接中'}</span>
      </div>
      <dl className="diag-grid">
        {items.map((item) => (
          <div key={item.label} className="diag-item">
            <dt>{item.label}</dt>
            <dd>{item.value}</dd>
          </div>
        ))}
        {ready && boot.hints && (
          <div className="diag-item wide">
            <dt>mock 舞台</dt>
            <dd>
              {boot.hints.stage}
              <span className="diag-note">{boot.hints.summary}</span>
            </dd>
          </div>
        )}
      </dl>
    </div>
  );
}

function AliasesInternals({ snapshot }: { snapshot: AliasSnapshot }) {
  const { policies, limits } = snapshot;
  return (
    <>
      <dl className="np-kv-grid" aria-label="模型映射底层字段">
        <div className="np-kv">
          <dt>schemaVersion</dt>
          <dd className="mono">{snapshot.schemaVersion}</dd>
        </div>
        <div className="np-kv">
          <dt>revision</dt>
          <dd className="mono">{snapshot.revision}</dd>
        </div>
        <div className="np-kv wide">
          <dt>sourcePath</dt>
          <dd className="mono">{snapshot.sourcePath}</dd>
        </div>
        <div className="np-kv wide">
          <dt>sourceSha256</dt>
          <dd className="mono np-hash" data-field="sourceSha256">
            {snapshot.sourceSha256}
          </dd>
        </div>
        <div className="np-kv wide">
          <dt>envStrip</dt>
          <dd>
            <NameChips names={[...policies.envStripPatterns, ...policies.envStripNames]} label="envStrip（开发者面板）" />
          </dd>
        </div>
        <div className="np-kv wide">
          <dt>limits</dt>
          <dd className="mono" data-field="limits">
            maxPromptBytes {limits.maxPromptBytes} · defaultTimeoutSec {limits.defaultTimeoutSec} · historyMaxTurns{' '}
            {limits.historyMaxTurns} · historyMaxBytes {limits.historyMaxBytes}
          </dd>
        </div>
      </dl>
      <details className="dev-json">
        <summary>原始快照 JSON（aliases_snapshot）</summary>
        <pre className="code-box" data-testid="developer-snapshot-json">
          {JSON.stringify(snapshot, null, 2)}
        </pre>
      </details>
    </>
  );
}

function AliasesBlock() {
  const { boot } = useShell();
  const ready = boot.phase === 'ready';
  const status = useAliasesStore((state) => state.status);
  const snapshot = useAliasesStore((state) => state.snapshot);
  const error = useAliasesStore((state) => state.error);

  useEffect(() => {
    if (ready) void useAliasesStore.getState().load();
  }, [ready]);

  if (snapshot === null) {
    return (
      <p className="np-empty">
        {status === 'error' && error ? `别名快照读取失败（${error.code}）：${error.message}` : '正在读取别名快照…'}
      </p>
    );
  }
  return (
    <>
      <AliasesInternals snapshot={snapshot} />
      <AliasesPreviewSection snapshot={snapshot} />
    </>
  );
}

function IsoRefsBlock() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <p className="np-note">
        盘点并清理远端隔离引用（含旧版本遗留命名空间下的历史引用）。展开后会先做一次只读盘点；任何删除都需要逐条核对并二次确认。
      </p>
      <button
        type="button"
        className="btn-subtle btn-sm"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon icon={GitBranch} size="xs" />
        {open ? '收起隔离引用运维' : '展开隔离引用运维'}
      </button>
      {open && (
        <Suspense
          fallback={
            <p className="np-status" role="status" aria-busy="true">
              正在加载隔离引用页…
            </p>
          }
        >
          <IsoRefsTab />
        </Suspense>
      )}
    </>
  );
}

export function DeveloperPanel({ close }: DrawerPanelProps) {
  const openDrawer = useUiStore((state) => state.openDrawer);
  const setDeveloperMode = useUiStore((state) => state.setDeveloperMode);
  return (
    <div className="developer-panel" data-testid="developer-panel">
      <div className="np-section-head dev-head">
        <h2 className="dev-title">开发者面板</h2>
        <button type="button" className="btn-subtle btn-sm" onClick={close}>
          <Icon icon={X} size="xs" />
          关闭面板
        </button>
      </div>
      <p className="np-note">
        这里集中显示运行诊断与底层数据，仅供排查问题使用。关闭「开发者模式」后，这些信息会从主界面全部隐藏。
      </p>

      <Section title="运行状态" icon={Activity} testId="diagnostics">
        <ShellDiagnostics />
      </Section>

      <Section title="壳层调试" icon={LayoutTemplate} testId="shell">
        <div className="diag-actions">
          <button type="button" className="btn-subtle btn-sm" onClick={demoToasts}>
            <Icon icon={Bell} size="xs" />
            Toast 示例
          </button>
          <button type="button" className="btn-subtle btn-sm" onClick={() => openDrawer('showcase')}>
            <Icon icon={LayoutTemplate} size="xs" />
            壳层组件样例
          </button>
        </div>
      </Section>

      <Section title="模型映射底层数据" icon={Braces} testId="aliases">
        <AliasesBlock />
      </Section>

      <Section title="隔离引用运维" icon={GitBranch} testId="iso">
        <IsoRefsBlock />
      </Section>

      <div className="diag-actions">
        <button type="button" className="btn-subtle btn-sm" onClick={() => setDeveloperMode(false)}>
          关闭开发者模式
        </button>
      </div>
    </div>
  );
}
