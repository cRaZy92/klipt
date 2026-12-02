<script lang="ts">
  import { t, type Key } from "../lib/i18n.svelte";
  import { api, errorMessage, type ReportReason } from "../lib/api";
  import { toast } from "../lib/toasts.svelte";
  import Modal from "./Modal.svelte";

  // Reports a server clip or a profile to the admin, like the website's Report.
  let { target, onclose }: { target: { clipId: string } | { username: string }; onclose: () => void } = $props();

  const REASONS: { id: ReportReason; label: Key }[] = [
    { id: "spam", label: "report.reason.spam" },
    { id: "sexual", label: "report.reason.sexual" },
    { id: "violent", label: "report.reason.violentGame" },
    { id: "hateful", label: "report.reason.hateful" },
    { id: "other", label: "report.reason.other" },
  ];

  let reason = $state<ReportReason | null>(null);
  let message = $state("");
  let sending = $state(false);
  let error = $state<string | null>(null);

  async function send() {
    if (!reason) return;
    sending = true;
    error = null;
    try {
      await api.report(target, reason, message);
      toast(t("report.thanks"), "success");
      onclose();
    } catch (e) {
      error = errorMessage(e);
    } finally {
      sending = false;
    }
  }
</script>

<Modal title={"clipId" in target ? t("report.clipTitle") : t("report.profileTitle")} {onclose} closeOnBackdrop={false}>
  <p class="muted intro">{t("report.intro")}</p>
  <div class="pick-list" role="radiogroup" aria-label={t("report.why")}>
    {#each REASONS as r (r.id)}
      <label class="pick">
        <input type="radio" name="report-reason" checked={reason === r.id} onchange={() => (reason = r.id)} />
        <span><strong>{t(r.label)}</strong></span>
      </label>
    {/each}
  </div>
  <label class="field">
    <span>{t("report.anything")} <span class="muted">({t("login.optional")})</span></span>
    <textarea class="input" rows="3" maxlength="1000" bind:value={message}></textarea>
  </label>
  {#if error}<p class="error">{error}</p>{/if}
  {#snippet footer()}
    <button class="btn" onclick={onclose}>{t("common.cancel")}</button>
    <button class="btn btn-primary" onclick={send} disabled={!reason || sending}>
      {#if sending}<span class="spinner"></span>{/if} {t("report.send")}
    </button>
  {/snippet}
</Modal>

<style>
  .intro {
    margin: 0 0 0.75rem;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    margin-top: 0.9rem;
  }

  textarea {
    resize: vertical;
  }

  .error {
    margin: 0.6rem 0 0;
    color: var(--danger);
  }
</style>
