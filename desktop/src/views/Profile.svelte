<script lang="ts">
  import Select from "../components/Select.svelte";
  import { achievementName } from "../lib/sharedText";
  import { t } from "../lib/i18n.svelte";
  import { untrack } from "svelte";
  import { achievementById, PROFILE_BADGES, rarityTier } from "@klipt/shared";
  import { api, errorCode, errorMessage, type FeedClip, type GameCount, type UserProfile } from "../lib/api";
  import { neighbors } from "../lib/clipNav";
  import { formatCount, groupByDay, joinedText, viewsLabel } from "../lib/format";
  import { forgetProfiles, loadProfile } from "../lib/profiles.svelte";
  import { toast } from "../lib/toasts.svelte";
  import Avatar from "../components/Avatar.svelte";
  import ClipPlayer from "../components/ClipPlayer.svelte";
  import FeedCard from "../components/FeedCard.svelte";
  import Modal from "../components/Modal.svelte";
  import ReportDialog from "../components/ReportDialog.svelte";
  import AchievementCard from "../components/AchievementCard.svelte";
  import { AchievementTips } from "../lib/achievementTip.svelte";
  import Icon from "../components/Icon.svelte";
  import LazySlot from "../components/LazySlot.svelte";
  import SearchInput from "../components/SearchInput.svelte";

  // Someone's profile: their banner, picture, badges and totals, and their clips as far as you
  // may see them (all for a friend or yourself, only public ones otherwise). Built per person.
  let {
    username,
    active = true,
    onback,
    onunauthorized,
  }: {
    username: string;
    active?: boolean;
    /** Back to the screen the profile was opened from. */
    onback: () => void;
    onunauthorized: () => void;
  } = $props();

  let profile = $state<UserProfile | null>(null);
  let profileError = $state<string | null>(null);
  let clips = $state.raw<FeedClip[]>([]);
  let games = $state<GameCount[]>([]);
  let game = $state<string | null>(null);
  let search = $state("");
  /** Newest first (null), oldest first or most viewed first. */
  let sort = $state<"old" | "views" | null>(null);
  let allBadges = $state(false);
  const tips = new AchievementTips();
  const badges = $derived.by(() => {
    const list = (profile?.badges ?? []).flatMap((b) => {
      const achievement = achievementById(b.id);
      return achievement ? [{ ...b, achievement, tier: b.rarity === undefined ? null : rarityTier(b.rarity) }] : [];
    });
    return { shown: allBadges ? list : list.slice(0, PROFILE_BADGES), more: Math.max(list.length - PROFILE_BADGES, 0) };
  });
  const gameTotal = $derived(games.reduce((n, g) => n + g.count, 0));
  let cursor = $state<string | null>(null);
  let loading = $state(false);
  let loaded = $state(false);
  let loadError = $state<string | null>(null);
  let playing = $state<FeedClip | null>(null);
  /** The most watched clip is being looked up (it's often older than the clips loaded). */
  let findingTop = $state(false);

  /** Plays their most watched clip: from the loaded clips, else from the first "most viewed" page. */
  async function playTop(id: string) {
    const loadedClip = clips.find((c) => c.id === id);
    if (loadedClip) {
      playing = loadedClip;
      return;
    }
    findingTop = true;
    try {
      const page = await api.feedClips(null, null, null, false, null, false, username, "views");
      const found = page.items.find((c) => c.id === id);
      if (found) playing = found;
      else toast(t("profile.topMissing"), "error");
    } catch (e) {
      if (errorCode(e) === "unauthorized") onunauthorized();
      else toast(errorMessage(e), "error");
    } finally {
      findingTop = false;
    }
  }
  let busy = $state(false);
  let now = $state(Date.now());
  /** Their clips, or their built-in Favorites album (the clips they starred that you may see). */
  let tab = $state<"clips" | "favorites">("clips");
  let favClips = $state.raw<FeedClip[] | null>(null);
  let favError = $state<string | null>(null);

  // Day headings only make sense newest first.
  const groups = $derived(
    sort === null ? groupByDay(clips, (c) => new Date(c.createdAt), now) : [{ key: "all", label: sort === "old" ? t("library.oldestFirst") : t("profile.mostViewed"), items: clips }],
  );
  /** What the player steps through: the tab that's open. */
  const shown = $derived(tab === "favorites" ? (favClips ?? []) : clips);
  const around = $derived(playing ? neighbors(shown, playing.id) : { prev: null, next: null });
  const playingNow = $derived(playing ? (shown.find((c) => c.id === playing!.id) ?? playing) : null);
  const hasFavorites = $derived(!!profile?.favorites && (profile.favorites.count > 0 || profile.friendState === "self"));

  async function loadFavorites() {
    favError = null;
    try {
      favClips = (await api.userFavorites(username)).clips;
      now = Date.now();
    } catch (e) {
      favError = failed(e);
    }
  }

  function showTab(next: "clips" | "favorites") {
    tab = next;
    playing = null;
    if (next === "favorites" && favClips === null) void loadFavorites();
  }
  const name = $derived(profile?.user.displayName ?? username);

  function failed(e: unknown): string {
    if (errorCode(e) === "unauthorized") onunauthorized();
    return errorMessage(e);
  }

  async function loadHead(fresh = false) {
    profileError = null;
    try {
      profile = await loadProfile(username, fresh);
    } catch (e) {
      profileError = failed(e);
    }
  }

  let request = 0;
  async function load(more = false) {
    const id = ++request;
    loading = true;
    if (!more) loadError = null;
    try {
      const page = await api.feedClips(game, more ? cursor : null, search.trim() || null, false, null, false, username, sort);
      if (id !== request) return;
      clips = more ? [...clips, ...page.items] : page.items;
      cursor = page.nextCursor;
      now = Date.now();
      loaded = true;
    } catch (e) {
      if (id !== request) return;
      const message = failed(e);
      if (more) toast(message, "error");
      else loadError = message;
    } finally {
      if (id === request) loading = false;
    }
  }

  async function loadGames() {
    try {
      games = (await api.feedGames(username)).map((g) => ({ name: g.gameName, steamAppId: g.steamAppId, count: g.count }));
    } catch (e) {
      failed(e);
    }
  }

  $effect(() => {
    void username;
    untrack(() => {
      void loadHead();
      void loadGames();
      void load();
    });
  });

  // Playing the last loaded clip fetches older ones, like the Feed.
  let autoLoaded: string | null = null;
  $effect(() => {
    if (!playing || around.next || !cursor || loading || cursor === autoLoaded) return;
    autoLoaded = cursor;
    untrack(() => void load(true));
  });

  let nearEnd = $state(false);
  $effect(() => {
    if (!active || !nearEnd || !cursor || loading || playing) return;
    untrack(() => void load(true));
  });
  function watchEnd(node: HTMLElement) {
    const observer = new IntersectionObserver(([entry]) => (nearEnd = entry.isIntersecting), {
      root: node.closest(".screen"),
      rootMargin: "0px 0px 150% 0px",
    });
    observer.observe(node);
    return {
      destroy() {
        observer.disconnect();
        nearEnd = false;
      },
    };
  }

  $effect(() => {
    if (!active) {
      playing = null;
      tips.hide();
    }
  });

  async function friend(add: boolean) {
    if (!profile) return;
    busy = true;
    try {
      const before = profile.friendState;
      if (add) await api.addFriend(username);
      else await api.removeFriend(username);
      forgetProfiles();
      await loadHead(true);
      const after = profile?.friendState;
      toast(
        after === "friends" ? t("friends.nowFriends", { name })
        : after === "outgoing" ? t("friends.requestSent")
        : before === "friends" ? t("friends.noLongerFriend", { name })
        : before === "incoming" ? t("friends.requestDeclined")
        : t("friends.requestCancelled"),
        "success",
      );
      // Becoming (or no longer being) friends changes which clips you may see.
      void loadGames();
      void load();
    } catch (e) {
      toast(failed(e), "error");
    } finally {
      busy = false;
    }
  }

  async function toggleFavorite(clip: FeedClip) {
    const favorite = !clip.favorite;
    const set = (on: boolean) => {
      clips = clips.map((c) => (c.id === clip.id ? { ...c, favorite: on } : c));
      if (favClips) favClips = favClips.map((c) => (c.id === clip.id ? { ...c, favorite: on } : c));
    };
    set(favorite);
    if (playing?.id === clip.id) playing = { ...playing, favorite };
    try {
      await api.setServerFavorite(clip.id, favorite);
    } catch (e) {
      set(!favorite);
      if (playing?.id === clip.id) playing = { ...playing, favorite: !favorite };
      toast(failed(e), "error");
    }
  }

  let menuOpen = $state(false);
  let menuWrap = $state<HTMLDivElement>();
  let reporting = $state(false);
  let confirmBlock = $state(false);

  async function setBlocked(block: boolean) {
    confirmBlock = false;
    busy = true;
    try {
      await api.setBlocked(username, block);
      forgetProfiles();
      await loadHead(true);
      toast(block ? t("profile.blocked", { name }) : t("settings.unblocked", { name }), "success");
      // Blocking hides each other's clips; unblocking shows them again.
      favClips = null;
      if (tab === "favorites") void loadFavorites();
      void loadGames();
      void load();
    } catch (e) {
      toast(failed(e), "error");
    } finally {
      busy = false;
    }
  }

  function openWebsite() {
    if (profile) api.openWebsite(profile.profileUrl).catch((e) => toast(errorMessage(e), "error"));
  }

  function onkeydown(e: KeyboardEvent) {
    if (!active || playing || reporting || confirmBlock || e.key !== "Escape") return;
    if (menuOpen) {
      menuOpen = false;
      return;
    }
    if ((e.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable]")) return;
    onback();
  }
</script>

<svelte:window {onkeydown} onclick={(e) => menuOpen && !menuWrap?.contains(e.target as Node) && (menuOpen = false)} />

<section class="page">
  <div class="top">
    <button class="btn btn-ghost btn-sm" onclick={onback}><Icon name="back" size={16} /> {t("common.back")}</button>
    {#if profile}
      <button class="btn btn-ghost btn-sm" onclick={openWebsite}><Icon name="external" size={16} /> {t("profile.openOnWebsite")}</button>
    {/if}
  </div>

  {#if profileError}
    <div class="empty">
      <div class="empty-icon error"><Icon name="alert" size={28} /></div>
      <p>{profileError}</p>
      <button class="btn" onclick={() => loadHead(true)}><Icon name="retry" size={16} /> {t("common.tryAgain")}</button>
    </div>
  {:else}
    <header class="hero banner-{profile?.banner ?? 'none'}" class:has-banner={!!profile?.banner}>
      {#if profile && profile.friendState !== "self"}
        <div class="actions">
          {#if profile.blockedByMe}
            <span class="friends-pill blocked">{t("profile.blockedPill")}</span>
            <button class="btn btn-sm" disabled={busy} onclick={() => setBlocked(false)}>{t("settings.blocked.unblock")}</button>
          {:else if profile.friendState === "none"}
            <button class="btn btn-primary" disabled={busy} onclick={() => friend(true)}>{t("friends.add")}</button>
          {:else if profile.friendState === "outgoing"}
            <button class="btn" disabled={busy} onclick={() => friend(false)}>{t("friends.requestedCancel")}</button>
          {:else if profile.friendState === "incoming"}
            <button class="btn btn-primary" disabled={busy} onclick={() => friend(true)}>{t("friends.accept")}</button>
            <button class="btn" disabled={busy} onclick={() => friend(false)}>{t("friends.decline")}</button>
          {:else if profile.friendState === "friends"}
            <span class="friends-pill">{t("friends.pill")}</span>
            <button class="btn btn-sm btn-ghost" disabled={busy} onclick={() => friend(false)}>{t("friends.unfriend")}</button>
          {/if}
          <div class="menu-wrap" bind:this={menuWrap}>
            <button class="btn btn-sm btn-ghost btn-icon" aria-label={t("common.more")} aria-haspopup="menu" aria-expanded={menuOpen} onclick={() => (menuOpen = !menuOpen)}>
              <Icon name="more" size={16} />
            </button>
            {#if menuOpen}
              <div class="menu" role="menu">
                <button role="menuitem" onclick={() => ((menuOpen = false), (reporting = true))}><Icon name="alert" size={15} /> {t("profile.report")}</button>
                {#if !profile.blockedByMe}
                  <button role="menuitem" class="danger" onclick={() => ((menuOpen = false), (confirmBlock = true))}><Icon name="close" size={15} /> {t("profile.block")}</button>
                {/if}
              </div>
            {/if}
          </div>
        </div>
      {/if}
      <div class="hero-main">
        <Avatar name={name} url={profile?.user.avatarUrl ?? null} frame={profile?.user.frame ?? null} size={88} />
        <div class="names">
          <h1>{name}</h1>
          <p class="handle">
            @{profile?.user.username ?? username}{#if profile?.joinedAt}<span class="joined">{" · "}{joinedText(profile.joinedAt)}</span>{/if}
          </p>
          {#if badges.shown.length > 0}
            <ul class="medals" class:all={allBadges} aria-label={allBadges ? t("profile.badgesAll") : t("profile.badgesRarest")}>
              {#each badges.shown as b (b.id)}
                <!-- svelte-ignore a11y_no_noninteractive_tabindex (focusable so the card shows from the keyboard too) -->
                <li
                  class="medal rarity-{b.tier?.id ?? 'none'}"
                  tabindex="0"
                  use:tips.trigger={{ achievement: b.achievement, earnedAt: b.earnedAt ?? null, rarity: b.rarity ?? null }}
                >
                  <span class="medal-icon" aria-hidden="true">{b.icon}</span>{#if !allBadges}{achievementName(b)}{/if}
                </li>
              {/each}
              {#if badges.more > 0}
                <li>
                  <button class="medal more" aria-expanded={allBadges} onclick={() => (allBadges = !allBadges)}>
                    {allBadges ? t("profile.fewer") : `+${badges.more}`}
                  </button>
                </li>
              {/if}
            </ul>
          {/if}
        </div>
        {#if (profile?.stats && profile.stats.clips > 0) || hasFavorites}
          <div class="hero-stats">
            <div class="numbers">
              {#if profile?.stats && profile.stats.clips > 0}
                <div class="num"><b>{formatCount(profile.stats.clips)}</b><span>{t("profile.clipsWord", { count: profile.stats.clips })}</span></div>
                <div class="num"><b>{formatCount(profile.stats.views)}</b><span>{t("profile.viewsWord", { count: profile.stats.views })}</span></div>
              {/if}
              {#if hasFavorites}
                <button class="num fav" class:on={tab === "favorites"} onclick={() => showTab(tab === "favorites" ? "clips" : "favorites")}>
                  <b>{profile?.favorites?.count ?? 0}</b><span><Icon name="starFilled" size={11} /> {t("profile.favoritesWord")}</span>
                </button>
              {/if}
            </div>
            {#if profile?.stats?.top}
              {@const top = profile.stats.top}
              <p class="top-clip">
                <span class="faint">{t("profile.mostWatched")}</span>
                <button class="link" onclick={() => playTop(top.id)} disabled={findingTop} title={t("common.playTitle", { title: top.title })}>{top.title}</button>
                <span>{viewsLabel(top.views)}</span>
              </p>
            {/if}
          </div>
        {/if}
      </div>
    </header>

    {#if profile?.blockedByMe}
      <p class="muted private">{t("profile.youBlocked", { name })}</p>
    {:else if profile && !profile.full}
      <p class="muted private">{t("profile.onlyFriends", { name })}</p>
    {/if}

    {#if hasFavorites}
      <div class="tabs" role="tablist" aria-label={t("profile.whatToShow")}>
        <button role="tab" class:on={tab === "clips"} aria-selected={tab === "clips"} onclick={() => showTab("clips")}>{t("nav.clips")}</button>
        <button role="tab" class:on={tab === "favorites"} aria-selected={tab === "favorites"} onclick={() => showTab("favorites")}>
          <Icon name="starFilled" size={14} /> {t("library.place.favorites")} <span class="tab-count">{profile?.favorites?.count ?? 0}</span>
        </button>
      </div>
    {/if}

    {#if tab === "favorites"}
      {#if favError}
        <div class="empty">
          <div class="empty-icon error"><Icon name="alert" size={28} /></div>
          <p>{favError}</p>
          <button class="btn" onclick={loadFavorites}><Icon name="retry" size={16} /> {t("common.tryAgain")}</button>
        </div>
      {:else if favClips === null}
        <div class="clip-grid" aria-busy="true" aria-label={t("profile.loadingFavorites")}>
          {#each { length: 4 }, i (i)}
            <FeedCard clip={null} />
          {/each}
        </div>
      {:else if favClips.length === 0}
        <div class="empty">
          <div class="empty-icon"><Icon name="star" size={28} /></div>
          <p>{profile?.friendState === "self" ? t("profile.favEmptySelf") : t("profile.favEmptyOther", { name })}</p>
        </div>
      {:else}
        <p class="muted fav-note">{profile?.friendState === "self" ? t("profile.favNoteSelf") : t("profile.favNoteOther", { name })}</p>
        <div class="clip-grid">
          {#each favClips as clip, i (clip.id)}
            <LazySlot>
              <FeedCard {clip} {now} index={i} onplay={() => (playing = clip)} onfavorite={() => toggleFavorite(clip)} />
            </LazySlot>
          {/each}
        </div>
      {/if}
    {:else}
    <div class="filters">
      <div class="search"><SearchInput bind:value={search} placeholder={t("profile.searchPlaceholder", { name })} label={t("profile.searchLabel")} delay={300} onsearch={() => void load()} /></div>
      {#if games.length > 0}
        <Select
          bind:value={game}
          label={t("common.game")}
          maxWidth="16rem"
          options={[
            { value: null, label: t("common.allGames"), count: gameTotal },
            ...games.map((g) => ({ value: g.name, label: g.name, count: g.count })),
          ]}
          onchange={() => void load()}
        />
      {/if}
      <Select
        bind:value={sort}
        label={t("profile.sortBy")}
        options={[
          { value: null, label: t("profile.newest") },
          { value: "old", label: t("profile.oldest") },
          { value: "views", label: t("profile.mostViewed") },
        ]}
        onchange={() => void load()}
      />
    </div>

    {#if loadError}
      <div class="empty">
        <div class="empty-icon error"><Icon name="alert" size={28} /></div>
        <p>{loadError}</p>
        <button class="btn" onclick={() => load()}><Icon name="retry" size={16} /> {t("common.tryAgain")}</button>
      </div>
    {:else if !loaded}
      <div class="clip-grid" aria-busy="true" aria-label={t("common.loadingClips")}>
        {#each { length: 4 }, i (i)}
          <FeedCard clip={null} />
        {/each}
      </div>
    {:else if clips.length === 0}
      <div class="empty">
        <div class="empty-icon"><Icon name="users" size={28} /></div>
        {#if search.trim()}
          <p>{t("library.empty.search", { search: search.trim() })}</p>
        {:else if game}
          <p>{t("library.empty.game")}</p>
        {:else}
          <p>{t("profile.noClips")}</p>
        {/if}
      </div>
    {:else}
      <div class="clip-groups">
        {#each groups as group (group.key)}
          <section aria-label={group.label}>
            <h2 class="group-label">{group.label}</h2>
            <div class="clip-grid">
              {#each group.items as clip, i (clip.id)}
                <LazySlot>
                  <FeedCard {clip} {now} index={i} ownerLink={false} onplay={() => (playing = clip)} onfavorite={() => toggleFavorite(clip)} />
                </LazySlot>
              {/each}
            </div>
          </section>
        {/each}
      </div>
      {#if cursor}
        <div class="more" use:watchEnd>
          <span class="spinner" role="status" aria-label={t("common.loadingOlder")}></span>
        </div>
      {/if}
    {/if}
    {/if}
  {/if}
</section>

{#if reporting}
  <ReportDialog target={{ username }} onclose={() => (reporting = false)} />
{/if}

{#if confirmBlock}
  <Modal title={t("profile.blockTitle", { name })} onclose={() => (confirmBlock = false)}>
    <p>{t("profile.blockBody")}</p>
    {#snippet footer()}
      <button class="btn" onclick={() => (confirmBlock = false)}>{t("common.cancel")}</button>
      <button class="btn btn-danger" onclick={() => setBlocked(true)}>{t("profile.blockButton")}</button>
    {/snippet}
  </Modal>
{/if}

<AchievementCard tip={tips.current} name={name} avatarUrl={profile?.user.avatarUrl ?? null} onclose={tips.hide} />

{#if playing}
  <ClipPlayer
    clip={playing}
    {now}
    prev={around.prev}
    next={around.next}
    onnavigate={(c) => (playing = c)}
    onclose={() => (playing = null)}
    favorite={!!playingNow?.favorite}
    onfavorite={playingNow && playingNow.favorite !== undefined ? () => toggleFavorite(playingNow) : undefined}
  />
{/if}

<style>
  .menu-wrap {
    position: relative;
  }

  .menu {
    position: absolute;
    top: calc(100% + 0.4rem);
    right: 0;
    z-index: 20;
    display: flex;
    flex-direction: column;
    min-width: 11rem;
    padding: 0.35rem;
    border: 1px solid var(--border-strong);
    border-radius: 12px;
    background: var(--surface-2);
    box-shadow: var(--shadow);
  }

  .menu button {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.5rem 0.6rem;
    border: none;
    border-radius: 8px;
    background: none;
    color: var(--text-muted);
    font: inherit;
    font-size: 0.9rem;
    text-align: left;
    cursor: pointer;
  }

  .menu button:hover {
    background: var(--surface-3);
    color: var(--text);
  }

  .menu button.danger {
    color: var(--danger);
  }

  .friends-pill.blocked {
    color: var(--danger);
  }

  .tabs {
    display: inline-flex;
    align-self: flex-start;
    justify-self: start;
    gap: 0.25rem;
    padding: 0.25rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface);
  }

  .tabs button {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.4rem 0.9rem;
    border: 0;
    border-radius: 999px;
    background: none;
    color: var(--text-muted);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }

  .tabs button:hover {
    color: var(--text);
  }

  .tabs button.on {
    background: var(--surface-3);
    color: var(--text);
  }

  .tab-count {
    color: var(--text-faint);
    font-size: 0.85em;
  }

  .fav-note {
    margin: 0 0 0.75rem;
  }

  .top {
    display: flex;
    justify-content: space-between;
    gap: 0.5rem;
    margin-bottom: 0.75rem;
  }
  .hero {
    position: relative;
    /* The same height with or without a banner, so picking one doesn't make the header jump. */
    padding: 4.5rem 1.5rem 1.25rem;
    border-radius: var(--radius-lg);
    background: linear-gradient(to top, var(--surface), transparent 70%),
      linear-gradient(120deg, var(--accent-soft), var(--surface-3));
    box-shadow: inset 0 0 0 1px var(--border);
  }
  .hero.has-banner {
    background: linear-gradient(to top, rgba(0, 0, 0, 0.55), transparent 70%), var(--banner);
  }
  /* Friend buttons and ••• in the banner's empty top right. */
  .actions {
    position: absolute;
    top: 0.85rem;
    right: 1rem;
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  /* Who they are on the left, their numbers on the right, on the banner's bottom edge. */
  .hero-main {
    display: flex;
    align-items: flex-end;
    gap: 1rem 1.75rem;
    flex-wrap: wrap;
  }
  .hero-main > :global(:first-child) {
    flex: none;
    align-self: center;
  }
  .names {
    flex: 1 1 14rem;
    min-width: 0;
  }
  .names h1 {
    margin: 0;
    overflow: hidden;
    font-family: var(--font-display);
    font-size: 1.75rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .handle {
    margin: 0.2rem 0 0;
    color: var(--text-muted);
  }
  .friends-pill {
    padding: 0.25rem 0.75rem;
    border-radius: 999px;
    background: var(--success-soft);
    color: var(--success);
    font-size: 0.85rem;
    font-weight: 650;
  }
  .private {
    margin: 1rem 0 0;
  }

  .rarity-none {
    --tier: var(--border-strong);
  }
  .rarity-common {
    --tier: #8e8aa3;
  }
  .rarity-uncommon {
    --tier: #3ccf8e;
  }
  .rarity-rare {
    --tier: #4dabff;
  }
  .rarity-epic {
    --tier: #b57bff;
  }
  .rarity-legendary {
    --tier: #ffc94d;
  }
  .medals {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin: 0.75rem 0 0;
    padding: 0;
    list-style: none;
  }
  .medal {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    height: 2rem;
    padding: 0 0.75rem 0 0.25rem;
    border: 0;
    border-radius: 999px;
    background: rgba(0, 0, 0, 0.28);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--tier) 55%, transparent);
    color: var(--text);
    font: inherit;
    font-size: 0.85rem;
    font-weight: 600;
    cursor: default;
    outline: none;
  }
  .medal:focus-visible {
    box-shadow: inset 0 0 0 2px var(--accent-text);
  }
  .medal.rarity-legendary {
    box-shadow:
      inset 0 0 0 1px var(--tier),
      0 0 14px -4px var(--tier);
  }
  .medal-icon {
    display: grid;
    place-items: center;
    width: 1.55rem;
    height: 1.55rem;
    border-radius: 50%;
    background: color-mix(in srgb, var(--tier) 22%, transparent);
    font-size: 0.95rem;
    line-height: 1;
  }
  .medals.all .medal:not(.more) {
    width: 2.25rem;
    height: 2.25rem;
    padding: 0;
    justify-content: center;
  }
  .medals.all .medal-icon {
    width: 1.85rem;
    height: 1.85rem;
    font-size: 1.1rem;
  }
  .medal.more {
    height: 100%;
    min-height: 2rem;
    padding: 0 0.75rem;
    box-shadow: inset 0 0 0 1px var(--border-strong);
    color: var(--text-muted);
    cursor: pointer;
  }
  .medal.more:hover {
    background: rgba(0, 0, 0, 0.4);
    color: var(--text);
  }

  .hero-stats {
    display: grid;
    justify-items: end;
    gap: 0.6rem;
    max-width: 45%;
    margin-left: auto;
    text-align: right;
  }
  .numbers {
    display: flex;
    gap: 0.4rem;
  }
  .num {
    display: grid;
    gap: 0.05rem;
    min-width: 4.75rem;
    padding: 0.5rem 0.85rem;
    border: 0;
    border-radius: var(--radius-sm);
    background: rgba(0, 0, 0, 0.22);
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.06);
    color: var(--text);
    font: inherit;
    text-align: right;
  }
  .num b {
    font-family: var(--font-display);
    font-size: 1.4rem;
    line-height: 1.1;
    font-variant-numeric: tabular-nums;
  }
  .num span {
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: 0.25rem;
    color: var(--text-muted);
    font-size: 0.78rem;
  }
  .num.fav {
    cursor: pointer;
  }
  .num.fav:hover,
  .num.fav.on {
    box-shadow: inset 0 0 0 1px var(--gold, #ffc94d);
  }
  .num.fav:hover span,
  .num.fav.on span {
    color: var(--gold, #ffc94d);
  }
  .top-clip {
    display: flex;
    align-items: baseline;
    gap: 0.4rem;
    max-width: 100%;
    min-width: 0;
    margin: 0;
    color: var(--text-muted);
    font-size: 0.85rem;
  }
  .top-clip span {
    white-space: nowrap;
  }
  .faint {
    color: var(--text-faint);
  }
  .link {
    min-width: 0;
    overflow: hidden;
    color: var(--text);
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .link {
    padding: 0;
    border: 0;
    background: none;
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }
  .link {
    text-decoration: underline;
    text-decoration-color: color-mix(in srgb, var(--text) 35%, transparent);
    text-underline-offset: 3px;
  }
  .link:hover {
    color: var(--accent-text);
    text-decoration-color: currentColor;
  }
  .link:disabled {
    cursor: progress;
  }
  @media (max-width: 760px) {
    .hero-stats {
      justify-items: start;
      max-width: 100%;
      margin-left: 0;
      text-align: left;
    }
  }

  /* One row: search, game, order. */
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .filters .search {
    display: flex;
    flex: 1 1 16rem;
    min-width: 0;
    max-width: 32rem;
  }
  .filters .search > :global(*) {
    flex: 1;
  }
  .more {
    display: flex;
    justify-content: center;
    min-height: 2.5rem;
    padding-top: 1.5rem;
  }
</style>
