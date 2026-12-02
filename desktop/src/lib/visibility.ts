import { t } from "./i18n.svelte";
import type { Visibility } from "./api";

/** The three levels, in the order the app offers them. The link works for anyone in all three. */
// Labels are getters, so they're read in the current language wherever they're shown.
export const VISIBILITY: readonly { value: Visibility; label: string; hint: string; icon: "link" | "users" | "globe" }[] = [
  {
    value: "link",
    get label() {
      return t("visibility.link");
    },
    get hint() {
      return t("visibility.linkHint");
    },
    icon: "link",
  },
  {
    value: "friends",
    get label() {
      return t("visibility.friends");
    },
    get hint() {
      return t("visibility.friendsHint");
    },
    icon: "users",
  },
  {
    value: "public",
    get label() {
      return t("visibility.public");
    },
    get hint() {
      return t("visibility.publicHint");
    },
    icon: "globe",
  },
];

/** A stored or sent value as one of the three; older versions and servers said "feed" for Friends. */
export function toVisibility(v: string | null | undefined): Visibility | null {
  if (v === "feed" || v === "friends") return "friends";
  if (v === "public" || v === "link") return v;
  return null;
}

export const visibilityLabel = (v: string | null | undefined): string =>
  VISIBILITY.find((x) => x.value === toVisibility(v))?.label ?? "";

export function nextVisibilityToast(v: Visibility): string {
  return v === "link" ? t("visibility.nowLink") : v === "friends" ? t("visibility.nowFriends") : t("visibility.nowPublic");
}
