// Cards far off screen are swapped for an empty box of the same size, and drawn again as they
// come back near. Scrolled to the end of a thousand clips, My clips kept every card in the page:
// tens of thousands of elements made hovering, selecting and the minute's date refresh slow.

/** How far off screen (px, above and below) cards stay drawn. */
export const KEEP_DRAWN_PX = 2000;

type Watcher = (near: boolean, height: number) => void;

// One observer for each scroller, shared by every card in it.
const observers = new Map<Element | null, { observer: IntersectionObserver; watchers: Map<Element, Watcher> }>();

function observerFor(root: Element | null) {
  let found = observers.get(root);
  if (!found) {
    const watchers = new Map<Element, Watcher>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) watchers.get(e.target)?.(e.isIntersecting, e.boundingClientRect.height);
      },
      { root, rootMargin: `${KEEP_DRAWN_PX}px 0px ${KEEP_DRAWN_PX}px 0px` },
    );
    found = { observer, watchers };
    observers.set(root, found);
  }
  return found;
}

/**
 * Svelte action: `use:nearScreen={(near, height) => …}` tells whether the element is within
 * `KEEP_DRAWN_PX` of the visible part of its `.screen` scroller, and its height then.
 */
export function nearScreen(node: HTMLElement, onchange: Watcher) {
  const root = node.closest(".screen");
  const { observer, watchers } = observerFor(root);
  let callback = onchange;
  watchers.set(node, (near, height) => callback(near, height));
  observer.observe(node);
  return {
    update(next: Watcher) {
      callback = next;
    },
    destroy() {
      observer.unobserve(node);
      watchers.delete(node);
      if (watchers.size === 0) {
        observer.disconnect();
        observers.delete(root);
      }
    },
  };
}
