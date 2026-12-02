<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { closeImport, confirmImport, importing, toImportCount } from "../lib/imports.svelte";
  import { etaText, sizeText, videoLengthText } from "../lib/importSummary";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";

  // Step 1 and 2 of an import: checking the folder (with a live count), then what it will do and
  // how long it should take, for the user to confirm. Long conversions get a clear warning.
  // Files dropped on the window use the same two steps (quick drops skip the second).

  const p = $derived(importing.preview);
  const toImport = $derived(p ? toImportCount(p) : 0);
  /** Over ~10 minutes, or any re-encode on the CPU: worth a warning. */
  const long = $derived(!!p && (p.estimateSecs > 600 || (p.reencode > 0 && p.encoder === "CPU")));
  const source = $derived(importing.source);
  const nameOf = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? "";
  /** "Deadlock", or for a drop of several things "3 dropped items". */
  const sourceName = $derived(
    !source ? "" : source.kind === "folder" ? nameOf(source.folder) : source.paths.length === 1 ? nameOf(source.paths[0]) : t("importDialog.droppedItems", { count: source.paths.length }),
  );
  const copying = $derived(source?.kind === "drop" && source.copy);
</script>

{#if importing.phase === "checking"}
  <Modal title={source?.kind === "drop" ? t("importDialog.checkingFiles") : t("importDialog.checkingFolder")} onclose={closeImport}>
    <p class="lead">
      {t("importDialog.lookingBefore")} <strong>{sourceName}</strong> {t("importDialog.lookingAfter")}
    </p>
    <div class="progress" class:indeterminate={importing.found === 0} style:--value={importing.found > 0 ? importing.checked / importing.found : undefined}>
      <div></div>
    </div>
    <p class="muted count">
      {importing.found > 0 ? t("importDialog.checked", { checked: importing.checked, found: importing.found }) : t("importDialog.finding")}
    </p>
    {#snippet footer()}
      <button class="btn" onclick={closeImport}>{t("common.cancel")}</button>
    {/snippet}
  </Modal>
{:else if importing.phase === "confirm" && p && !importing.autoStart}
  <Modal title={copying ? t("importDialog.copyTitle", { count: toImport }) : t("importDialog.importTitle", { count: toImport })} onclose={closeImport} width="32rem">
    <p class="lead">{t("importDialog.found", { count: p.files })} <strong title={p.folder}>{sourceName}</strong>:</p>
    <ul class="breakdown">
      {#if p.inPlace > 0}
        <li><Icon name="check" size={16} /><span><b>{p.inPlace}</b> {t("importDialog.inPlace")} <em>({t("importDialog.inPlaceNote")})</em></span></li>
      {/if}
      {#if p.copied > 0}
        <li><Icon name="folder" size={16} /><span><b>{p.copied}</b> {t("importDialog.copied")}</span></li>
      {/if}
      {#if p.remux > 0}
        <li><Icon name="folder" size={16} /><span><b>{p.remux}</b> {t("importDialog.remux")} <em>({t("importDialog.remuxNote")})</em></span></li>
      {/if}
      {#if p.reencode > 0}
        <li class="slow">
          <Icon name="film" size={16} />
          <span>
            <b>{p.reencode}</b> {t("importDialog.reencode")}
            <em>({p.encoder ? t("importDialog.videoOn", { length: videoLengthText(p.reencodeVideoMs), encoder: p.encoder }) : t("importDialog.video", { length: videoLengthText(p.reencodeVideoMs) })})</em>
          </span>
        </li>
      {/if}
      {#if p.alreadyThere > 0}
        <li class="muted"><Icon name="check" size={16} /><span><b>{p.alreadyThere}</b> {t("importDialog.alreadyThere")} <em>({t("importDialog.skipped")})</em></span></li>
      {/if}
      {#if p.unsupported > 0}
        <li class="muted"><Icon name="close" size={16} /><span><b>{p.unsupported}</b> {t("importDialog.unsupported")} <em>({t("importDialog.unsupportedNote")})</em></span></li>
      {/if}
    </ul>

    <div class="estimate">
      <div><span class="muted">{t("importDialog.eta")}</span><strong>{etaText(p.estimateSecs)}</strong></div>
      {#if p.copyBytes > 0}
        <div><span class="muted">{t("importDialog.space")}</span><strong>{t("importDialog.about", { size: sizeText(p.copyBytes) })}</strong></div>
      {/if}
    </div>

    {#if p.noEncoder}
      <p class="warn">
        <Icon name="alert" size={16} />
        <span>{t("importDialog.noEncoder", { count: p.reencode })}</span>
      </p>
    {:else if long}
      <p class="warn">
        <Icon name="alert" size={16} />
        <span>
          <strong>{t("importDialog.longTitle")}</strong>
          {p.encoder === "CPU" ? t("importDialog.longCpu") : t("importDialog.longGpu")}
          {t("importDialog.longBefore")} <em>{t("importDialog.stop")}</em> {t("importDialog.longAfter")}
        </span>
      </p>
    {/if}
    {#if p.copyBytes > 0}
      <p class="muted small">
        {t("importDialog.copiesGo")} <span class="path" title={p.copiesDir}>{p.copiesDir}</span>. {copying ? t("importDialog.originalsDelete") : t("importDialog.originals")}
      </p>
    {:else}
      <p class="muted small">{t("importDialog.originalsMoved")}</p>
    {/if}

    {#snippet footer()}
      <button class="btn" onclick={closeImport}>{t("common.cancel")}</button>
      <button class="btn btn-primary" onclick={confirmImport}>
        {long ? t("importDialog.startAnyway") : copying ? t("common.copy") : t("importDialog.import")}
      </button>
    {/snippet}
  </Modal>
{/if}

<style>
  .lead {
    margin: 0 0 0.9rem;
  }

  .count {
    margin: 0.6rem 0 0;
    font-size: 0.86rem;
    font-variant-numeric: tabular-nums;
  }

  .muted {
    color: var(--text-muted);
  }

  .small {
    margin: 0.8rem 0 0;
    font-size: 0.82rem;
  }

  .breakdown {
    display: grid;
    gap: 0.45rem;
    margin: 0 0 1rem;
    padding: 0;
    list-style: none;
  }

  .breakdown li {
    display: flex;
    align-items: flex-start;
    gap: 0.55rem;
    line-height: 1.35;
  }

  .breakdown li :global(svg) {
    flex: none;
    margin-top: 0.1rem;
    color: var(--accent-text);
  }

  .breakdown li.slow :global(svg) {
    color: var(--warning);
  }

  .breakdown li.muted :global(svg) {
    color: var(--text-muted);
  }

  .breakdown em {
    color: var(--text-muted);
    font-style: normal;
  }

  .estimate {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
  }

  .estimate div {
    display: grid;
    flex: 1 1 10rem;
    gap: 0.15rem;
    padding: 0.65rem 0.8rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface-2, rgba(255, 255, 255, 0.03));
  }

  .estimate .muted {
    font-size: 0.78rem;
  }

  .estimate strong {
    font-size: 1.05rem;
  }

  .warn {
    display: flex;
    gap: 0.55rem;
    margin: 0.9rem 0 0;
    padding: 0.7rem 0.8rem;
    border: 1px solid rgba(255, 181, 71, 0.35);
    border-radius: var(--radius);
    background: var(--warning-soft);
    font-size: 0.88rem;
    line-height: 1.4;
  }

  .warn :global(svg) {
    flex: none;
    margin-top: 0.1rem;
    color: var(--warning);
  }

  .warn em {
    font-style: normal;
    font-weight: 650;
  }

  .path {
    font-family: var(--font-mono, ui-monospace, monospace);
    word-break: break-all;
  }
</style>
