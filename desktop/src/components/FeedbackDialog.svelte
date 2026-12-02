<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { api, errorMessage, type FeedbackKind, type InfoLine } from "../lib/api";
  import { toast } from "../lib/toasts.svelte";
  import Modal from "./Modal.svelte";

  let {
    kind: initialKind = "bug",
    onclose,
  }: {
    kind?: FeedbackKind;
    onclose: () => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  let kind = $state<FeedbackKind>(initialKind);
  let message = $state("");
  // svelte-ignore state_referenced_locally
  let includeLogs = $state(initialKind === "bug");
  let sending = $state(false);
  let error = $state<string | null>(null);
  let info = $state<InfoLine[] | null>(null);
  let showInfo = $state(false);

  api.systemInfo().then((lines) => (info = lines)).catch(() => (info = []));

  function pick(next: FeedbackKind) {
    // Logs help with problems; an idea doesn't need them unless asked for.
    if (next !== kind) includeLogs = next === "bug";
    kind = next;
  }

  async function send(e: SubmitEvent) {
    e.preventDefault();
    if (!message.trim()) {
      error = kind === "bug" ? t("feedback.sayWhat") : t("feedback.sayWish");
      return;
    }
    sending = true;
    error = null;
    try {
      await api.sendFeedback(kind, message, includeLogs);
      toast(kind === "bug" ? t("feedback.problemSent") : t("feedback.ideaSent"), "success");
      onclose();
    } catch (err) {
      error = errorMessage(err);
    } finally {
      sending = false;
    }
  }
</script>

<Modal title={kind === "bug" ? t("feedback.reportProblem") : t("feedback.suggestFeature")} {onclose} width="34rem" closeOnBackdrop={false}>
  <form class="feedback" onsubmit={send} id="feedback-form">
    <div class="segmented" role="radiogroup" aria-label={t("feedback.kind")}>
      <button type="button" role="radio" aria-checked={kind === "bug"} class:on={kind === "bug"} onclick={() => pick("bug")}>
        {t("admin.problem")}
      </button>
      <button type="button" role="radio" aria-checked={kind === "idea"} class:on={kind === "idea"} onclick={() => pick("idea")}>
        {t("admin.idea")}
      </button>
    </div>
    <label class="field">
      <span>{kind === "bug" ? t("feedback.bugLabel") : t("feedback.ideaLabel")}</span>
      <!-- svelte-ignore a11y_autofocus -->
      <textarea
        class="input"
        rows="6"
        maxlength="10000"
        bind:value={message}
        autofocus
        placeholder={kind === "bug" ? t("feedback.bugPlaceholder") : t("feedback.ideaPlaceholder")}
      ></textarea>
    </label>
    <label class="check">
      <input type="checkbox" bind:checked={includeLogs} />
      <span>
        <strong>{t("feedback.includeLogs")}</strong>
        <small>
          {t("feedback.includeLogsHelp")}
          {#if info && info.length}
            <button type="button" class="link" onclick={() => (showInfo = !showInfo)}>
              {showInfo ? t("feedback.hideSent") : t("feedback.showSent")}
            </button>
          {/if}
        </small>
      </span>
    </label>
    {#if showInfo && info}
      <dl class="info">
        {#each info as line (line.label)}
          <dt>{line.label}</dt>
          <dd>{line.value}</dd>
        {/each}
        <dt>{t("feedback.log")}</dt>
        <dd>
          {t("feedback.logPart")}
          <button type="button" class="link" onclick={() => api.openLogsFolder().catch((e) => toast(errorMessage(e), "error"))}>
            {t("feedback.openFolder")}
          </button>
        </dd>
      </dl>
    {/if}
    {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  </form>
  {#snippet footer()}
    <button class="btn btn-ghost" type="button" onclick={onclose} disabled={sending}>{t("common.cancel")}</button>
    <button class="btn btn-primary" type="submit" form="feedback-form" disabled={sending}>
      {#if sending}<span class="spinner"></span> {t("feedback.sending")}{:else}{t("feedback.send")}{/if}
    </button>
  {/snippet}
</Modal>

<style>
  .feedback {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .segmented {
    display: inline-flex;
    align-self: flex-start;
    padding: 3px;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--bg-2);
  }

  .segmented button {
    padding: 0.4rem 1rem;
    border: 0;
    border-radius: 7px;
    background: none;
    color: var(--text-muted);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }

  .segmented button.on {
    background: var(--surface-3, var(--border));
    color: var(--text);
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    font-size: 0.9rem;
    color: var(--text-muted);
  }

  textarea {
    resize: vertical;
    min-height: 7rem;
    padding: 0.6rem 0.75rem;
    font: inherit;
    line-height: 1.45;
  }

  .check {
    display: flex;
    gap: 0.65rem;
    align-items: flex-start;
    cursor: pointer;
  }

  .check input {
    margin-top: 0.2rem;
  }

  .check span {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
  }

  .check small {
    color: var(--text-muted);
    line-height: 1.4;
  }

  .link {
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent-text, var(--accent));
    font: inherit;
    cursor: pointer;
    text-decoration: underline;
  }

  .info {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 0.25rem 1rem;
    margin: 0;
    padding: 0.75rem 0.9rem;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--bg-2);
    font-size: 0.82rem;
  }

  .info dt {
    color: var(--text-muted);
  }

  .info dd {
    margin: 0;
    word-break: break-word;
  }

  .form-error {
    margin: 0;
    color: var(--danger);
  }
</style>
