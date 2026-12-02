<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { removalChoices, type RemoveWhere } from "../lib/removal";
  import Modal from "./Modal.svelte";

  // "Delete clip?" for one clip or several (My clips' selection, the editor): from the library
  // only, also the files on this PC, or also the uploads. The caller does the deleting.
  let {
    local,
    online = [],
    busy = false,
    onconfirm,
    onclose,
  }: {
    /** Clips in the library on this PC. */
    local: { title: string; fileMissing: boolean; uploaded: boolean }[];
    /** Uploads that aren't on this PC (only "Delete everywhere" touches them). */
    online?: { title: string }[];
    /** Deleting: the buttons wait. */
    busy?: boolean;
    onconfirm: (where: RemoveWhere) => void;
    onclose: () => void;
  } = $props();

  const total = $derived(local.length + online.length);
  const one = $derived(total === 1);
  const choices = $derived(removalChoices({ local, onlineOnly: online.length }));
  // Picked once, when the dialog opens.
  // svelte-ignore state_referenced_locally
  let where = $state<RemoveWhere>(choices.initial);
</script>

<Modal title={one ? t("delete.titleOne") : t("delete.titleMany", { count: total })} {onclose}>
  {#if one}
    <p><strong>{local[0]?.title ?? online[0]?.title}</strong></p>
  {:else if online.length > 0 && local.length > 0}
    <p class="muted">{t("delete.split", { local: local.length, online: online.length })}</p>
  {/if}
  <div class="pick-list" role="radiogroup" aria-label={t("delete.where")}>
    {#if choices.library}
      <label class="pick">
        <input type="radio" bind:group={where} value="library" />
        <span>
          <strong>{t("delete.libraryOnly")}</strong>
          <small>
            {#if one}
              {local[0].fileMissing
                ? local[0].uploaded ? t("delete.fileGoneLink") : t("delete.fileGone")
                : local[0].uploaded ? t("delete.fileStaysLink") : t("delete.fileStays")}
            {:else}
              {t("delete.filesStay")}
            {/if}
          </small>
        </span>
      </label>
    {/if}
    {#if choices.local}
      <label class="pick">
        <input type="radio" bind:group={where} value="local" />
        <span>
          <strong>{t("delete.fromPc")}</strong>
          <small>
            {#if one}
              {local[0].uploaded ? t("delete.uploadKeeps") : t("delete.goneForGood")}
            {:else if choices.notUploaded > 0}
              {t("delete.someNotUploaded", { count: choices.notUploaded })}
            {:else}
              {t("delete.filesDeleted")}
            {/if}
          </small>
        </span>
      </label>
    {/if}
    {#if choices.everywhere}
      <label class="pick danger">
        <input type="radio" bind:group={where} value="everywhere" />
        <span>
          <strong>{choices.library ? t("delete.everywhere") : t("delete.fromServer")}</strong>
          <small>
            {choices.library ? t("delete.pcAndServer") : ""}
            {one ? t("delete.linkStops") : t("delete.linksStop")}
          </small>
        </span>
      </label>
    {/if}
  </div>
  {#if online.length > 0 && where !== "everywhere"}
    <p class="muted hint">
      {t("delete.onlyOnline", { count: online.length })}
    </p>
  {/if}
  {#snippet footer()}
    <button class="btn" onclick={onclose} disabled={busy}>{t("common.cancel")}</button>
    <button class="btn btn-danger" onclick={() => onconfirm(where)} disabled={busy}>
      {#if busy}<span class="spinner"></span>{/if}
      {where === "library" ? t("card.remove") : t("common.delete")}
    </button>
  {/snippet}
</Modal>

<style>
  .hint {
    margin-top: 0.75rem;
    font-size: 0.86rem;
  }
</style>
