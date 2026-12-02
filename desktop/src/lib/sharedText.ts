// Names from @klipt/shared (achievements, rarity tiers, looks) in the app's language, by id. The
// shared definitions and the server keep English names; an id this version doesn't know shows
// the name it came with.

import type { CosmeticKind } from "@klipt/shared";
import { t, tOr } from "./i18n.svelte";

export function achievementName(a: { id: string; name: string }): string {
  return tOr(`achievement.${a.id}.name`, a.name);
}

export function achievementDescription(a: { id: string; description: string }): string {
  return tOr(`achievement.${a.id}.description`, a.description);
}

export function tierName(tier: { id: string; name: string }): string {
  return tOr(`rarity.${tier.id}`, tier.name);
}

/** "Earned by 12% of players", "Nobody has it yet". */
export function rarityText(share: number): string {
  if (share <= 0) return t("rarity.nobody");
  const pct = share * 100;
  return t("rarity.earnedBy", { pct: pct > 0 && pct < 1 ? "<1" : String(Math.round(pct)) });
}

export function lookName(kind: CosmeticKind, id: string, fallback: string): string {
  return tOr(`look.${kind}.${id}`, fallback);
}
