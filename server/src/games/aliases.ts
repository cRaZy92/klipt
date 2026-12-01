/**
 * Game names on clips that Discord's list lacks, or names too differently (or ambiguously) for
 * byName's rules. Checked before the list.
 * Each points at a Steam app (its icon comes from Steam) or at a name in Discord's list.
 * Many came in through Medal imports, which tagged clips with Medal's own game names.
 */
export type GameAlias = { steam: number } | { name: string };

export const GAME_ALIASES: Record<string, GameAlias> = {
  'Counter-Strike 1.6': { steam: 10 },
  Tannenberg: { steam: 633460 },
  'New World': { name: 'New World: Aeternum' },
  'World War Z': { name: 'World War Z: Aftermath' },
  // The 2022 game, not 2009's "Modern Warfare 2".
  'Modern Warfare II': { steam: 3595230 },
};
