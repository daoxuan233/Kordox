// 灰态卡：无后端支撑的能力只占位说明「后续版本启用」，卡内不出现任何数字（F-10 由单测断言）。

import { FEATURE_LATER } from './labels';

export function GreyCard({ title, note }: { readonly title: string; readonly note?: string }) {
  return (
    <section class="card grey-card" data-grey="true" aria-disabled="true">
      <h3 class="card-title">{title}</h3>
      <p class="muted">{FEATURE_LATER}</p>
      {note && <p class="muted">{note}</p>}
    </section>
  );
}
