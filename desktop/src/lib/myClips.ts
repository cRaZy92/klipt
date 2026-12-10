// My clips merges the clips on this PC with your uploads on the server. Pure logic, tested in
// myClips.test.ts; Library.svelte renders it.

import { t } from "./i18n.svelte";
import type { IconName } from "../components/Icon.svelte";
import type { ClipView, GameCount, MyUpload, Sort } from "./api";

/** Where one clip is: only on this PC, on this PC and uploaded, or only uploaded. */
export type Where = "localOnly" | "both" | "online";

/** Each place's icon (on the filter and the card) and name. */
const where = (icon: IconName, key: "localOnly" | "both" | "online") => ({
  icon,
  get label() {
    return t(`where.${key}` as const);
  },
  get title() {
    return t(`where.${key}Title` as const);
  },
});

/** Labels are getters, read in the current language where they're shown. */
export const WHERE: Record<Where, { icon: IconName; label: string; title: string }> = {
  localOnly: where("pc", "localOnly"),
  both: where("cloudCheck", "both"),
  online: where("cloud", "online"),
};

/** Which clips to show: everything, one place, or starred ones. */
export type Place = "all" | Where | "favorites";

export type MyClip =
  | { kind: "local"; key: string; clip: ClipView; at: number; game: string | null; steamAppId: number | null }
  | { kind: "online"; key: string; upload: MyUpload; at: number; game: string | null; steamAppId: number | null };

// The same starred copy of a clip each time the lists are merged, so its card isn't redrawn.
const starredCopies = new WeakMap<ClipView, ClipView>();

function starred(clip: ClipView): ClipView {
  let copy = starredCopies.get(clip);
  if (!copy) starredCopies.set(clip, (copy = { ...clip, favorite: true }));
  return copy;
}

/**
 * One entry per clip. A local clip uploaded as one of `uploads` is that upload, shown as the
 * local clip; an upload whose local file is gone shows as the online clip instead (it can still
 * be played or downloaded); uploads with no local copy are online clips.
 */
export function mergeClips(local: ClipView[], uploads: MyUpload[]): MyClip[] {
  const online = new Map(uploads.map((u) => [u.id, u]));
  const items: MyClip[] = [];
  for (const clip of local) {
    const upload = clip.serverClipId ? online.get(clip.serverClipId) : undefined;
    if (upload && clip.fileMissing) continue; // shown as the online clip below
    if (upload) online.delete(upload.id);
    // Starred here or on the server (e.g. on the website): either counts.
    const shown = upload?.favorite && !clip.favorite ? starred(clip) : clip;
    items.push({ kind: "local", key: `l:${clip.id}`, clip: shown, at: clip.createdAt, game: clip.gameName, steamAppId: clip.steamAppId });
  }
  for (const upload of online.values()) {
    items.push({
      kind: "online",
      key: `s:${upload.id}`,
      upload,
      // Recorded, like the local clips beside it (upload when unknown).
      at: Date.parse(upload.recordedAt ?? upload.createdAt) || 0,
      game: upload.gameName,
      steamAppId: upload.steamAppId,
    });
  }
  return items;
}

export function isUploaded(item: MyClip): boolean {
  return item.kind === "online" || !!item.clip.shareUrl;
}

export function whereOf(item: MyClip): Where {
  if (item.kind === "online") return "online";
  return item.clip.shareUrl ? "both" : "localOnly";
}

/** Videos, screenshots or both. */
export type MediaKind = "all" | "clip" | "screenshot";

/** Whether an entry is a video clip or a screenshot (older servers know only clips). */
export function mediaKindOf(item: MyClip): "clip" | "screenshot" {
  return (item.kind === "local" ? item.clip.kind : item.upload.kind) ?? "clip";
}

export function matchesPlace(item: MyClip, place: Place): boolean {
  if (place === "favorites") return item.kind === "local" ? item.clip.favorite : !!item.upload.favorite;
  if (place === "all") return true;
  return whereOf(item) === place;
}

/** Lower case without accents, so "utek" finds "Útek". */
function fold(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** The words of a search, folded; none for a blank one. */
function searchWords(search: string): string[] {
  return fold(search).split(/\s+/).filter(Boolean);
}

function matchesWords(haystack: string[], words: string[]): boolean {
  return words.every((w) => haystack.some((f) => f.includes(w)));
}

/** Every word of `search` appears in one of `fields` (case and accents ignored); blank matches all. */
export function matchesSearch(fields: (string | null | undefined)[], search: string): boolean {
  const words = searchWords(search);
  if (words.length === 0) return true;
  return matchesWords(
    fields.filter(Boolean).map((f) => fold(f!)),
    words,
  );
}

// A clip's title and game, folded, by the clip or upload they're from: typing a search reads
// them for every clip on each key, and folding a thousand titles each time made typing lag.
const foldedFields = new WeakMap<object, { title: string; game: string | null | undefined; folded: string[] }>();

function itemMatchesWords(item: MyClip, words: string[]): boolean {
  if (words.length === 0) return true;
  const source = item.kind === "local" ? item.clip : item.upload;
  const title = titleOf(item);
  let cached = foldedFields.get(source);
  if (!cached || cached.title !== title || cached.game !== item.game) {
    cached = { title, game: item.game, folded: [title, item.game].filter(Boolean).map((f) => fold(f!)) };
    foldedFields.set(source, cached);
  }
  return matchesWords(cached.folded, words);
}

function titleOf(item: MyClip): string {
  return item.kind === "local" ? item.clip.title : item.upload.title;
}

/** Your label ids on a clip: a local clip's own (the core keeps them in step with its upload), else the server's. */
export function labelsOf(item: MyClip): string[] {
  return item.kind === "local" ? (item.clip.labels ?? []) : (item.upload.labels ?? []);
}

/**
 * The Labels row: `only` = clips with every one of these, `hide` = none of these, `none` = only
 * clips without a label.
 */
export interface LabelFilter {
  only: string[];
  hide: string[];
  none: boolean;
}

export const NO_LABELS: LabelFilter = { only: [], hide: [], none: false };

/** Whether `item` passes the label filter; ids not in `known` (deleted labels) don't count. */
export function matchesLabels(item: MyClip, filter: LabelFilter, known?: string[]): boolean {
  const has = labelsOf(item).filter((id) => !known || known.includes(id));
  if (filter.none && has.length > 0) return false;
  if (filter.hide.some((id) => has.includes(id))) return false;
  return filter.only.every((id) => has.includes(id));
}

/** Clips per label (ids in `known`) and clips with none of them: the counts on the Labels row. */
export function labelCounts(items: MyClip[], known: string[]): { perLabel: Map<string, number>; none: number } {
  const perLabel = new Map(known.map((id) => [id, 0]));
  let none = 0;
  for (const item of items) {
    const has = labelsOf(item).filter((id) => perLabel.has(id));
    if (has.length === 0) none += 1;
    for (const id of has) perLabel.set(id, perLabel.get(id)! + 1);
  }
  return { perLabel, none };
}

/** Whether all, some or none of `items` carry label `id` (the bulk picker's check marks). */
export function bulkLabelState(items: MyClip[], id: string): "all" | "some" | "none" {
  const n = items.filter((i) => labelsOf(i).includes(id)).length;
  return n === 0 ? "none" : n === items.length ? "all" : "some";
}

function sortClips(items: MyClip[], sort: Sort): MyClip[] {
  const dir = sort === "newestFirst" ? -1 : 1;
  return items.sort((a, b) => dir * (a.at - b.at) || a.key.localeCompare(b.key));
}

/** The clips to show: in `place`, of `game` (null: any), matching `search` and `labels`, in `sort` order. */
export function visibleClips(
  items: MyClip[],
  place: Place,
  game: string | null,
  sort: Sort,
  search = "",
  media: MediaKind = "all",
  labels: LabelFilter = NO_LABELS,
  knownLabels?: string[],
): MyClip[] {
  const words = searchWords(search);
  return sortClips(
    items.filter(
      (i) =>
        matchesPlace(i, place) &&
        (game === null || i.game === game) &&
        (media === "all" || mediaKindOf(i) === media) &&
        matchesLabels(i, labels, knownLabels) &&
        itemMatchesWords(i, words),
    ),
    sort,
  );
}

/** Everything My clips shows for its filters, worked out in one go (see `libraryView`). */
export interface LibraryView {
  /** The cards, in order. */
  visible: MyClip[];
  /** The game chips (`gameChips`). */
  games: GameCount[];
  /** The "All games" chip's count: what would show with no game picked. */
  allGamesCount: number;
  /** The Labels row's counts: every filter but the labels one. */
  labelTally: { perLabel: Map<string, number>; none: number };
}

/**
 * The same as `visibleClips`, `gameChips` and `labelCounts` for one set of filters, but filtering
 * the list once instead of once for each: with a thousand clips every filter change, key typed in
 * the search or clip starred ran all of them again.
 */
export function libraryView(
  items: MyClip[],
  place: Place,
  game: string | null,
  sort: Sort,
  search: string,
  media: MediaKind,
  labels: LabelFilter,
  knownLabels: string[],
): LibraryView {
  const words = searchWords(search);
  const base = items.filter(
    (i) => matchesPlace(i, place) && (media === "all" || mediaKindOf(i) === media) && itemMatchesWords(i, words),
  );
  const labelled = base.filter((i) => matchesLabels(i, labels, knownLabels));
  const ofGame = (i: MyClip) => game === null || i.game === game;
  const games = gameCounts(labelled);
  if (game !== null && !games.some((c) => c.name === game)) {
    games.push({ name: game, steamAppId: items.find((i) => i.game === game)?.steamAppId ?? null, count: 0 });
  }
  return {
    visible: sortClips(labelled.filter(ofGame), sort),
    games,
    allGamesCount: labelled.length,
    labelTally: labelCounts(base.filter(ofGame), knownLabels),
  };
}

/** Clips per game among `items`, most first (the game chips). Unknown games aren't a chip. */
export function gameCounts(items: MyClip[]): GameCount[] {
  const counts = new Map<string, GameCount>();
  for (const item of items) {
    if (!item.game) continue;
    const found = counts.get(item.game);
    if (found) found.count += 1;
    else counts.set(item.game, { name: item.game, steamAppId: item.steamAppId, count: 1 });
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * The game chips: clips per game among what the other filters (place, media, search, labels) let
 * through, so a chip never promises clips it then doesn't show. The picked game keeps its chip
 * (at 0) so it can still be seen and unpicked while a search hides all of it.
 */
export function gameChips(
  items: MyClip[],
  place: Place,
  game: string | null,
  search = "",
  media: MediaKind = "all",
  labels: LabelFilter = NO_LABELS,
  knownLabels?: string[],
): GameCount[] {
  const chips = gameCounts(visibleClips(items, place, null, "newestFirst", search, media, labels, knownLabels));
  if (game !== null && !chips.some((c) => c.name === game)) {
    const steamAppId = items.find((i) => i.game === game)?.steamAppId ?? null;
    chips.push({ name: game, steamAppId, count: 0 });
  }
  return chips;
}
