<script lang="ts">
  import { locale, t, tOr } from "../lib/i18n.svelte";
  import type { ChangelogEntry } from "../lib/changelog";
  import Modal from "./Modal.svelte";

  // Patch notes: after an update (the versions since the last one seen) or every version
  // (Settings → About → What's new).
  let { entries, title, onclose }: { entries: ChangelogEntry[]; title?: string; onclose: () => void } = $props();

  function day(date: string | null): string {
    if (!date) return "";
    return new Date(`${date}T12:00:00`).toLocaleDateString(locale(), { day: "numeric", month: "long", year: "numeric" });
  }
</script>

<Modal title={title ?? (entries.length === 1 ? t("whatsNew.inVersion", { version: entries[0]!.version }) : t("whatsNew.inKlipt"))} {onclose} width="32rem">
  <div class="notes">
    {#each entries as entry (entry.version)}
      <section>
        {#if entries.length > 1 || title}
          <h3>{entry.version} <span class="muted">{day(entry.date)}</span></h3>
        {/if}
        {#each entry.groups as group (group.title)}
          {#if group.title}<h4>{tOr(`whatsNew.group.${group.title.toLowerCase()}`, group.title)}</h4>{/if}
          <ul>
            {#each group.items as item (item)}
              <li>{item}</li>
            {/each}
          </ul>
        {/each}
      </section>
    {/each}
  </div>
  {#snippet footer()}
    <button class="btn btn-primary" onclick={onclose}>{t("whatsNew.gotIt")}</button>
  {/snippet}
</Modal>

<style>
  .notes {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    max-height: min(60vh, 32rem);
    overflow-y: auto;
  }

  h3 {
    margin: 0 0 0.25rem;
    font-size: 1.05rem;
  }

  h3 .muted {
    margin-left: 0.4rem;
    font-size: 0.85rem;
    font-weight: 500;
  }

  h4 {
    margin: 0.6rem 0 0.3rem;
    color: var(--text-muted);
    font-size: 0.78rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  ul {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    margin: 0;
    padding-left: 1.1rem;
  }

  li {
    line-height: 1.45;
  }
</style>
