import type { DropLink } from "@klipt/shared";
import { t } from "./i18n.svelte";

/** "1 clip · open", "2 of 5 clips · used up". */
export function dropLinkLabel(link: Pick<DropLink, "kind" | "maxClips" | "clipsReceived" | "state">): string {
  const count =
    link.kind === "single" ? t("drops.count.single") : t("drops.count.multi", { received: link.clipsReceived, max: link.maxClips });
  return `${count} · ${t(`drops.state.${link.state}`)}`;
}
