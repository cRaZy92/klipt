<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { api, errorMessage, nameOf, type FeedClip, type Person } from "../lib/api";
  import { toast } from "../lib/toasts.svelte";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  // Who is in your uploaded clip: the website's "with …" tags, changed after the upload. Friends
  // by account, and anyone else by name (linked to their account later, once they join).
  let { clip, onclose, onsaved }: { clip: FeedClip; onclose: () => void; onsaved: (clip: FeedClip) => void } = $props();

  /** The longest name of someone not on Klipt (the server's limit). */
  const GUEST_MAX = 40;

  let friends = $state<Person[] | null>(null);
  let loadError = $state<string | null>(null);
  // svelte-ignore state_referenced_locally
  let tagged = $state<string[]>([...(clip.tagged ?? [])]);
  // svelte-ignore state_referenced_locally
  let guests = $state<string[]>([...(clip.taggedGuests ?? [])]);
  /** Names you tagged in other clips, to pick again; null while loading or on an older server. */
  let knownGuests = $state<string[] | null>(null);
  /** The server can tag people who aren't on Klipt (older ones can't). */
  let guestsOk = $state(false);
  let newGuest = $state("");
  let saving = $state(false);

  $effect(() => {
    api
      .listUsers()
      .then((list) => (friends = list))
      .catch((e) => (loadError = errorMessage(e)));
    api
      .listGuests()
      .then((list) => {
        knownGuests = list.map((g) => g.name);
        guestsOk = true;
      })
      // An older server: friends only.
      .catch(() => (guestsOk = false));
  });

  const key = (name: string) => name.toLocaleLowerCase();
  const clean = (name: string) => name.split(/\s+/).filter(Boolean).join(" ");
  const hasGuest = (name: string) => guests.some((g) => key(g) === key(name));
  /** Names to offer: this clip's and the ones from your other clips, once each. */
  const guestChoices = $derived.by(() => {
    const out: string[] = [];
    for (const n of [...guests, ...(knownGuests ?? [])]) if (!out.some((o) => key(o) === key(n))) out.push(n);
    return out.sort((a, b) => a.localeCompare(b));
  });

  function toggle(name: string) {
    tagged = tagged.includes(name) ? tagged.filter((n) => n !== name) : [...tagged, name];
  }

  function toggleGuest(name: string) {
    guests = hasGuest(name) ? guests.filter((g) => key(g) !== key(name)) : [...guests, name];
  }

  function addGuest(e?: Event) {
    e?.preventDefault();
    const name = clean(newGuest);
    if (!name) return;
    // A friend's username or name: tag their account instead.
    const friend = friends?.find((f) => key(f.username) === key(name) || key(nameOf(f)) === key(name));
    if (friend) {
      if (!tagged.includes(friend.username)) tagged = [...tagged, friend.username];
    } else if (!hasGuest(name)) {
      guests = [...guests, name];
    }
    newGuest = "";
  }

  async function save() {
    // A name typed but not added yet counts too.
    if (clean(newGuest)) addGuest();
    saving = true;
    try {
      onsaved(await api.setUploadTags(clip.id, tagged, guestsOk ? guests : undefined));
      toast(tagged.length || guests.length ? t("tag.saved") : t("tag.nobody"), "success");
      onclose();
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      saving = false;
    }
  }
</script>

<Modal title={t("tag.title")} {onclose}>
  <p class="muted intro">{t("tag.intro")}</p>
  {#if loadError}
    <p class="error">{loadError}</p>
  {:else if friends === null}
    <p class="muted"><span class="spinner"></span> {t("tag.loading")}</p>
  {:else if friends.length === 0}
    {#if !guestsOk}<p class="muted">{t("tag.noFriends")}</p>{/if}
  {:else}
    <div class="friends">
      {#each friends as f (f.username)}
        <button class="friend" class:on={tagged.includes(f.username)} aria-pressed={tagged.includes(f.username)} onclick={() => toggle(f.username)}>
          {#if tagged.includes(f.username)}<Icon name="check" size={13} />{:else}<Avatar name={nameOf(f)} url={f.avatarUrl ?? null} size={18} />{/if}
          {nameOf(f)}
        </button>
      {/each}
    </div>
  {/if}
  {#if guestsOk && friends !== null}
    <h3 class="guests-title">{t("tag.guestsTitle")}</h3>
    <p class="muted hint">{t("tag.guestsIntro")}</p>
    {#if guestChoices.length}
      <div class="friends">
        {#each guestChoices as g (key(g))}
          <button class="friend guest" class:on={hasGuest(g)} aria-pressed={hasGuest(g)} onclick={() => toggleGuest(g)}>
            {#if hasGuest(g)}<Icon name="check" size={13} />{:else}<Avatar name={g} url={null} size={18} />{/if}
            {g}
          </button>
        {/each}
      </div>
    {/if}
    <form class="add-guest" onsubmit={addGuest}>
      <input class="input" bind:value={newGuest} maxlength={GUEST_MAX} placeholder={t("tag.guestPlaceholder")} aria-label={t("tag.guestPlaceholder")} />
      <button class="btn" type="submit" disabled={!clean(newGuest)}>{t("tag.guestAdd")}</button>
    </form>
  {/if}
  {#snippet footer()}
    <button class="btn" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn btn-primary" onclick={save} disabled={saving || friends === null}>{t("common.save")}</button>
  {/snippet}
</Modal>

<style>
  .intro {
    margin: 0 0 0.75rem;
  }

  .friends {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
  }

  .friend {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.35rem 0.7rem 0.35rem 0.4rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    font-size: 0.9rem;
    cursor: pointer;
  }

  .friend.guest {
    border-style: dashed;
  }

  .friend.on {
    border-style: solid;
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent-text);
  }

  .guests-title {
    margin: 1.1rem 0 0.2rem;
    font-size: 0.95rem;
  }

  .hint {
    margin: 0 0 0.6rem;
    font-size: 0.85rem;
  }

  .add-guest {
    display: flex;
    gap: 0.4rem;
    margin-top: 0.6rem;
  }

  .add-guest .input {
    flex: 1;
    min-width: 0;
  }

  .error {
    color: var(--danger);
  }
</style>
