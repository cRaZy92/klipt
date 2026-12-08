<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { api, errorMessage, type Label, type LabelColor } from "../lib/api";
  import { LABEL_COLORS, MAX_LABEL_NAME } from "@klipt/shared";
  import { labelColor, labels, loadLabels } from "../lib/labels.svelte";
  import { toast } from "../lib/toasts.svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  /**
   * Puts labels on one or more clips, and makes, renames, recolours or deletes them. A check
   * shows whether all, some or none of the clips have a label; clicking it adds it to all of
   * them, or takes it off when they all have it.
   */
  let {
    stateOf,
    ontoggle,
    ondeleted,
    onclose,
  }: {
    stateOf: (id: string) => "all" | "some" | "none";
    ontoggle: (id: string, on: boolean) => void;
    /** A label was deleted: it's off every clip now. */
    ondeleted?: (id: string) => void;
    onclose: () => void;
  } = $props();

  let newName = $state("");
  let newColor = $state<LabelColor>(nextColor());
  let editing = $state<{ id: string; name: string; color: LabelColor; confirmDelete: boolean } | null>(null);
  let busy = $state(false);

  /** The first colour no label has yet, so new labels look different by default. */
  function nextColor(): LabelColor {
    return LABEL_COLORS.find((c) => !labels.list.some((l) => l.color === c)) ?? LABEL_COLORS[labels.list.length % LABEL_COLORS.length];
  }

  const taken = (name: string, except?: string) =>
    labels.list.some((l) => l.id !== except && l.name.toLowerCase() === name.trim().toLowerCase());
  const newTaken = $derived(taken(newName));
  const editTaken = $derived(editing ? taken(editing.name, editing.id) : false);

  async function save(label: Label): Promise<Label | null> {
    busy = true;
    try {
      const saved = await api.saveLabel(label);
      await loadLabels();
      return saved;
    } catch (e) {
      toast(`${t("labels.saveFailed")}: ${errorMessage(e)}`, "error");
      return null;
    } finally {
      busy = false;
    }
  }

  async function create(e: Event) {
    e.preventDefault();
    const name = newName.trim();
    if (!name || newTaken || busy) return;
    const saved = await save({ id: "", name, color: newColor });
    if (!saved) return;
    newName = "";
    newColor = nextColor();
    ontoggle(saved.id, true);
  }

  async function finishEdit() {
    if (!editing || busy) return;
    const name = editing.name.trim();
    const before = labels.list.find((l) => l.id === editing!.id);
    if (name && !editTaken && before && (before.name !== name || before.color !== editing.color)) {
      if (!(await save({ id: editing.id, name, color: editing.color }))) return;
    }
    editing = null;
  }

  async function remove() {
    if (!editing || busy) return;
    const id = editing.id;
    busy = true;
    try {
      await api.deleteLabel(id);
      await loadLabels();
      editing = null;
      ondeleted?.(id);
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      busy = false;
    }
  }

  function editKeys(e: KeyboardEvent) {
    if (e.key === "Enter") {
      e.preventDefault();
      void finishEdit();
    } else if (e.key === "Escape") {
      // Closes the editing row, not the dialog.
      e.stopPropagation();
      editing = null;
    }
  }

  function focusNow(node: HTMLInputElement) {
    queueMicrotask(() => node.focus());
  }
</script>

{#snippet swatches(current: LabelColor, pick: (c: LabelColor) => void)}
  <div class="swatches" role="radiogroup" aria-label={t("labels.title")}>
    {#each LABEL_COLORS as c (c)}
      <button
        type="button"
        class="swatch"
        class:on={current === c}
        role="radio"
        aria-checked={current === c}
        aria-label={t(`labels.color.${c}` as const)}
        title={t(`labels.color.${c}` as const)}
        style:--c={labelColor(c)}
        onclick={() => pick(c)}
      ></button>
    {/each}
  </div>
{/snippet}

<Modal title={t("labels.title")} {onclose} width="24rem">
  {#if labels.list.length === 0}
    <p class="none-yet">{t("labels.empty")}</p>
  {:else}
    <ul class="list">
      {#each labels.list as label (label.id)}
        {@const state = stateOf(label.id)}
        {#if editing?.id === label.id}
          <li class="editing">
            <input
              class="input"
              bind:value={editing.name}
              maxlength={MAX_LABEL_NAME}
              aria-label={t("labels.edit")}
              aria-invalid={editTaken}
              onkeydown={editKeys}
              use:focusNow
            />
            {#if editTaken}<p class="error">{t("labels.taken")}</p>{/if}
            {@render swatches(editing.color, (c) => editing && (editing.color = c))}
            {#if editing.confirmDelete}
              <div class="row confirm">
                <span>{t("labels.deleteConfirm", { name: label.name })}</span>
                <button class="btn btn-sm" onclick={() => editing && (editing.confirmDelete = false)}>{t("common.cancel")}</button>
                <button class="btn btn-sm btn-danger" onclick={remove} disabled={busy}>{t("labels.delete")}</button>
              </div>
            {:else}
              <div class="row">
                <button class="btn btn-sm btn-ghost danger" onclick={() => editing && (editing.confirmDelete = true)}>
                  <Icon name="trash" size={15} /> {t("labels.delete")}
                </button>
                <button class="btn btn-sm" onclick={finishEdit} disabled={busy || editTaken || !editing.name.trim()}>{t("labels.save")}</button>
              </div>
            {/if}
          </li>
        {:else}
          <li>
            <button
              class="pick"
              role="checkbox"
              aria-checked={state === "all" ? "true" : state === "some" ? "mixed" : "false"}
              onclick={() => ontoggle(label.id, state !== "all")}
            >
              <span class="box" class:on={state !== "none"} style:--c={labelColor(label.color)}>
                {#if state === "all"}<Icon name="check" size={13} />{:else if state === "some"}<Icon name="minus" size={13} />{/if}
              </span>
              <span class="name">{label.name}</span>
            </button>
            <button
              class="btn btn-sm btn-ghost btn-icon"
              aria-label={t("labels.edit")}
              title={t("labels.edit")}
              onclick={() => (editing = { id: label.id, name: label.name, color: label.color, confirmDelete: false })}
            >
              <Icon name="pencil" size={15} />
            </button>
          </li>
        {/if}
      {/each}
    </ul>
  {/if}

  <form class="new" onsubmit={create}>
    <div class="row">
      <span class="dot" style:--c={labelColor(newColor)}></span>
      <input
        class="input"
        bind:value={newName}
        maxlength={MAX_LABEL_NAME}
        placeholder={t("labels.namePlaceholder")}
        aria-label={t("labels.namePlaceholder")}
        aria-invalid={newTaken}
      />
      <button class="btn btn-sm" type="submit" disabled={busy || newTaken || !newName.trim()}>
        <Icon name="plus" size={15} /> {t("labels.add")}
      </button>
    </div>
    {#if newTaken}<p class="error">{t("labels.taken")}</p>{/if}
    {#if newName.trim()}
      {@render swatches(newColor, (c) => (newColor = c))}
    {/if}
  </form>

  {#snippet footer()}
    <button class="btn btn-primary" onclick={onclose}>{t("labels.done")}</button>
  {/snippet}
</Modal>

<style>
  .none-yet {
    margin: 0 0 0.75rem;
    color: var(--text-muted);
  }

  .list {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    margin: 0 0 0.75rem;
    padding: 0;
    list-style: none;
  }

  .list li {
    display: flex;
    align-items: center;
    gap: 0.25rem;
  }

  .list li.editing {
    flex-direction: column;
    align-items: stretch;
    gap: 0.5rem;
    padding: 0.6rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
  }

  .pick {
    display: flex;
    flex: 1;
    align-items: center;
    gap: 0.65rem;
    min-width: 0;
    padding: 0.45rem 0.5rem;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .pick:hover {
    background: var(--surface-2);
  }

  .box {
    display: grid;
    flex-shrink: 0;
    place-items: center;
    width: 1.2rem;
    height: 1.2rem;
    border: 2px solid var(--c);
    border-radius: 6px;
    color: var(--bg);
  }

  .box.on {
    background: var(--c);
  }

  .name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .row .input {
    flex: 1;
    min-width: 0;
  }

  .editing .row {
    justify-content: space-between;
  }

  .confirm span {
    flex: 1;
    font-size: 0.88rem;
  }

  .danger {
    color: var(--danger-text);
  }

  .new {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding-top: 0.75rem;
    border-top: 1px solid var(--border);
  }

  .dot {
    flex-shrink: 0;
    width: 0.8rem;
    height: 0.8rem;
    border-radius: 50%;
    background: var(--c);
  }

  .swatches {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
  }

  .swatch {
    width: 1.5rem;
    height: 1.5rem;
    padding: 0;
    border: 2px solid transparent;
    border-radius: 50%;
    background: var(--c);
    box-shadow: inset 0 0 0 2px var(--surface);
    cursor: pointer;
  }

  .swatch.on {
    border-color: var(--text);
  }

  .error {
    margin: 0;
    color: var(--danger-text);
    font-size: 0.85rem;
  }
</style>
