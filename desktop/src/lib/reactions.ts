import type { ClipReactions, ReactionEmoji } from "@klipt/shared";

/** The reactions after you click `emoji`: picks it, moves your pick to it, or takes it back. */
export function pick(current: ClipReactions, emoji: ReactionEmoji): ClipReactions {
  const counts = { ...current.counts };
  const change = (e: ReactionEmoji, by: number) => {
    const n = (counts[e] ?? 0) + by;
    if (n > 0) counts[e] = n;
    else delete counts[e];
  };
  if (current.mine) change(current.mine, -1);
  if (current.mine === emoji) return { counts, mine: null };
  change(emoji, 1);
  return { counts, mine: emoji };
}
