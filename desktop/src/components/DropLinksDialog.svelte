<script lang="ts">
  import { onMount } from "svelte";
  import Modal from "./Modal.svelte";
  import Icon from "./Icon.svelte";
  import { t } from "../lib/i18n.svelte";
  import { api, errorCode, errorMessage, type DropLink, type DropLinkClip } from "../lib/api";
  import { toast } from "../lib/toasts.svelte";
  import { dropLinkLabel } from "../lib/dropLinks";
  import { formatSize } from "../lib/format";

  let { onclose }: { onclose: () => void } = $props();

  let links = $state<DropLink[] | null>(null);
  let kind = $state<"single" | "multi">("single");
  let maxClips = $state(5);
  let note = $state("");
  let creating = $state(false);
  let busy = $state<Set<string>>(new Set());
  /** A visitor clip being renamed, and its new name. */
  let renaming = $state<{ id: string; title: string } | null>(null);
  /** A destructive action waiting for "yes". */
  let confirming = $state<{ title: string; body: string; label: string; run: () => Promise<void> } | null>(null);

  function failed(e: unknown) {
    toast(errorCode(e) === "too_many_drop_links" ? t("drops.tooMany") : errorMessage(e), "error");
  }

  async function load() {
    try {
      links = await api.listDropLinks();
    } catch (e) {
      links = [];
      failed(e);
    }
  }
  onMount(load);

  async function withBusy(id: string, work: () => Promise<void>) {
    busy = new Set([...busy, id]);
    try {
      await work();
    } catch (e) {
      failed(e);
    } finally {
      busy = new Set([...busy].filter((b) => b !== id));
    }
  }

  async function create(e: SubmitEvent) {
    e.preventDefault();
    creating = true;
    try {
      const made = await api.createDropLink(kind, kind === "multi" ? Math.min(10, Math.max(2, Math.round(maxClips))) : null, note.trim() || null);
      await api.copyText(made.url);
      toast(t("drops.created"), "success");
      note = "";
      await load();
    } catch (e) {
      failed(e);
    } finally {
      creating = false;
    }
  }

  function copy(url: string) {
    api.copyText(url).then(() => toast(t("common.linkCopied"), "success"), failed);
  }

  function turnOff(link: DropLink) {
    confirming = {
      title: t("drops.turnOffTitle"),
      body: t("drops.turnOffBody"),
      label: t("drops.turnOff"),
      run: () =>
        withBusy(link.id, async () => {
          await api.turnOffDropLink(link.id);
          toast(t("drops.turnedOff"), "success");
          await load();
        }),
    };
  }

  async function saveRename() {
    const r = renaming;
    if (!r || !r.title.trim()) return;
    renaming = null;
    await withBusy(r.id, async () => {
      await api.updateUpload(r.id, { title: r.title.trim() });
      await load();
    });
  }

  function remove(c: DropLinkClip) {
    confirming = {
      title: t("drops.deleteClipTitle", { title: c.title }),
      body: t("drops.deleteClipBody"),
      label: t("common.delete"),
      run: () =>
        withBusy(c.id, async () => {
          await api.deleteUpload(c.id);
          await load();
        }),
    };
  }

  async function confirmed() {
    const c = confirming;
    confirming = null;
    await c?.run();
  }

  const until = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
</script>

<Modal title={t("drops.title")} {onclose} width="36rem">
  <p class="muted lead">{t("drops.lead")}</p>

  <form class="new" onsubmit={create}>
    <h3>{t("drops.new")}</h3>
    <label class="radio">
      <input type="radio" bind:group={kind} value="single" />
      <span>{t("drops.kind.single")}</span>
    </label>
    <label class="radio">
      <input type="radio" bind:group={kind} value="multi" />
      <span>
        {t("drops.kind.multiBefore")}
        <input class="input tiny" type="number" min="2" max="10" bind:value={maxClips} aria-label={t("drops.howMany")} onfocus={() => (kind = "multi")} />
        {t("drops.kind.multiAfter")}
      </span>
    </label>
    <label class="field">
      <span>{t("drops.note")}</span>
      <input class="input" type="text" maxlength="60" bind:value={note} placeholder={t("drops.notePlaceholder")} />
    </label>
    <div class="row-end">
      <button class="btn btn-primary" type="submit" disabled={creating}>
        <Icon name="link" size={16} /> {t("drops.create")}
      </button>
    </div>
  </form>

  {#if links === null}
    <p class="muted">…</p>
  {:else if links.length === 0}
    <p class="muted">{t("drops.empty")}</p>
  {:else}
    <ul class="links">
      {#each links as link (link.id)}
        <li class:dim={link.state !== "open"} class:busy={busy.has(link.id)}>
          <div class="head">
            <div class="main">
              <strong>{link.note ?? t("drops.untitled")}</strong>
              <span class="meta">
                {dropLinkLabel(link)}{#if link.state === "open"} · {t("drops.until", { when: until(link.expiresAt) })}{/if}
              </span>
            </div>
            {#if link.state === "open"}
              <button class="btn btn-sm" onclick={() => copy(link.url)}>{t("common.copyLink")}</button>
              <button class="btn btn-sm btn-ghost" onclick={() => turnOff(link)}>{t("drops.turnOff")}</button>
            {/if}
          </div>
          {#if link.clips.length > 0}
            <ul class="clips">
              {#each link.clips as c (c.id)}
                <li class:busy={busy.has(c.id)}>
                  <img src={c.thumbnailUrl} alt="" loading="lazy" />
                  {#if renaming?.id === c.id}
                    <!-- svelte-ignore a11y_autofocus -->
                    <input
                      class="input"
                      maxlength="100"
                      bind:value={renaming.title}
                      autofocus
                      onkeydown={(e) => {
                        if (e.key === "Enter") void saveRename();
                        if (e.key === "Escape") {
                          // Stops the renaming, not the whole dialog.
                          e.preventDefault();
                          renaming = null;
                        }
                      }}
                      onblur={saveRename}
                    />
                  {:else}
                    <span class="title" title={c.title}>{c.title}</span>
                  {/if}
                  <span class="muted size">{formatSize(c.sizeBytes)}</span>
                  <button class="btn btn-sm btn-ghost" onclick={() => copy(c.shareUrl)}>{t("common.copyLink")}</button>
                  <button class="btn btn-sm btn-ghost" onclick={() => (renaming = { id: c.id, title: c.title })}>{t("drops.renameClip")}</button>
                  <button class="btn btn-sm btn-ghost btn-danger" onclick={() => remove(c)}>{t("common.delete")}</button>
                </li>
              {/each}
            </ul>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</Modal>

{#if confirming}
  {@const c = confirming}
  <Modal title={c.title} onclose={() => (confirming = null)}>
    <p class="muted">{c.body}</p>
    {#snippet footer()}
      <button class="btn" onclick={() => (confirming = null)}>{t("common.cancel")}</button>
      <button class="btn btn-danger" onclick={confirmed}>{c.label}</button>
    {/snippet}
  </Modal>
{/if}

<style>
  .lead {
    margin: 0 0 1rem;
  }
  .new {
    display: grid;
    gap: 0.6rem;
    padding: 0.9rem 1rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-2);
  }
  h3 {
    margin: 0;
    font-size: 0.95rem;
  }
  .radio {
    display: flex;
    align-items: center;
    gap: 0.6rem;
  }
  .radio input[type="radio"] {
    accent-color: var(--accent);
  }
  .input.tiny {
    width: 4rem;
    display: inline-block;
    margin: 0 0.3rem;
  }
  .field {
    display: grid;
    gap: 0.3rem;
  }
  .row-end {
    display: flex;
    justify-content: flex-end;
  }
  .links {
    list-style: none;
    padding: 0;
    margin: 1rem 0 0;
    display: grid;
    gap: 0.6rem;
  }
  .links > li {
    border-top: 1px solid var(--border);
    padding-top: 0.6rem;
  }
  .links > li.dim .head {
    opacity: 0.7;
  }
  .busy {
    opacity: 0.5;
    pointer-events: none;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .head .main {
    display: grid;
    flex: 1;
    min-width: 0;
  }
  .meta {
    color: var(--text-muted);
    font-size: 0.85rem;
  }
  .clips {
    list-style: none;
    padding: 0;
    margin: 0.5rem 0 0;
    display: grid;
    gap: 0.4rem;
  }
  .clips li {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .clips img {
    width: 80px;
    height: 45px;
    object-fit: cover;
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    flex: none;
  }
  .clips .title {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .clips .input {
    flex: 1;
  }
  .size {
    font-size: 0.85rem;
  }
</style>
