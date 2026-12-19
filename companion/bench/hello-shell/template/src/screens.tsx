// 3 个占位屏：只渲染静态文案与外壳指纹，体积差异全部来自两档框架与状态库本身。

export const ROUTES = [
  { id: 'today', title: '今天' },
  { id: 'inbox', title: '收件箱' },
  { id: 'settings', title: '设置' },
] as const;

export type RouteId = (typeof ROUTES)[number]['id'];

export const DEFAULT_ROUTE: RouteId = 'today';

export function isRouteId(value: string): value is RouteId {
  return ROUTES.some((route) => route.id === value);
}

interface ScreenProps {
  digest: string;
}

function TodayScreen({ digest }: ScreenProps) {
  return (
    <section className="card">
      <h2>连接状态</h2>
      <p>尚未连接电脑（占位屏）。</p>
      <p className="muted">外壳指纹 {digest}</p>
    </section>
  );
}

function InboxScreen({ digest }: ScreenProps) {
  return (
    <section className="card">
      <h2>收件箱</h2>
      <p>暂无待处理事项（占位屏）。</p>
      <p className="muted">外壳指纹 {digest}</p>
    </section>
  );
}

function SettingsScreen({ digest }: ScreenProps) {
  return (
    <section className="card">
      <h2>构建信息</h2>
      <p>冷启动基准外壳（占位屏）。</p>
      <p className="muted">外壳指纹 {digest}</p>
    </section>
  );
}

export const SCREENS: Record<RouteId, (props: ScreenProps) => unknown> = {
  today: TodayScreen,
  inbox: InboxScreen,
  settings: SettingsScreen,
};
