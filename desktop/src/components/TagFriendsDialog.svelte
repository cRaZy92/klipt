<script lang="ts">
  import { api, errorMessage, nameOf, type FeedClip, type Person } from "../lib/api";
  import { toast } from "../lib/toasts.svelte";
  import Avatar from "./Avatar.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  // Who is in your uploaded clip: the website's "with …" tags, changed after the upload.
  let { clip, onclose, onsaved }: { clip: FeedClip; onclose: () => void; onsaved: (clip: FeedClip) => void } = $props();

  let friends = $state<Person[] | null>(null);
  let loadError = $state<string | null>(null);
  // svelte-ignore state_referenced_locally
  let tagged = $state<string[]>([...(clip.tagged ?? [])]);
  let saving = $state(false);

  $effect(() => {
    api
      .listUsers()
      .then((list) => (friends = list))
      .catch((e) => (loadError = errorMessage(e)));
  });

  function toggle(name: string) {
    tagged = tagged.includes(name) ? tagged.filter((n) => n !== name) : [...tagged, name];
  }

  async function save() {
    saving = true;
    try {
      onsaved(await api.setUploadTags(clip.id, tagged));
      toast(tagged.length ? "Tags saved" : "Nobody is tagged now", "success");
      onclose();
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      saving = false;
    }
  }
</script>

<Modal title="Who's in this clip?" {onclose}>
  <p class="muted intro">Tagged friends see it on their profile too.</p>
  {#if loadError}
    <p class="error">{loadError}</p>
  {:else if friends === null}
    <p class="muted"><span class="spinner"></span> Loading your friends…</p>
  {:else if friends.length === 0}
    <p class="muted">Add friends first: only friends can be tagged.</p>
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
  {#snippet footer()}
    <button class="btn" onclick={onclose}>Cancel</button>
    <button class="btn btn-primary" onclick={save} disabled={saving || friends === null}>Save</button>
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

  .friend.on {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent-text);
  }

  .error {
    color: var(--danger);
  }
</style>
