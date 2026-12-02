<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { api, errorMessage, type AlbumSummary } from "../lib/api";
  import { toast } from "../lib/toasts.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  let {
    clipIds,
    skipped = 0,
    onclose,
  }: {
    /** The server clips to put in an album (uploaded ones). */
    clipIds: string[];
    /** Picked clips left out because they aren't uploaded. */
    skipped?: number;
    onclose: () => void;
  } = $props();

  /** One clip: a check box per album (in it or not). Several: an Add button per album. */
  const single = $derived(clipIds.length === 1);
  let albums = $state<AlbumSummary[] | null>(null);
  let loadError = $state<string | null>(null);
  /** Album ids a change is being sent for. */
  let busy = $state<Set<string>>(new Set());
  let title = $state("");
  let creating = $state(false);

  async function load() {
    loadError = null;
    try {
      albums = await api.listAlbums(single ? clipIds[0] : undefined);
    } catch (e) {
      loadError = errorMessage(e);
    }
  }
  $effect(() => {
    void load();
  });

  const clipsLabel = (n: number) => t("common.clipCount", { count: n });

  async function run(album: AlbumSummary, work: () => Promise<void>) {
    busy = new Set([...busy, album.id]);
    try {
      await work();
    } catch (e) {
      toast(t("albumDialog.changeFailed", { title: album.title, reason: errorMessage(e) }), "error");
    } finally {
      busy = new Set([...busy].filter((id) => id !== album.id));
    }
  }

  /** One clip: in or out of `album`. */
  function toggle(album: AlbumSummary, add: boolean) {
    void run(album, async () => {
      await api.setAlbumClip(album.id, clipIds[0], add);
      album.hasClip = add;
      album.clipCount += add ? 1 : -1;
      toast(add ? t("albumDialog.added", { title: album.title }) : t("albumDialog.removed", { title: album.title }));
    });
  }

  /** Several clips: all go into `album` (ones already in it stay where they are). */
  function addAll(album: AlbumSummary) {
    void run(album, async () => {
      for (const id of clipIds) await api.setAlbumClip(album.id, id, true);
      await load();
      toast(t("albumDialog.addedMany", { count: clipIds.length, title: album.title }));
    });
  }

  async function create(e: SubmitEvent) {
    e.preventDefault();
    const name = title.trim();
    if (!name || creating) return;
    creating = true;
    try {
      await api.createAlbum(name, clipIds);
      title = "";
      await load();
      toast(t("albumDialog.added", { title: name }));
    } catch (err) {
      toast(`${t("albums.makeFailed")}: ${errorMessage(err)}`, "error");
    } finally {
      creating = false;
    }
  }
</script>

<Modal title={single ? t("card.addToAlbum") : t("albumDialog.titleMany", { count: clipIds.length })} {onclose} width="26rem">
  {#if skipped > 0}
    <p class="muted note">
      {t("albumDialog.skipped", { count: skipped })}
    </p>
  {/if}
  {#if loadError}
    <p class="error">{t("albums.listFailed", { reason: loadError })}</p>
    <button class="btn btn-sm" onclick={load}><Icon name="retry" size={15} /> {t("common.tryAgain")}</button>
  {:else if albums === null}
    <p class="muted"><span class="spinner" aria-hidden="true"></span> {t("albums.loading")}</p>
  {:else if albums.length === 0}
    <p class="muted">{t("albumDialog.none")}</p>
  {:else}
    <ul class="albums">
      {#each albums as album (album.id)}
        <li>
          {#if single}
            <label class="row">
              <input
                type="checkbox"
                checked={!!album.hasClip}
                disabled={busy.has(album.id)}
                onchange={(e) => toggle(album, e.currentTarget.checked)}
              />
              <span class="name" title={album.title}>{album.title}</span>
              <span class="count">{clipsLabel(album.clipCount)}</span>
            </label>
          {:else}
            <div class="row">
              <span class="name" title={album.title}>{album.title}</span>
              <span class="count">{clipsLabel(album.clipCount)}</span>
              <button class="btn btn-sm" disabled={busy.has(album.id)} onclick={() => addAll(album)}>{t("albumDialog.add")}</button>
            </div>
          {/if}
          <button
            class="btn btn-sm btn-ghost btn-icon"
            aria-label={t("albumDialog.openAria", { title: album.title })}
            title={t("albumDialog.openTitle")}
            onclick={() => api.openWebsite(album.shareUrl).catch((e) => toast(errorMessage(e), "error"))}
          >
            <Icon name="external" size={15} />
          </button>
        </li>
      {/each}
    </ul>
  {/if}
  <form class="new" onsubmit={create}>
    <input class="input" bind:value={title} maxlength="100" placeholder={t("albums.new")} aria-label={t("albums.newAria")} />
    <button class="btn btn-primary" type="submit" disabled={!title.trim() || creating}>
      {single ? t("albumDialog.createAdd") : t("albumDialog.createWith", { count: clipIds.length })}
    </button>
  </form>
</Modal>

<style>
  .note {
    margin: 0 0 0.75rem;
    font-size: 0.85rem;
  }

  .albums {
    display: grid;
    gap: 0.15rem;
    max-height: 50vh;
    margin: 0 -0.5rem;
    padding: 0;
    overflow-y: auto;
    list-style: none;
  }

  .albums li {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    padding-right: 0.25rem;
    border-radius: var(--radius-sm);
  }

  .albums li:hover {
    background: var(--surface-3);
  }

  .row {
    display: flex;
    flex: 1;
    align-items: center;
    gap: 0.65rem;
    min-width: 0;
    padding: 0.55rem 0.5rem;
  }

  label.row {
    cursor: pointer;
  }

  .row input {
    flex: none;
    width: 1.05rem;
    height: 1.05rem;
    accent-color: var(--accent);
  }

  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .count {
    flex: none;
    color: var(--text-faint);
    font-size: 0.82rem;
  }

  .new {
    display: flex;
    gap: 0.5rem;
    margin-top: 1rem;
    padding-top: 1rem;
    border-top: 1px solid var(--border);
  }

  .new .input {
    flex: 1;
    min-width: 0;
  }

  .error {
    color: var(--danger-text);
  }
</style>
