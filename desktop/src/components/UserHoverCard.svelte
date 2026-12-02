<script lang="ts">
  import { formatNumber, t } from "../lib/i18n.svelte";
  import { joinedText } from "../lib/format";
  import { api, errorMessage, type UserProfile } from "../lib/api";
  import { forgetProfiles, hideCard, holdCard, hoverCard, loadProfile, openProfile, releaseCard } from "../lib/profiles.svelte";
  import { toast } from "../lib/toasts.svelte";
  import Avatar from "./Avatar.svelte";

  // The mini profile over a name or picture marked `use:userHover` (lib/profiles.svelte.ts).
  // One for the whole app, in App.svelte.

  const WIDTH = 300;
  const GAP = 8;

  let height = $state(0);
  let busy = $state(false);

  const profile = $derived(hoverCard.profile);

  /** Below what it points at, or above when there's no room below; kept inside the window. */
  const position = $derived.by(() => {
    const a = hoverCard.anchor;
    if (!a) return { left: 0, top: 0 };
    const left = Math.min(Math.max(GAP, a.left), window.innerWidth - WIDTH - GAP);
    const below = a.bottom + GAP;
    const fitsBelow = below + height <= window.innerHeight - GAP;
    const top = fitsBelow || a.top - height - GAP < GAP ? below : a.top - height - GAP;
    return { left, top };
  });

  const compact = (n: number) => formatNumber(n, { notation: "compact", maximumFractionDigits: 1 });

  async function friend(p: UserProfile, add: boolean) {
    busy = true;
    try {
      if (add) await api.addFriend(p.user.username);
      else await api.removeFriend(p.user.username);
      forgetProfiles();
      const fresh = await loadProfile(p.user.username, true);
      if (hoverCard.profile?.user.username === p.user.username) hoverCard.profile = fresh;
      const was = p.friendState;
      toast(
        fresh.friendState === "friends" ? t("friends.nowFriends", { name: p.user.displayName })
        : fresh.friendState === "outgoing" ? t("friends.requestSent")
        : was === "incoming" ? t("friends.requestDeclined")
        : t("friends.requestCancelled"),
        "success",
      );
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      busy = false;
    }
  }

  function onkeydown(e: KeyboardEvent) {
    if (e.key === "Escape" && profile) hideCard();
  }
</script>

<svelte:window {onkeydown} onscroll={hideCard} onblur={hideCard} />
<svelte:document onscrollcapture={hideCard} />

{#if profile}
  <div
    bind:clientHeight={height}
    class="hovercard banner-{profile.banner ?? 'none'}"
    class:has-banner={!!profile.banner}
    style:left="{position.left}px"
    style:top="{position.top}px"
    style:width="{WIDTH}px"
    role="dialog"
    aria-label={profile.user.displayName}
    tabindex="-1"
    onmouseenter={holdCard}
    onmouseleave={releaseCard}
  >
    <div class="banner"></div>
    <button class="head" onclick={() => openProfile(profile.user.username)} title={t("friends.openProfile")}>
      <span class="ring"><Avatar name={profile.user.displayName} url={profile.user.avatarUrl ?? null} frame={profile.user.frame ?? null} size={56} /></span>
      <span class="names">
        <strong>{profile.user.displayName}</strong>
        <span class="handle">@{profile.user.username}</span>
      </span>
    </button>

    {#if profile.joinedAt}
      <p class="joined">{joinedText(profile.joinedAt)}</p>
    {/if}
    {#if profile.stats}
      <p class="line">{compact(profile.stats.clips)} {t("profile.clipsWord", { count: profile.stats.clips })} · {compact(profile.stats.views)} {t("profile.viewsWord", { count: profile.stats.views })}</p>
    {:else if !profile.full}
      <p class="line">{t("hover.onlyFriends", { name: profile.user.displayName })}</p>
    {/if}

    <div class="actions">
      {#if profile.friendState === "none"}
        <button class="btn btn-primary btn-sm" disabled={busy} onclick={() => friend(profile, true)}>{t("friends.add")}</button>
      {:else if profile.friendState === "outgoing"}
        <button class="btn btn-sm" disabled={busy} onclick={() => friend(profile, false)}>{t("friends.requestedCancel")}</button>
      {:else if profile.friendState === "incoming"}
        <button class="btn btn-primary btn-sm" disabled={busy} onclick={() => friend(profile, true)}>{t("friends.accept")}</button>
        <button class="btn btn-sm" disabled={busy} onclick={() => friend(profile, false)}>{t("friends.decline")}</button>
      {:else if profile.friendState === "friends"}
        <span class="friends">{t("friends.pill")}</span>
      {/if}
      <button class="view" onclick={() => openProfile(profile.user.username)}>{t("hover.viewProfile")}</button>
    </div>
  </div>
{/if}

<style>
  .hovercard {
    position: fixed;
    z-index: 200;
    overflow: hidden;
    border-radius: var(--radius);
    background: var(--surface-2);
    box-shadow:
      0 0 0 1px var(--border-strong),
      var(--shadow);
    animation: card-in 0.16s var(--ease-out);
  }
  @keyframes card-in {
    from {
      opacity: 0;
      transform: translateY(4px);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .hovercard {
      animation: none;
    }
  }
  .banner {
    height: 60px;
    background: linear-gradient(120deg, var(--accent-soft), var(--surface-3));
  }
  .has-banner .banner {
    background: var(--banner);
  }
  .head {
    display: flex;
    align-items: flex-end;
    gap: 12px;
    width: calc(100% - 32px);
    margin: -26px 16px 0;
    padding: 0;
    border: 0;
    background: none;
    color: var(--text);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .ring {
    display: grid;
    border-radius: 50%;
    box-shadow: 0 0 0 3px var(--surface-2);
  }
  .names {
    display: flex;
    flex-direction: column;
    min-width: 0;
    padding-bottom: 2px;
  }
  .names strong {
    overflow: hidden;
    font-family: var(--font-display);
    font-size: 1.1rem;
    font-weight: 650;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .head:hover strong {
    text-decoration: underline;
    text-decoration-color: var(--accent);
    text-underline-offset: 3px;
  }
  .handle {
    overflow: hidden;
    color: var(--text-faint);
    font-size: 0.85rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .joined {
    margin: 10px 16px 0;
    color: var(--text-faint);
    font-size: 0.82rem;
  }
  .joined + .line {
    margin-top: 2px;
  }
  .line {
    margin: 12px 16px 0;
    color: var(--text-muted);
    font-size: 0.88rem;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 14px 16px 16px;
  }
  .friends {
    padding: 3px 10px;
    border-radius: 999px;
    background: var(--success-soft);
    color: var(--success);
    font-size: 0.8rem;
    font-weight: 650;
  }
  .view {
    margin-left: auto;
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent-text);
    font: inherit;
    font-size: 0.88rem;
    font-weight: 600;
    cursor: pointer;
  }
  .view:hover {
    text-decoration: underline;
    text-underline-offset: 3px;
  }
</style>
