// Your labels ("used", "needs edit"), shared by My clips, the cards, the picker and the editor.
// The core keeps them in library.db and syncs them; this is the UI's copy of the list.

import { api, type Label } from "./api";

export const labels = $state<{ list: Label[] }>({ list: [] });

/** Reads the list again (after the uploads list synced it, or a change made elsewhere). */
export async function loadLabels(): Promise<void> {
  try {
    labels.list = await api.listLabels();
  } catch {
    // Keeps what it had; the Labels row just doesn't change.
  }
}

/** A label's colour, as CSS (the colours are theme variables in app.css). */
export function labelColor(color: string): string {
  return `var(--label-${color})`;
}
