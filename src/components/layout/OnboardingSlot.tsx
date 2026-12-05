/**
 * 初始化向导状态位（V1.1）：useOnboardingStore.open 为 true 时按需加载并挂载 OnboardingWizard
 * （React.lazy 独立 chunk，不计入入口 JS，FA-13）。打开时机由 AppShell 在 boot 就绪后调用 check() 决定
 * （从未做过授权决定 → 自动打开），「设备与模型 → 设备状态」也提供「重新运行初始化向导」入口。
 */

import { Suspense, lazy } from 'react';
import { useOnboardingStore } from '../../state/onboarding';

const OnboardingWizard = lazy(() =>
  import('../onboarding/OnboardingWizard').then((mod) => ({ default: mod.OnboardingWizard })),
);

export function OnboardingSlot() {
  const open = useOnboardingStore((state) => state.open);
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <OnboardingWizard />
    </Suspense>
  );
}
