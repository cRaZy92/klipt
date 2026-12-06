import type { UserNotice } from "@klipt/shared";
import { t } from "./i18n.svelte";

/** One line saying what an admin did and why, as the website's Account page says it. */
export function noticeText(n: Pick<UserNotice, "kind" | "clipTitle" | "reason">): string {
  const why = t(`notices.reason.${n.reason ?? "terms"}`);
  const title = n.clipTitle ?? t("notices.aClip");
  if (n.kind === "clip_hidden") return t("notices.clipHidden", { title, why });
  if (n.kind === "clip_deleted") return t("notices.clipDeleted", { title, why });
  return t("notices.accountDisabled", { why });
}
