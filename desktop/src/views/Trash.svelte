<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { api, errorCode, errorMessage, fileUrl, type TrashedClip, type TrashedUpload } from "../lib/api";
  import { formatDuration, formatSize } from "../lib/format";
  import type { MediaKind } from "../lib/myClips";
  import { nearEnd, REVEAL_PAGE } from "../lib/reveal";
  import { stickyTop } from "../lib/stickyTop";
  import { toast } from "../lib/toasts.svelte";
  import { daysLeft, filterTrash, forgetRow, mergeTrash, restoreRow, WARN_DAYS, type TrashPlace, type TrashRow } from "../lib/trash";
  import Icon from "../components/Icon.svelte";
  import Modal from "../components/Modal.svelte";
  import SearchInput from "../components/SearchInput.svelte";

  // Recently deleted: clips deleted on this PC and on the server in one list (a clip deleted
  // everywhere is one row). Restore brings a row back; Delete forever and Empty trash remove it.

  let { onback, onunauthorized }: { onback: () => void; onunauthorized: () => void } = $props();

  let local = $state.raw<TrashedClip[]>([]);
  let server = $state.raw<TrashedUpload[]>([]);
  let loaded = $state(false);
  let loadError = $state<string | null>(null);
  /** The server's list couldn't load (offline, logged out): the PC rows still show. */
  let serverFailed = $state(false);
  let now = $state(Date.now());
  let place = $state<TrashPlace>("all");
  let media = $state<MediaKind>("all");
  let search = $state("");
  let selected = $state(new Set<string>());
  let busy = $state(false);
  /** What "Delete forever?" asks about: some rows, or the whole filtered list (Empty trash). */
  let confirming = $state.raw<{ rows: TrashRow[]; empty: boolean } | null>(null);

  const rows = $derived(mergeTrash(local, server));
  const shown = $derived(filterTrash(rows, place, media, search));
  const picked = $derived(shown.filter((r) => selected.has(r.key)));
  /** How many rows are drawn; more as you scroll near the end (reveal.ts). */
  let revealed = $state(REVEAL_PAGE);
  $effect(() => {
    // Another filter: start again from the top's first page.
    void [place, media, search];
    revealed = REVEAL_PAGE;
  });

  let searchInput = $state<HTMLInputElement>();

  /** `/` jumps to the search field, as it says there (not while typing or in the dialog). */
  function onkeydown(e: KeyboardEvent) {
    if (confirming || e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
    if ((e.target as HTMLElement | null)?.closest("input:not([type=checkbox]), textarea, select, [contenteditable]")) return;
    e.preventDefault();
    searchInput?.focus();
    searchInput?.select();
  }

  async function load() {
    loadError = null;
    try {
      const [pc, online] = await Promise.all([
        api.localTrash(),
        api.serverTrash().catch((e) => {
          if (errorCode(e) === "unauthorized") onunauthorized();
          return undefined;
        }),
      ]);
      local = pc;
      server = online ?? [];
      serverFailed = online === undefined;
      now = Date.now();
      loaded = true;
    } catch (e) {
      loadError = errorMessage(e);
    }
  }
  void load();

  function placeLabel(row: TrashRow): string {
    return row.local && row.upload ? t("trash.where.both") : row.local ? t("trash.where.pc") : t("trash.where.server");
  }

  function thumb(row: TrashRow): string | null {
    if (row.local?.thumbPath) return fileUrl(row.local.thumbPath);
    return row.upload?.thumbnailUrl ?? null;
  }

  function toggle(row: TrashRow, ev: MouseEvent) {
    const next = new Set(selected);
    if (ev.shiftKey && selected.size > 0) {
      const keys = shown.map((r) => r.key);
      let last = keys.length - 1;
      while (last > 0 && !selected.has(keys[last])) last--;
      const here = keys.indexOf(row.key);
      for (const k of keys.slice(Math.min(last, here), Math.max(last, here) + 1)) next.add(k);
    } else if (next.has(row.key)) next.delete(row.key);
    else next.add(row.key);
    selected = next;
  }

  async function restore(list: TrashRow[]) {
    busy = true;
    let failed = 0;
    let reason = "";
    for (const row of list) {
      const out = await restoreRow(row, api);
      if (out.failed.length > 0) {
        failed++;
        reason ||= out.error ?? "";
      }
    }
    busy = false;
    selected = new Set();
    if (failed === 0) toast(list.length === 1 ? t("trash.restored") : t("trash.restoredMany", { count: list.length }), "success");
    else toast(t("trash.someFailed", { count: failed, reason }), "error");
    await load();
  }

  async function forget() {
    if (!confirming) return;
    const list = confirming.rows;
    busy = true;
    let failed = 0;
    let reason = "";
    for (const row of list) {
      const out = await forgetRow(row, api, place);
      if (out.failed.length > 0) {
        failed++;
        reason ||= out.error ?? "";
      }
    }
    busy = false;
    confirming = null;
    selected = new Set();
    if (failed > 0) toast(t("trash.someFailed", { count: failed, reason }), "error");
    await load();
  }

  /** Bytes the rows' videos take on this PC (what Delete forever frees here). */
  function pcBytes(list: TrashRow[]): number {
    if (place === "server") return 0;
    return list.reduce((n, r) => n + (r.local && !r.local.fileMissing ? r.local.sizeBytes : 0), 0);
  }

  const PLACES = $derived<{ value: TrashPlace; label: string }[]>([
    { value: "all", label: t("trash.place.all") },
    { value: "pc", label: t("trash.place.pc") },
    { value: "server", label: t("trash.place.server") },
  ]);
  const MEDIA = $derived<{ value: MediaKind; label: string }[]>([
    { value: "all", label: t("library.media.all") },
    { value: "clip", label: t("library.media.clips") },
    { value: "screenshot", label: t("library.media.screenshots") },
  ]);
</script>

<section class="page">
  <div class="page-top" use:stickyTop>
    <header class="page-head">
      <div>
        <button class="back" onclick={onback}><Icon name="back" size={16} /> {t("library.title")}</button>
        <h1>{t("trash.title")}</h1>
        <p class="subtitle">{t("trash.subtitle")}</p>
      </div>
      <div class="page-tools">
        {#if shown.length > 0}
          <button class="btn btn-danger" onclick={() => (confirming = { rows: shown, empty: true })} disabled={busy}>
            <Icon name="trash" size={16} /> {t("trash.empty")}
          </button>
        {/if}
      </div>
    </header>
    <div class="filters">
      <div class="segmented" role="group" aria-label={t("trash.whereLabel")}>
        {#each PLACES as p (p.value)}
          <button class:active={place === p.value} aria-pressed={place === p.value} onclick={() => (place = p.value)}>{p.label}</button>
        {/each}
      </div>
      <div class="segmented" role="group" aria-label={t("library.clipsOrScreenshots")}>
        {#each MEDIA as m (m.value)}
          <button class:active={media === m.value} aria-pressed={media === m.value} onclick={() => (media = m.value)}>{m.label}</button>
        {/each}
      </div>
      <SearchInput bind:value={search} bind:input={searchInput} shortcut="/" placeholder={t("library.searchPlaceholder")} label={t("library.searchLabel")} />
    </div>
    {#if serverFailed && loaded}
      <p class="notice"><Icon name="alert" size={15} /> {t("trash.serverFailed")} <button class="link" onclick={load}>{t("common.tryAgain")}</button></p>
    {/if}
    {#if picked.length > 0}
      <div class="select-bar">
        <span>{t("trash.selected", { count: picked.length })}</span>
        <button class="btn btn-sm" onclick={() => restore(picked)} disabled={busy}><Icon name="retry" size={15} /> {t("trash.restore")}</button>
        <button class="btn btn-sm btn-danger" onclick={() => (confirming = { rows: picked, empty: false })} disabled={busy}>
          {t("trash.deleteForever")}
        </button>
        <button class="btn btn-sm btn-ghost" onclick={() => (selected = new Set())}>{t("common.cancel")}</button>
      </div>
    {/if}
  </div>

  {#if loadError}
    <div class="empty">
      <div class="empty-icon error"><Icon name="alert" size={28} /></div>
      <p>{loadError}</p>
      <button class="btn" onclick={load}><Icon name="retry" size={16} /> {t("common.tryAgain")}</button>
    </div>
  {:else if !loaded}
    <p class="muted loading"><span class="spinner" aria-hidden="true"></span></p>
  {:else if shown.length === 0}
    <div class="empty">
      <div class="empty-icon"><Icon name="trash" size={28} /></div>
      <p>{search || place !== "all" || media !== "all" ? t("trash.noMatch") : t("trash.none")}</p>
    </div>
  {:else}
    <ul class="rows">
      {#each shown.slice(0, revealed) as row (row.key)}
        {@const left = daysLeft(row.purgeAtMs, now)}
        <li class="row" class:picked={selected.has(row.key)}>
          <input type="checkbox" checked={selected.has(row.key)} onclick={(ev) => toggle(row, ev)} aria-label={t("trash.select", { title: row.title })} />
          <div class="thumb">
            {#if thumb(row)}<img src={thumb(row)} alt="" loading="lazy" />{/if}
          </div>
          <div class="main">
            <strong class="title" title={row.title}>{row.title}</strong>
            <span class="meta">
              {#if row.gameName}<span>{row.gameName}</span>{/if}
              <span>{row.durationMs === null ? t("library.screenshot") : formatDuration(row.durationMs)}</span>
              <span class="where">{placeLabel(row)}</span>
              <span class:warn={left <= WARN_DAYS}>{t("trash.daysLeft", { count: left })}</span>
            </span>
          </div>
          <button class="btn btn-sm" onclick={() => restore([row])} disabled={busy}><Icon name="retry" size={15} /> {t("trash.restore")}</button>
          <button
            class="btn btn-sm btn-ghost btn-icon"
            onclick={() => (confirming = { rows: [row], empty: false })}
            disabled={busy}
            title={t("trash.deleteForever")}
            aria-label={t("trash.deleteForever")}
          >
            <Icon name="trash" size={15} />
          </button>
        </li>
      {/each}
    </ul>
    {#if revealed < shown.length}
      <div class="reveal-more" aria-hidden="true" use:nearEnd={{ key: revealed, onnear: () => (revealed += REVEAL_PAGE) }}></div>
    {/if}
  {/if}
</section>

<svelte:window {onkeydown} />

{#if confirming}
  {@const list = confirming.rows}
  {@const bytes = pcBytes(list)}
  <Modal title={list.length === 1 ? t("trash.forgetOne") : t("trash.forgetMany", { count: list.length })} onclose={() => (confirming = null)}>
    {#if list.length === 1}<p><strong>{list[0].title}</strong></p>{/if}
    {#if bytes > 0}<p class="muted">{t("trash.frees", { size: formatSize(bytes) })}</p>{/if}
    {#snippet footer()}
      <button class="btn" onclick={() => (confirming = null)} disabled={busy}>{t("common.cancel")}</button>
      <button class="btn btn-danger" onclick={forget} disabled={busy}>
        {#if busy}<span class="spinner"></span>{:else}<Icon name="trash" size={16} />{/if}
        {t("trash.deleteForever")}
      </button>
    {/snippet}
  </Modal>
{/if}

<style>
  .back {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    margin-bottom: 0.3rem;
    padding: 0;
    border: 0;
    background: none;
    color: var(--text-muted);
    font: inherit;
    font-size: 0.88rem;
    cursor: pointer;
  }

  .back:hover {
    color: var(--text);
  }

  .filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.6rem;
    padding-bottom: 0.6rem;
  }

  .notice {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    margin: 0 0 0.6rem;
    color: var(--text-muted);
    font-size: 0.88rem;
  }

  .select-bar {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding-bottom: 0.6rem;
  }

  .muted {
    color: var(--text-muted);
  }

  .loading {
    padding: 2rem 0;
  }

  .rows {
    display: grid;
    gap: 0.5rem;
    margin: 0;
    padding: 0.4rem 0 0;
    list-style: none;
  }

  .row {
    display: flex;
    align-items: center;
    gap: 0.9rem;
    padding: 0.55rem 0.7rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
    /* Rows off screen aren't drawn; until one was, it counts as tall as its thumbnail. */
    content-visibility: auto;
    contain-intrinsic-size: auto 63px;
  }

  .reveal-more {
    height: 1px;
  }

  .row.picked {
    border-color: var(--accent);
  }

  .thumb {
    flex: none;
    width: 112px;
    aspect-ratio: 16 / 9;
    border-radius: calc(var(--radius) - 4px);
    background: var(--surface-2);
    overflow: hidden;
  }

  .thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .main {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 0.2rem;
    min-width: 0;
  }

  .title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0 0.8rem;
    color: var(--text-muted);
    font-size: 0.84rem;
  }

  .where {
    color: var(--text);
  }

  .warn {
    color: var(--danger);
    font-weight: 650;
  }
</style>
