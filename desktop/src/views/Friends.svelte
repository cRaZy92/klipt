<script lang="ts">
  import { locale, t } from "../lib/i18n.svelte";
  import { openProfile, userHover } from "../lib/profiles.svelte";
  import { api, errorCode, errorMessage, nameOf, type FriendList, type Person, type Referral } from "../lib/api";
  import { toast } from "../lib/toasts.svelte";
  import Avatar from "../components/Avatar.svelte";
  import Icon from "../components/Icon.svelte";

  // Your friends, requests either way, adding by username, and referral links (a link someone
  // signs up with makes you friends; it works once, for 14 days).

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

  let list = $state<FriendList | null>(null);
  let referrals = $state<Referral[]>([]);
  let loadError = $state<string | null>(null);
  let busy = $state<Set<string>>(new Set());
  let addName = $state("");
  let adding = $state(false);
  let making = $state(false);

  function failed(e: unknown) {
    if (errorCode(e) === "unauthorized") onunauthorized();
    else toast(errorMessage(e), "error");
  }

  async function load() {
    try {
      const [friends, links] = await Promise.all([api.listFriends(), api.listReferrals()]);
      list = friends;
      referrals = links;
      loadError = null;
      onrequests(friends.incoming.length);
    } catch (e) {
      if (errorCode(e) === "unauthorized") onunauthorized();
      else loadError = errorMessage(e);
    }
  }

  $effect(() => {
    if (active) void load();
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
  const unfriend = (p: Person) => act(p.username, () => api.removeFriend(p.username), t("friends.noLongerFriend", { name: nameOf(p) }));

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

  const until = (iso: string) => new Date(iso).toLocaleDateString(locale(), { day: "numeric", month: "short" });
</script>

{#snippet person(p: Person, actions: import("svelte").Snippet)}
  <li class="person">
    <button class="who" use:userHover={p.username} onclick={() => openProfile(p.username)} title={t("friends.openProfile")}>
      <Avatar name={nameOf(p)} url={p.avatarUrl ?? null} frame={p.frame ?? null} size={36} />
      <span class="names">
        <strong>{nameOf(p)}</strong>
        {#if nameOf(p) !== p.username}<small class="muted">@{p.username}</small>{/if}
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
  </header>

  {#if loadError}
    <p class="error">{loadError} <button class="btn btn-sm" onclick={load}>{t("common.tryAgain")}</button></p>
  {/if}

  {#if list && list.incoming.length > 0}
    <section class="card">
      <h2>{t("friends.requests")}</h2>
      <ul>
        {#each list.incoming as p (p.username)}
          {#snippet incomingActions()}
            <button class="btn btn-primary btn-sm" disabled={busy.has(p.username)} onclick={() => accept(p)}>{t("friends.accept")}</button>
            <button class="btn btn-sm" disabled={busy.has(p.username)} onclick={() => decline(p)}>{t("friends.decline")}</button>
          {/snippet}
          {@render person(p, incomingActions)}
        {/each}
      </ul>
    </section>
  {/if}

  <section class="card">
    <h2>{t("friends.bring")}</h2>
    <p class="muted">{t("friends.bringIntro")}</p>
    <button class="btn btn-primary make-link" disabled={making} onclick={makeLink}><Icon name="link" size={16} /> {t("friends.makeLink")}</button>
    {#if referrals.length > 0}
      <ul class="links">
        {#each referrals as r (r.code)}
          <li>
            <code>{r.url}</code>
            <small class="muted">{t("friends.until", { date: until(r.expiresAt) })}</small>
            <button class="btn btn-sm" onclick={() => copyLink(r)}>{t("common.copy")}</button>
            <button class="btn btn-ghost btn-sm" disabled={busy.has(r.code)} onclick={() => revoke(r)}>{t("friends.revoke")}</button>
          </li>
        {/each}
      </ul>
    {/if}
    <form class="add" onsubmit={addByName}>
      <input class="input" bind:value={addName} placeholder={t("friends.addPlaceholder")} maxlength="24" autocomplete="off" aria-label={t("settings.account.username")} />
      <button class="btn" type="submit" disabled={adding || !addName.trim()}>{t("friends.sendRequest")}</button>
    </form>
    <form class="add" onsubmit={acceptLink}>
      <input class="input" bind:value={inviteLink} placeholder={t("friends.invitePlaceholder")} spellcheck="false" autocomplete="off" aria-label={t("friends.inviteAria")} />
      <button class="btn" type="submit" disabled={accepting || !inviteLink.trim()}>{t("friends.accept")}</button>
    </form>
  </section>

  <section class="card">
    <h2>{t("friends.yours")}{#if list && list.friends.length > 0}<span class="muted count">· {list.friends.length}</span>{/if}</h2>
    {#if list && list.friends.length === 0}
      <p class="muted">{t("friends.none")}</p>
    {:else if list}
      <ul>
        {#each list.friends as p (p.username)}
          {#snippet friendActions()}
            <button class="btn btn-ghost btn-sm" disabled={busy.has(p.username)} onclick={() => unfriend(p)}>{t("friends.unfriend")}</button>
          {/snippet}
          {@render person(p, friendActions)}
        {/each}
      </ul>
    {:else if !loadError}
      <p class="muted">{t("common.loading")}</p>
    {/if}
  </section>

  {#if list && list.outgoing.length > 0}
    <section class="card">
      <h2>{t("friends.waiting")}</h2>
      <ul>
        {#each list.outgoing as p (p.username)}
          {#snippet outgoingActions()}
            <button class="btn btn-ghost btn-sm" disabled={busy.has(p.username)} onclick={() => cancel(p)}>{t("common.cancel")}</button>
          {/snippet}
          {@render person(p, outgoingActions)}
        {/each}
      </ul>
    </section>
  {/if}
</section>

<style>
  .friends > :not(.page-head) {
    width: 100%;
    max-width: 760px;
  }
  .count {
    margin-left: 0.35em;
    font-weight: 500;
  }
  .make-link {
    margin-top: 12px;
  }
  .card {
    padding: 1.2rem 1.4rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: linear-gradient(180deg, var(--surface), rgba(21, 20, 29, 0.55));
  }
  h2 {
    margin: 0 0 12px;
    font-size: 1rem;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 8px;
  }
  .person {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .who {
    display: flex;
    align-items: center;
    gap: 12px;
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
  .who:hover strong {
    text-decoration: underline;
    text-decoration-color: var(--accent);
    text-underline-offset: 3px;
  }
  .names {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .actions {
    display: flex;
    gap: 6px;
  }
  .links {
    margin-top: 12px;
  }
  .links li {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .links code {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .add {
    display: flex;
    gap: 8px;
    margin-top: 14px;
  }
  .add .input {
    flex: 1;
  }
  .error {
    color: var(--danger-text, var(--danger));
  }
</style>
