<script lang="ts">
  import { api, errorMessage, type ReportReason } from "../lib/api";
  import { toast } from "../lib/toasts.svelte";
  import Modal from "./Modal.svelte";

  // Reports a server clip or a profile to the admin, like the website's Report.
  let { target, onclose }: { target: { clipId: string } | { username: string }; onclose: () => void } = $props();

  const REASONS: { id: ReportReason; label: string }[] = [
    { id: "spam", label: "Spam or ads" },
    { id: "sexual", label: "Sexual content" },
    { id: "violent", label: "Violence or gore (beyond a game)" },
    { id: "hateful", label: "Hate or harassment" },
    { id: "other", label: "Something else" },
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
      toast("Thanks. The admin will take a look.", "success");
      onclose();
    } catch (e) {
      error = errorMessage(e);
    } finally {
      sending = false;
    }
  }
</script>

<Modal title={"clipId" in target ? "Report this clip" : "Report this profile"} {onclose} closeOnBackdrop={false}>
  <p class="muted intro">Only the admin sees reports. They don't tell anyone who sent one.</p>
  <div class="pick-list" role="radiogroup" aria-label="Why">
    {#each REASONS as r (r.id)}
      <label class="pick">
        <input type="radio" name="report-reason" checked={reason === r.id} onchange={() => (reason = r.id)} />
        <span><strong>{r.label}</strong></span>
      </label>
    {/each}
  </div>
  <label class="field">
    <span>Anything to add? <span class="muted">(optional)</span></span>
    <textarea class="input" rows="3" maxlength="1000" bind:value={message}></textarea>
  </label>
  {#if error}<p class="error">{error}</p>{/if}
  {#snippet footer()}
    <button class="btn" onclick={onclose}>Cancel</button>
    <button class="btn btn-primary" onclick={send} disabled={!reason || sending}>
      {#if sending}<span class="spinner"></span>{/if} Send report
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
