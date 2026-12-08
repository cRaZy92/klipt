<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { untrack } from "svelte";
  import { api, errorCode, errorMessage, type Gif } from "../lib/api";
  import { formatSize, relativeDate } from "../lib/format";
  import { stickyTop } from "../lib/stickyTop";
  import { toast } from "../lib/toasts.svelte";
  import Icon from "../components/Icon.svelte";
  import Modal from "../components/Modal.svelte";

  // Your GIFs on the server, made with the editor's GIF button: copy a link to paste into Discord
  // (it shows only the GIF there, and its ☆ keeps it in your GIF favourites), or delete one.

  let {
    active = true,
    onunauthorized,
  }: {
    /** This is the screen shown (it's kept alive, hidden, while another one is). */
    active?: boolean;
    onunauthorized: () => void;
  } = $props();

  let gifs = $state<Gif[]>([]);
  let loaded = $state(false);
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let now = $state(Date.now());
  /** The GIF "Delete GIF?" asks about. */
  let deleting = $state<Gif | null>(null);
  let removing = $state(false);

  async function load() {
    loading = true;
    loadError = null;
    try {
      gifs = await api.listGifs();
      now = Date.now();
      loaded = true;
    } catch (e) {
      if (errorCode(e) === "unauthorized") onunauthorized();
      loadError = errorMessage(e);
    } finally {
      loading = false;
    }
  }

  // Loaded each time the screen is shown (the editor adds GIFs meanwhile).
  $effect(() => {
    if (!active) return;
    untrack(() => void load());
  });

  async function copy(gif: Gif) {
    try {
      await api.copyText(gif.url);
      toast(t("common.linkCopied"), "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  async function remove() {
    if (!deleting) return;
    const gif = deleting;
    removing = true;
    try {
      await api.deleteGif(gif.id);
      gifs = gifs.filter((g) => g.id !== gif.id);
      deleting = null;
    } catch (e) {
      if (errorCode(e) === "unauthorized") onunauthorized();
      else toast(errorMessage(e), "error");
    } finally {
      removing = false;
    }
  }
</script>

<section class="page">
  <div class="page-top" use:stickyTop>
    <header class="page-head">
      <div>
        <h1>{t("nav.gifs")}</h1>
        <p class="subtitle">{t("gifs.subtitle")}</p>
      </div>
      <div class="page-tools">
        <button class="btn" onclick={load} disabled={loading}>
          <span class:spinning={loading}><Icon name="retry" size={16} /></span> {t("common.refresh")}
        </button>
      </div>
    </header>
  </div>

  {#if loadError && !loaded}
    <div class="empty">
      <div class="empty-icon error"><Icon name="alert" size={28} /></div>
      <p>{t("gifs.listFailed", { reason: loadError })}</p>
      <button class="btn" onclick={load}><Icon name="retry" size={16} /> {t("common.tryAgain")}</button>
    </div>
  {:else if !loaded}
    <p class="muted loading"><span class="spinner" aria-hidden="true"></span> {t("gifs.loading")}</p>
  {:else if gifs.length === 0}
    <div class="empty">
      <div class="empty-icon"><Icon name="gif" size={28} /></div>
      <h2>{t("gifs.none")}</h2>
      <p>{t("gifs.noneHelp")}</p>
    </div>
  {:else}
    <div class="gif-grid">
      {#each gifs as gif, i (gif.id)}
        <article class="gif-card rise" style:--i={i}>
          <button class="picture" onclick={() => copy(gif)} title={t("gifs.clickToCopy")}>
            <img src={gif.url} alt={gif.title} loading="lazy" decoding="async" />
            <span class="copy-hint"><Icon name="link" size={15} /> {t("common.copyLink")}</span>
          </button>
          <div class="gif-info">
            <span class="gif-title" title={gif.title}>{gif.title}</span>
            <button class="btn btn-ghost btn-icon btn-sm" onclick={() => (deleting = gif)} aria-label={t("common.delete")} title={t("common.delete")}>
              <Icon name="trash" size={15} />
            </button>
          </div>
          <span class="gif-meta">{relativeDate(new Date(gif.createdAt), now)} · {formatSize(gif.sizeBytes)}</span>
        </article>
      {/each}
    </div>
  {/if}
</section>

{#if deleting}
  {@const gif = deleting}
  <Modal title={t("gifs.deleteTitle")} onclose={() => (deleting = null)}>
    <p>{t("gifs.deleteBody", { title: gif.title })}</p>
    {#snippet footer()}
      <button class="btn" onclick={() => (deleting = null)} disabled={removing}>{t("common.cancel")}</button>
      <button class="btn btn-danger" onclick={remove} disabled={removing}>
        {#if removing}<span class="spinner"></span>{:else}<Icon name="trash" size={16} />{/if}
        {t("common.delete")}
      </button>
    {/snippet}
  </Modal>
{/if}

<style>
  .spinning {
    display: inline-flex;
    animation: spin 0.9s linear infinite;
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  .muted {
    color: var(--text-muted);
  }

  .loading {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 2rem 0;
  }

  .gif-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: 1.4rem 1.1rem;
    padding-top: 0.6rem;
  }

  .gif-card {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    min-width: 0;
  }

  .picture {
    position: relative;
    display: block;
    aspect-ratio: 16 / 9;
    margin-bottom: 0.35rem;
    padding: 0;
    border: 0;
    border-radius: var(--radius);
    background: var(--surface-2);
    overflow: hidden;
    cursor: pointer;
    transition: transform 0.18s var(--ease-out), box-shadow 0.18s;
  }

  .picture img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }

  .picture:hover,
  .picture:focus-visible {
    transform: translateY(-2px);
    box-shadow: 0 0 0 2px var(--accent);
  }

  .copy-hint {
    position: absolute;
    right: 8px;
    bottom: 8px;
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 3px 9px;
    border-radius: 6px;
    background: rgba(0, 0, 0, 0.72);
    color: #fff;
    font-size: 0.78rem;
    font-weight: 650;
    opacity: 0;
    transition: opacity 0.15s;
  }

  .picture:hover .copy-hint,
  .picture:focus-visible .copy-hint {
    opacity: 1;
  }

  .gif-info {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.4rem;
    min-width: 0;
  }

  .gif-title {
    font-weight: 650;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .gif-meta {
    color: var(--text-muted);
    font-size: 0.82rem;
  }
</style>
