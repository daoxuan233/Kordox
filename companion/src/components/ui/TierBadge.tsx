// 档位徽标：颜色取 --color-tier-*，并且一律同时配文字（不只靠颜色区分档位）。

import type { TierLevel } from '../../app/view';
import { TIER_LABEL } from './labels';

export function TierBadge({ tier, text }: { readonly tier: TierLevel; readonly text?: string }) {
  return <span class={`tier tier-${tier}`}>{text ?? TIER_LABEL[tier]}</span>;
}
