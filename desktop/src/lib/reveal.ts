// A long list is drawn a page at a time: the first cards at once, more as you scroll near the
// end. With a thousand clips, drawing every card up front made My clips slow to open and
// choppy to scroll. Selecting (Ctrl+A, Shift+click) still works on the whole list.

/** Cards drawn at first, and added each time the end comes near. */
export const REVEAL_PAGE = 60;

/** The first `limit` items of `groups`, cutting the group the limit falls in. */
export function takeGroups<G extends { items: unknown[] }>(groups: G[], limit: number): G[] {
  const shown: G[] = [];
  let left = limit;
  for (const group of groups) {
    if (left <= 0) break;
    shown.push(group.items.length <= left ? group : { ...group, items: group.items.slice(0, left) });
    left -= group.items.length;
  }
  return shown;
}

/**
 * Svelte action: `use:nearEnd={{ key, onnear }}` on an element after the list. Calls `onnear`
 * when it comes within a few screens of being scrolled into view. `key` changes when more is
 * drawn: watching starts again then, so a window tall enough to show the new end asks again.
 */
export function nearEnd(node: HTMLElement, params: { key: unknown; onnear: () => void }) {
  let { onnear } = params;
  let key = params.key;
  const observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((e) => e.isIntersecting)) onnear();
    },
    // The screen scrolls, not the window: margins only count against the scroller.
    { root: node.closest(".screen"), rootMargin: "0px 0px 1500px 0px" },
  );
  observer.observe(node);
  return {
    update(next: { key: unknown; onnear: () => void }) {
      onnear = next.onnear;
      if (next.key === key) return;
      key = next.key;
      observer.unobserve(node);
      observer.observe(node);
    },
    destroy() {
      observer.disconnect();
    },
  };
}
