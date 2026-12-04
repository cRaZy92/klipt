// Layout and search for the app's own dropdowns (Select, GameInput), which replace the system's
// <select> and <datalist> popups so the lists look like the rest of the app.

/** Space between the field and its list, and between the list and the window's edge. */
const GAP = 4;
const MARGIN = 8;

export type DropdownPlace = {
  left: number;
  /** Set when the list hangs below the field. */
  top: number | null;
  /** Set when the list opens upwards: distance from the window's bottom edge. */
  bottom: number | null;
  minWidth: number;
  maxHeight: number;
  up: boolean;
};

/**
 * Where a fixed-position list goes for a field at `anchor` (its bounding rect): below it, unless
 * the list doesn't fit there and there's more room above. As wide as the field at least, and
 * kept inside the window.
 */
export function placeDropdown(
  anchor: { top: number; bottom: number; left: number; width: number },
  contentHeight: number,
  viewport: { width: number; height: number },
): DropdownPlace {
  const below = viewport.height - anchor.bottom - GAP - MARGIN;
  const above = anchor.top - GAP - MARGIN;
  const up = contentHeight > below && above > below;
  const maxLeft = viewport.width - MARGIN - anchor.width;
  const left = Math.max(MARGIN, Math.min(anchor.left, maxLeft));
  return {
    left,
    top: up ? null : anchor.bottom + GAP,
    bottom: up ? viewport.height - anchor.top + GAP : null,
    minWidth: anchor.width,
    maxHeight: Math.max(0, up ? above : below),
    up,
  };
}

/**
 * The label typing `query` jumps to, searching after `current`. Typing the same single letter
 * again moves on to the next label with that letter, as in a system list.
 */
export function typeahead(labels: string[], query: string, current: number): number | null {
  const q = query.toLowerCase();
  if (!q || labels.length === 0) return null;
  const start = q.length === 1 ? current + 1 : Math.max(current, 0);
  for (let i = 0; i < labels.length; i++) {
    const index = (start + i) % labels.length;
    if (labels[index].toLowerCase().startsWith(q)) return index;
  }
  return null;
}

/** Names worth suggesting for `query`: those starting with it first, then those containing it. */
export function suggest(names: string[], query: string, limit = 50): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return names.slice(0, limit);
  const starts: string[] = [];
  const contains: string[] = [];
  for (const name of names) {
    const lower = name.toLowerCase();
    if (lower === q) continue;
    if (lower.startsWith(q)) starts.push(name);
    else if (lower.includes(q)) contains.push(name);
  }
  return [...starts, ...contains].slice(0, limit);
}

/** One choice in a Select. `count` shows as a small pill after the label (e.g. clips per game). */
export type SelectOption<T> = { value: T; label: string; count?: number | string };

/**
 * `use:portal` moves an element to the end of <body>, so a fixed-position list isn't clipped by a
 * scrolling container or covered by a later stacking context.
 */
export function portal(node: HTMLElement) {
  document.body.appendChild(node);
  return {
    destroy() {
      node.remove();
    },
  };
}
