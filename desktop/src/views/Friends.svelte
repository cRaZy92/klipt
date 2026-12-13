<script lang="ts">
  import Select from "../components/Select.svelte";
  import { locale, t } from "../lib/i18n.svelte";
  import { loadProfile, openProfile, userHover } from "../lib/profiles.svelte";
  import { api, errorCode, errorMessage, nameOf, type FeedClip, type FriendList, type Person, type Referral, type TagGuest, type UserProfile } from "../lib/api";
  import { toast } from "../lib/toasts.svelte";
  import { menu } from "../lib/a11y";
  import { formatCount, relativeDate } from "../lib/format";
  import { daysLeft, friendActivity, sortFriends, type FriendSort } from "../lib/friendStats";
  import Avatar from "../components/Avatar.svelte";
  import GameIcon from "../components/GameIcon.svelte";
  import Icon from "../components/Icon.svelte";
  import Modal from "../components/Modal.svelte";
  import SearchInput from "../components/SearchInput.svelte";

  // Your friends with what they've been up to, requests either way, and the ways to add someone:
  // by username, with a referral link (works once, for 14 days), or by pasting one you got.
  // The numbers come from things the app already asks for: each friend's profile and the Feed's
  // newest clips.

  let {
    active = true,
    onunauthorized,
    onrequests,
  }: {
    /** This is the screen shown (it's kept alive, hidden, while another one is). */
    active?: boolean;
    onunauthorized: () => void;
    /** How many requests wait for an answer, after each load (for the rail's badge). */
    onrequests: (count: number) => void;
  } = $props();

  /** Feed pages read for "this week" at most, and profiles asked for at once. */
  const FEED_PAGES = 3;
  const PROFILE_BATCH = 4;
  /** Friend lists longer than this get no per-friend profile numbers (too many requests). */
  const MAX_PROFILES = 60;
  const WEEK_MS = 7 * 86_400_000;

  let list = $state<FriendList | null>(null);
  let referrals = $state<Referral[]>([]);
  /** People you tagged by name who aren't on Klipt (empty on an older server). */
  let guests = $state<TagGuest[]>([]);
  /** The name being linked to a friend's account, and to whom. */
  let linking = $state<TagGuest | null>(null);
  let linkTo = $state("");
  let confirmRemoveGuest = $state<TagGuest | null>(null);
  let loadError = $state<string | null>(null);
  let busy = $state<Set<string>>(new Set());
  let addName = $state("");
  let adding = $state(false);
  let making = $state(false);
  let feed = $state<FeedClip[]>([]);
  let profiles = $state<Record<string, UserProfile>>({});
  let search = $state("");
  let sort = $state<FriendSort>("recent");
  let menuFor = $state<string | null>(null);
  let confirmUnfriend = $state<Person | null>(null);
  let now = $state(Date.now());

  function failed(e: unknown) {
    if (errorCode(e) === "unauthorized") onunauthorized();
    else toast(errorMessage(e), "error");
  }

  async function load() {
    now = Date.now();
    try {
      const [friends, links, named] = await Promise.all([api.listFriends(), api.listReferrals(), api.listGuests().catch(() => [])]);
      list = friends;
      referrals = links;
      guests = named;
      loadError = null;
      onrequests(friends.incoming.length);
      void loadActivity();
      void loadProfiles(friends.friends);
    } catch (e) {
      if (errorCode(e) === "unauthorized") onunauthorized();
      else loadError = errorMessage(e);
    }
  }

  /** The Feed's newest clips, until a page reaches back past a week. */
  async function loadActivity() {
    const clips: FeedClip[] = [];
    let cursor: string | null = null;
    try {
      for (let i = 0; i < FEED_PAGES; i++) {
        const page = await api.feedClips(null, cursor);
        clips.push(...page.items);
        cursor = page.nextCursor;
        const oldest = page.items.at(-1);
        if (!cursor || !oldest || now - Date.parse(oldest.createdAt) > WEEK_MS) break;
      }
    } catch {
      // No numbers this time; the list still works.
    }
    feed = clips;
  }

  async function loadProfiles(people: Person[]) {
    if (people.length > MAX_PROFILES) return;
    for (let i = 0; i < people.length; i += PROFILE_BATCH) {
      const batch = people.slice(i, i + PROFILE_BATCH);
      const got = await Promise.all(batch.map((p) => loadProfile(p.username).catch(() => null)));
      const next = { ...profiles };
      batch.forEach((p, j) => {
        const profile = got[j];
        if (profile) next[p.username.toLowerCase()] = profile;
      });
      profiles = next;
    }
  }

  $effect(() => {
    if (active) void load();
  });

  const friends = $derived(list?.friends ?? []);
  const activity = $derived(
    friendActivity(
      feed,
      now,
      friends.map((f) => f.username),
    ),
  );
  const clipCounts = $derived(
    new Map(Object.entries(profiles).flatMap(([user, p]) => (p.stats ? [[user, p.stats.clips] as [string, number]] : []))),
  );
  const totalViews = $derived(
    friends.length > 0 && friends.every((f) => profiles[f.username.toLowerCase()])
      ? friends.reduce((sum, f) => sum + (profiles[f.username.toLowerCase()]?.stats?.views ?? 0), 0)
      : null,
  );
  const mostActive = $derived(activity.mostActive ? friends.find((f) => f.username.toLowerCase() === activity.mostActive!.username) : null);
  const shown = $derived.by(() => {
    const q = search.trim().toLocaleLowerCase();
    const matching = q
      ? friends.filter((f) => f.username.toLocaleLowerCase().includes(q) || nameOf(f).toLocaleLowerCase().includes(q))
      : friends;
    return sortFriends(matching, sort, activity, clipCounts);
  });

  async function act(name: string, run: () => Promise<unknown>, done: string) {
    busy = new Set([...busy, name]);
    try {
      await run();
      toast(done, "success");
      await load();
    } catch (e) {
      failed(e);
    } finally {
      busy = new Set([...busy].filter((n) => n !== name));
    }
  }

  const accept = (p: Person) => act(p.username, () => api.addFriend(p.username), t("friends.nowFriends", { name: nameOf(p) }));
  const decline = (p: Person) => act(p.username, () => api.removeFriend(p.username), t("friends.requestDeclined"));
  const cancel = (p: Person) => act(p.username, () => api.removeFriend(p.username), t("friends.requestCancelled"));
  function unfriend(p: Person) {
    confirmUnfriend = null;
    void act(p.username, () => api.removeFriend(p.username), t("friends.noLongerFriend", { name: nameOf(p) }));
  }

  async function addByName(e: SubmitEvent) {
    e.preventDefault();
    const name = addName.trim();
    if (!name) return;
    adding = true;
    try {
      const { state } = await api.addFriend(name);
      toast(state === "friends" ? t("friends.youAreFriends") : t("friends.requestSent"), "success");
      addName = "";
      await load();
    } catch (err) {
      failed(err);
    } finally {
      adding = false;
    }
  }

  let inviteLink = $state("");
  let accepting = $state(false);
  /** A friend's invite link, opened here instead of in the browser: become friends now. */
  async function acceptLink(e: SubmitEvent) {
    e.preventDefault();
    if (!inviteLink.trim()) return;
    accepting = true;
    try {
      const { username } = await api.acceptInvite(inviteLink);
      toast(t("friends.nowFriends", { name: username }), "success");
      inviteLink = "";
      await load();
    } catch (err) {
      failed(err);
    } finally {
      accepting = false;
    }
  }

  async function makeLink() {
    making = true;
    try {
      const link = await api.makeReferral();
      await api.copyText(link.url);
      toast(t("friends.linkCopiedOnce"), "success");
      await load();
    } catch (e) {
      failed(e);
    } finally {
      making = false;
    }
  }

  async function copyLink(r: Referral) {
    try {
      await api.copyText(r.url);
      toast(t("friends.linkCopied"), "success");
    } catch (e) {
      failed(e);
    }
  }

  const revoke = (r: Referral) => act(r.code, () => api.revokeReferral(r.code), t("friends.linkRevoked"));

  /** An invite link made for someone tagged by name: signing up with it hands them their tags. */
  async function inviteGuest(g: TagGuest) {
    busy = new Set([...busy, g.id]);
    try {
      const link = g.invite ?? (await api.inviteGuest(g.id));
      await api.copyText(link.url);
      toast(t("friends.guestInviteCopied", { name: g.name }), "success");
      await load();
    } catch (e) {
      failed(e);
    } finally {
      busy = new Set([...busy].filter((n) => n !== g.id));
    }
  }

  function startLink(g: TagGuest) {
    linking = g;
    // A friend with that very name is the likely pick.
    const k = g.name.toLocaleLowerCase();
    linkTo = friends.find((f) => f.username.toLocaleLowerCase() === k || nameOf(f).toLocaleLowerCase() === k)?.username ?? friends[0]?.username ?? "";
  }

  function linkGuest() {
    const g = linking;
    const username = linkTo;
    if (!g || !username) return;
    linking = null;
    const friend = friends.find((f) => f.username === username);
    void act(g.id, () => api.linkGuest(g.id, username), t("friends.guestLinked", { name: g.name, friend: friend ? nameOf(friend) : username }));
  }

  function removeGuest(g: TagGuest) {
    confirmRemoveGuest = null;
    void act(g.id, () => api.removeGuest(g.id), t("friends.guestRemoved", { name: g.name }));
  }

  const until = (iso: string) => new Date(iso).toLocaleDateString(locale(), { day: "numeric", month: "short" });

  function closeMenu(e: MouseEvent) {
    if (menuFor && !(e.target as Element).closest?.(".card-menu")) menuFor = null;
  }
</script>

<svelte:window onclick={closeMenu} />

{#snippet row(p: Person, actions: import("svelte").Snippet)}
  <li class="row">
    <button class="who" use:userHover={p.username} onclick={() => openProfile(p.username)} title={t("friends.openProfile")}>
      <Avatar name={nameOf(p)} url={p.avatarUrl ?? null} frame={p.frame ?? null} size={36} />
      <span class="names">
        <strong>{nameOf(p)}</strong>
        <small>@{p.username}</small>
      </span>
    </button>
    <span class="actions">{@render actions()}</span>
  </li>
{/snippet}

<section class="page friends">
  <header class="page-head">
    <div>
      <h1>{t("nav.friends")}</h1>
      <p class="subtitle">{t("friends.intro")}</p>
    </div>
    <div class="page-tools">
      <button class="btn btn-primary" disabled={making} onclick={makeLink}><Icon name="link" size={16} /> {t("friends.inviteButton")}</button>
    </div>
  </header>

  {#if loadError}
    <p class="error">{loadError} <button class="btn btn-sm" onclick={load}>{t("common.tryAgain")}</button></p>
  {/if}

  {#if list && list.incoming.length > 0}
    <section class="requests">
      <h2><Icon name="user" size={18} /> {t("friends.requestsTitle", { count: list.incoming.length })}</h2>
      <ul>
        {#each list.incoming as p (p.username)}
          {#snippet incomingActions()}
            <button class="btn btn-primary btn-sm" disabled={busy.has(p.username)} onclick={() => accept(p)}>{t("friends.accept")}</button>
            <button class="btn btn-sm" disabled={busy.has(p.username)} onclick={() => decline(p)}>{t("friends.decline")}</button>
          {/snippet}
          {@render row(p, incomingActions)}
        {/each}
      </ul>
    </section>
  {/if}

  {#if friends.length > 0}
    <div class="stats">
      <div class="stat">
        <span class="stat-icon"><Icon name="users" size={18} /></span>
        <b>{formatCount(friends.length)}</b>
        <span>{t("friends.stat.friends", { count: friends.length })}</span>
      </div>
      <div class="stat">
        <span class="stat-icon"><Icon name="film" size={18} /></span>
        <b>{formatCount(activity.weekClips)}</b>
        <span>{t("friends.stat.week", { count: activity.weekClips })}</span>
      </div>
      <div class="stat">
        <span class="stat-icon"><Icon name="eye" size={18} /></span>
        <b>{totalViews === null ? "…" : formatCount(totalViews)}</b>
        <span>{t("friends.stat.views")}</span>
      </div>
      {#if mostActive && activity.mostActive}
        <button class="stat star" use:userHover={mostActive.username} onclick={() => openProfile(mostActive.username)}>
          <Avatar name={nameOf(mostActive)} url={mostActive.avatarUrl ?? null} frame={mostActive.frame ?? null} size={40} />
          <span class="star-text">
            <small>{t("friends.stat.mostActive")}</small>
            <strong>{nameOf(mostActive)}</strong>
            <span>{t("friends.thisWeek", { count: activity.mostActive.week })}</span>
          </span>
        </button>
      {:else}
        <div class="stat">
          <span class="stat-icon"><Icon name="trophy" size={18} /></span>
          <b class="quiet">{t("friends.stat.quiet")}</b>
          <span>{t("friends.stat.mostActive")}</span>
        </div>
      {/if}
    </div>
  {/if}

  <div class="layout">
    <div class="main">
      {#if list && friends.length === 0}
        <div class="empty">
          <div class="empty-icon"><Icon name="users" size={28} /></div>
          <h2>{t("friends.emptyTitle")}</h2>
          <p>{t("friends.emptyBody")}</p>
          <button class="btn btn-primary" disabled={making} onclick={makeLink}><Icon name="link" size={16} /> {t("friends.inviteButton")}</button>
        </div>
      {:else if list}
        <div class="toolbar">
          <h2>{t("friends.yours")} <span class="count">{friends.length}</span></h2>
          {#if friends.length > 4}
            <div class="search"><SearchInput bind:value={search} placeholder={t("friends.searchPlaceholder")} label={t("friends.searchPlaceholder")} /></div>
          {/if}
          <Select
            bind:value={sort}
            label={t("friends.sortAria")}
            options={[
              { value: "recent", label: t("friends.sort.recent") },
              { value: "name", label: t("friends.sort.name") },
              { value: "clips", label: t("friends.sort.clips") },
            ]}
          />
        </div>

        {#if shown.length === 0}
          <p class="muted no-match">{t("friends.noMatch", { q: search.trim() })}</p>
        {/if}

        <ul class="grid">
          {#each shown as p, i (p.username)}
            {@const key = p.username.toLowerCase()}
            {@const prof = profiles[key]}
            {@const a = activity.byUser.get(key)}
            <li class="card rise" style:--i={i}>
              <div class="banner banner-{prof?.banner ?? 'none'}" class:has-banner={!!prof?.banner}></div>
              <button class="open" use:userHover={p.username} onclick={() => openProfile(p.username)} aria-label={t("friends.openProfileOf", { name: nameOf(p) })}></button>
              <div class="card-head">
                <Avatar name={nameOf(p)} url={p.avatarUrl ?? null} frame={p.frame ?? null} size={56} />
                {#if a && a.week > 0}
                  <span class="hot">{t("friends.thisWeek", { count: a.week })}</span>
                {/if}
                <div class="card-menu">
                  <button
                    class="btn btn-ghost btn-sm btn-icon"
                    aria-label={t("common.more")}
                    aria-haspopup="menu"
                    aria-expanded={menuFor === p.username}
                    onclick={() => (menuFor = menuFor === p.username ? null : p.username)}
                  >
                    <Icon name="more" size={16} />
                  </button>
                  {#if menuFor === p.username}
                    <div class="menu" role="menu" use:menu={{ close: () => (menuFor = null) }}>
                      <button role="menuitem" onclick={() => ((menuFor = null), openProfile(p.username))}><Icon name="user" size={15} /> {t("friends.openProfile")}</button>
                      <button role="menuitem" class="danger" disabled={busy.has(p.username)} onclick={() => ((menuFor = null), (confirmUnfriend = p))}>
                        <Icon name="close" size={15} /> {t("friends.unfriend")}
                      </button>
                    </div>
                  {/if}
                </div>
              </div>
              <div class="card-name">
                <strong>{nameOf(p)}</strong>
                <small>@{p.username}</small>
              </div>
              <div class="card-numbers">
                {#if prof?.stats}
                  <span><b>{formatCount(prof.stats.clips)}</b> {t("profile.clipsWord", { count: prof.stats.clips })}</span>
                  <span><b>{formatCount(prof.stats.views)}</b> {t("profile.viewsWord", { count: prof.stats.views })}</span>
                {:else if !prof && friends.length <= MAX_PROFILES}
                  <span class="skeleton line"></span>
                {/if}
              </div>
              <div class="card-foot">
                {#if a?.game}
                  <GameIcon name={a.game.name} steamAppId={a.game.steamAppId} size="18px" />
                  <span class="game" title={a.game.name}>{a.game.name}</span>
                  <span class="dot">·</span>
                {/if}
                <span class="last">
                  {a?.lastAt ? t("friends.lastClip", { when: relativeDate(a.lastAt, now) }) : t("friends.noRecent")}
                </span>
              </div>
            </li>
          {/each}
        </ul>
      {:else if !loadError}
        <p class="muted"><span class="spinner"></span> {t("common.loading")}</p>
      {/if}
    </div>

    <aside class="side">
      <section class="panel">
        <h2>{t("friends.addTitle")}</h2>
        <form class="add" onsubmit={addByName}>
          <input class="input" bind:value={addName} placeholder={t("friends.addPlaceholder")} maxlength="24" autocomplete="off" aria-label={t("settings.account.username")} />
          <button class="btn" type="submit" disabled={adding || !addName.trim()}>{t("friends.sendRequest")}</button>
        </form>
        <form class="add" onsubmit={acceptLink}>
          <input class="input" bind:value={inviteLink} placeholder={t("friends.invitePlaceholder")} spellcheck="false" autocomplete="off" aria-label={t("friends.inviteAria")} />
          <button class="btn" type="submit" disabled={accepting || !inviteLink.trim()}>{t("friends.accept")}</button>
        </form>
      </section>

      <section class="panel bring">
        <div class="bring-head">
          <span class="bring-icon"><Icon name="link" size={18} /></span>
          <div>
            <h2>{t("friends.bring")}</h2>
            <p class="muted">{t("friends.bringShort")}</p>
          </div>
        </div>
        <div class="facts">
          <span><Icon name="check" size={13} /> {t("friends.factOnce")}</span>
          <span><Icon name="clock" size={13} /> {t("friends.factDays")}</span>
        </div>
        <button class="btn create-link" disabled={making} onclick={makeLink}>
          {#if making}<span class="spinner"></span>{:else}<Icon name="plus" size={16} />{/if}
          {t("friends.createLink")}
        </button>
        {#if referrals.length > 0}
          <div class="links-head">{t("friends.yourLinks")} <span class="count">{referrals.length}</span></div>
          <ul class="links">
            {#each referrals as r (r.code)}
              {@const left = daysLeft(r.expiresAt, now)}
              <li>
                <span class="link-text">
                  <code title={r.url}>{r.url.replace(/^https?:\/\/[^/]+\//, "")}</code>
                  <small class:soon={left <= 2} title={until(r.expiresAt)}>
                    {left === 0 ? t("friends.expiresSoon") : t("friends.expiresIn", { count: left })}
                  </small>
                </span>
                <button class="btn btn-sm" onclick={() => copyLink(r)}><Icon name="link" size={14} /> {t("common.copy")}</button>
                <button
                  class="btn btn-ghost btn-sm btn-icon revoke"
                  disabled={busy.has(r.code)}
                  onclick={() => revoke(r)}
                  aria-label={t("friends.revoke")}
                  title={t("friends.revoke")}
                >
                  <Icon name="trash" size={14} />
                </button>
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      {#if guests.length > 0}
        <section class="panel guests">
          <h2>{t("friends.guestsTitle")} <span class="count">{guests.length}</span></h2>
          <p class="muted">{t("friends.guestsIntro")}</p>
          <ul class="links">
            {#each guests as g (g.id)}
              <li>
                <Avatar name={g.name} url={null} size={28} />
                <span class="link-text">
                  <strong class="guest-name" title={g.name}>{g.name}</strong>
                  <small>{t("friends.guestClips", { count: g.clips })}{g.invite ? ` · ${t("friends.guestInvited")}` : ""}</small>
                </span>
                <button class="btn btn-sm" disabled={busy.has(g.id) || friends.length === 0} title={friends.length === 0 ? t("friends.guestLinkNoFriends") : t("friends.guestLinkHint", { name: g.name })} onclick={() => startLink(g)}>
                  <Icon name="user" size={14} /> {t("friends.guestLink")}
                </button>
                <button class="btn btn-ghost btn-sm btn-icon" disabled={busy.has(g.id)} onclick={() => inviteGuest(g)} aria-label={t("friends.guestInvite", { name: g.name })} title={t("friends.guestInvite", { name: g.name })}>
                  <Icon name="link" size={14} />
                </button>
                <button class="btn btn-ghost btn-sm btn-icon revoke" disabled={busy.has(g.id)} onclick={() => (confirmRemoveGuest = g)} aria-label={t("friends.guestRemove")} title={t("friends.guestRemove")}>
                  <Icon name="trash" size={14} />
                </button>
              </li>
            {/each}
          </ul>
        </section>
      {/if}

      {#if list && list.outgoing.length > 0}
        <section class="panel">
          <h2>{t("friends.waiting")} <span class="count">{list.outgoing.length}</span></h2>
          <ul class="rows">
            {#each list.outgoing as p (p.username)}
              {#snippet outgoingActions()}
                <button class="btn btn-ghost btn-sm" disabled={busy.has(p.username)} onclick={() => cancel(p)}>{t("common.cancel")}</button>
              {/snippet}
              {@render row(p, outgoingActions)}
            {/each}
          </ul>
        </section>
      {/if}
    </aside>
  </div>
</section>

{#if linking}
  {@const g = linking}
  <Modal title={t("friends.guestLinkTitle", { name: g.name })} onclose={() => (linking = null)}>
    <p class="muted">{t("friends.guestLinkBody", { name: g.name, count: g.clips })}</p>
    <div class="link-pick">
      <Select bind:value={linkTo} options={friends.map((f) => ({ value: f.username, label: nameOf(f) === f.username ? f.username : `${nameOf(f)} (@${f.username})` }))} label={t("friends.guestLinkPick")} />
    </div>
    {#snippet footer()}
      <button class="btn" onclick={() => (linking = null)}>{t("common.cancel")}</button>
      <button class="btn btn-primary" disabled={!linkTo} onclick={linkGuest}>{t("friends.guestLink")}</button>
    {/snippet}
  </Modal>
{/if}

{#if confirmRemoveGuest}
  {@const g = confirmRemoveGuest}
  <Modal title={t("friends.guestRemoveTitle", { name: g.name })} onclose={() => (confirmRemoveGuest = null)}>
    <p class="muted">{t("friends.guestRemoveBody", { count: g.clips })}</p>
    {#snippet footer()}
      <button class="btn" onclick={() => (confirmRemoveGuest = null)}>{t("common.cancel")}</button>
      <button class="btn btn-danger" onclick={() => removeGuest(g)}>{t("friends.guestRemove")}</button>
    {/snippet}
  </Modal>
{/if}

{#if confirmUnfriend}
  {@const p = confirmUnfriend}
  <Modal title={t("friends.unfriendTitle", { name: nameOf(p) })} onclose={() => (confirmUnfriend = null)}>
    <p class="muted">{t("friends.unfriendBody")}</p>
    {#snippet footer()}
      <button class="btn" onclick={() => (confirmUnfriend = null)}>{t("common.cancel")}</button>
      <button class="btn btn-danger" onclick={() => unfriend(p)}>{t("friends.unfriend")}</button>
    {/snippet}
  </Modal>
{/if}

<style>
  h2 {
    margin: 0;
    font-size: 1rem;
  }
  .muted {
    color: var(--text-muted);
  }
  .count {
    margin-left: 0.3em;
    color: var(--text-faint);
    font-weight: 600;
  }
  .error {
    color: var(--danger-text, var(--danger));
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  /* Requests: the one thing waiting on you, so it stands out. */
  .requests {
    display: grid;
    gap: 0.75rem;
    padding: 1rem 1.25rem;
    border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
    border-radius: var(--radius-lg);
    background: linear-gradient(100deg, var(--accent-soft), var(--accent-softer) 60%, transparent);
  }
  .requests h2 {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    color: var(--accent-text);
  }
  .requests ul {
    display: grid;
    gap: 0.5rem;
  }

  .row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }
  .who {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    flex: 1;
    min-width: 0;
    padding: 4px 8px 4px 4px;
    margin: -4px 0 -4px -4px;
    border: 0;
    border-radius: 999px;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .who:hover {
    background: var(--surface-2);
  }
  .names {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .names small,
  .card-name small {
    overflow: hidden;
    color: var(--text-muted);
    text-overflow: ellipsis;
  }
  .actions {
    display: flex;
    gap: 6px;
  }

  /* Stats strip */
  .stats {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr)) minmax(0, 1.4fr);
    gap: 0.75rem;
  }
  .stat {
    display: grid;
    grid-template-columns: auto 1fr;
    grid-template-rows: auto auto;
    column-gap: 0.75rem;
    align-items: center;
    padding: 0.9rem 1.1rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--surface);
    color: inherit;
    font: inherit;
    text-align: left;
  }
  .stat-icon {
    grid-row: span 2;
    display: grid;
    place-items: center;
    width: 2.4rem;
    height: 2.4rem;
    border-radius: 12px;
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .stat b {
    font-family: var(--font-display);
    font-size: 1.45rem;
    line-height: 1.1;
  }
  .stat b.quiet {
    font-size: 1.05rem;
  }
  .stat > span:last-child {
    color: var(--text-muted);
    font-size: 0.82rem;
  }
  .stat.star {
    display: flex;
    gap: 0.85rem;
    background: linear-gradient(100deg, var(--accent-softer), var(--surface));
    cursor: pointer;
    transition: border-color 0.15s;
  }
  .stat.star:hover {
    border-color: var(--border-strong);
  }
  .star-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .star-text small {
    color: var(--accent-text);
    font-size: 0.72rem;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .star-text strong {
    overflow: hidden;
    font-size: 1.05rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .star-text span {
    color: var(--text-muted);
    font-size: 0.82rem;
  }

  /* Friends on the left, adding people on the right. */
  .layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 22rem;
    gap: 1.5rem;
    align-items: start;
  }
  .main {
    display: grid;
    gap: 1rem;
    min-width: 0;
  }
  .toolbar {
    display: flex;
    align-items: center;
    gap: 0.6rem;
  }
  .toolbar h2 {
    flex: 1;
    font-size: 1.15rem;
  }
  .toolbar .search {
    width: 14rem;
  }
  .no-match {
    margin: 0;
  }

  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr));
    gap: 0.85rem;
  }
  .card {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    padding: 0 1rem 1rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--surface);
    transition:
      border-color 0.15s,
      transform 0.15s var(--ease-out);
  }
  .card:hover {
    border-color: var(--border-strong);
    transform: translateY(-2px);
  }
  /* An open menu stays above the cards after this one. */
  .card:has(.menu) {
    z-index: 3;
  }
  .banner {
    height: 3.25rem;
    margin: 0 -1rem -2.4rem;
    border-radius: var(--radius-lg) var(--radius-lg) 0 0;
    background: linear-gradient(120deg, var(--accent-soft), transparent 75%);
  }
  .banner.has-banner {
    background: linear-gradient(to top, rgba(0, 0, 0, 0.35), transparent), var(--banner);
  }
  /* The whole card opens the profile; the menu sits above this. */
  .open {
    position: absolute;
    inset: 0;
    z-index: 1;
    border: 0;
    border-radius: inherit;
    background: none;
    cursor: pointer;
  }
  .open:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .card-head {
    display: flex;
    align-items: flex-end;
    gap: 0.5rem;
  }
  .hot {
    margin-bottom: 0.2rem;
    padding: 0.15rem 0.5rem;
    border-radius: 999px;
    background: var(--success-soft);
    color: var(--success);
    font-size: 0.72rem;
    font-weight: 700;
    white-space: nowrap;
  }
  .card-menu {
    position: relative;
    z-index: 2;
    align-self: flex-start;
    margin: 0.5rem 0 0 auto;
  }
  .menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: 10;
    display: grid;
    min-width: 12rem;
    padding: 0.3rem;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius);
    background: var(--surface-2);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  }
  .menu button {
    display: flex;
    align-items: center;
    gap: 0.55rem;
    padding: 0.5rem 0.65rem;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: inherit;
    font: inherit;
    font-size: 0.9rem;
    text-align: left;
    cursor: pointer;
  }
  .menu button:hover,
  .menu button:focus-visible {
    background: var(--surface-3);
    outline: none;
  }
  .menu .danger {
    color: var(--danger-text, var(--danger));
  }
  .card-name {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .card-name strong {
    overflow: hidden;
    font-size: 1.05rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .card-numbers {
    display: flex;
    gap: 1rem;
    min-height: 1.3rem;
    color: var(--text-muted);
    font-size: 0.86rem;
  }
  .card-numbers b {
    color: var(--text);
  }
  .skeleton.line {
    width: 9rem;
    height: 1rem;
  }
  .card-foot {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    min-width: 0;
    padding-top: 0.6rem;
    border-top: 1px solid var(--border);
    color: var(--text-muted);
    font-size: 0.82rem;
  }
  .game {
    overflow: hidden;
    color: var(--text);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dot {
    color: var(--text-faint);
  }
  .last {
    flex: none;
  }

  /* The side panel */
  .side {
    position: sticky;
    top: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.85rem;
  }
  /* Text boxes are wide by nature: the column lets them shrink to fit. */
  .panel {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.7rem;
    padding: 1.1rem 1.2rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: linear-gradient(180deg, var(--surface), rgba(21, 20, 29, 0.55));
  }
  .panel p {
    font-size: 0.86rem;
  }
  .add {
    display: flex;
    gap: 0.5rem;
  }
  .add .input {
    flex: 1;
    width: 0;
    min-width: 0;
  }
  /* Bring a friend */
  .bring-head {
    display: flex;
    gap: 0.75rem;
    align-items: flex-start;
  }
  .bring-head h2 {
    margin-bottom: 0.2rem;
  }
  .bring-icon {
    display: grid;
    flex: none;
    place-items: center;
    width: 2.25rem;
    height: 2.25rem;
    border-radius: 11px;
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .facts {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
  }
  .facts span {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.2rem 0.55rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    color: var(--text-muted);
    font-size: 0.76rem;
    font-weight: 600;
  }
  .create-link {
    width: 100%;
    border-color: color-mix(in srgb, var(--accent) 45%, transparent);
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .create-link:hover:not(:disabled) {
    background: color-mix(in srgb, var(--accent) 26%, transparent);
  }
  .links-head {
    margin-top: 0.2rem;
    color: var(--text-muted);
    font-size: 0.72rem;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  .links {
    display: grid;
    /* minmax(0, …): rows shrink to the panel so long names ellipsize instead of pushing the buttons out. */
    grid-template-columns: minmax(0, 1fr);
    gap: 0.4rem;
  }
  .links li {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.45rem 0.45rem 0.45rem 0.7rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg);
  }
  .link-text {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
  }
  .links code {
    overflow: hidden;
    font-size: 0.85rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .links small {
    color: var(--text-muted);
    font-size: 0.75rem;
  }
  .links small.soon {
    color: var(--warning);
  }
  .guest-name {
    overflow: hidden;
    font-size: 0.9rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .guests .links li {
    gap: 0.5rem;
  }
  .link-pick {
    margin-top: 0.75rem;
  }
  .revoke:hover:not(:disabled) {
    color: var(--danger-text, var(--danger));
  }
  .rows {
    display: grid;
    gap: 0.5rem;
  }

  .empty {
    display: grid;
    justify-items: center;
    gap: 0.6rem;
    padding: 3rem 1.5rem;
    border: 1px dashed var(--border-strong);
    border-radius: var(--radius-lg);
    text-align: center;
  }
  .empty p {
    max-width: 26rem;
    color: var(--text-muted);
  }
  .empty-icon {
    display: grid;
    place-items: center;
    width: 3.5rem;
    height: 3.5rem;
    border-radius: 18px;
    background: var(--accent-soft);
    color: var(--accent-text);
  }

  @media (max-width: 1100px) {
    .layout {
      grid-template-columns: 1fr;
    }
    .side {
      position: static;
      grid-template-columns: repeat(auto-fit, minmax(18rem, 1fr));
      align-items: start;
    }
    .stats {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
</style>
