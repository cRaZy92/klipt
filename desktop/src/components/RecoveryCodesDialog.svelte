<script lang="ts">
  import { save as saveDialog } from "@tauri-apps/plugin-dialog";
  import { api, errorMessage } from "../lib/api";
  import { toast } from "../lib/toasts.svelte";
  import Modal from "./Modal.svelte";

  // New recovery codes, shown once (after signing up, or a new set from Settings). Only the
  // button closes it: Escape or a stray click would skip past them.
  let { codes, onclose }: { codes: string[]; onclose: () => void } = $props();

  const text = $derived(codes.join("\n"));

  async function copy() {
    try {
      await api.copyText(text);
      toast("Codes copied", "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  async function download() {
    try {
      const path = await saveDialog({ defaultPath: "klipt-recovery-codes.txt", filters: [{ name: "Text", extensions: ["txt"] }] });
      if (!path) return;
      await api.saveTextFile(path, `Klipt recovery codes (each works once)\n\n${text}\n`);
      toast("Codes saved", "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }
</script>

<Modal title="Save your recovery codes" onclose={() => {}} closeOnBackdrop={false} closable={false}>
  <p class="muted">
    If you forget your password, one of these sets a new one (Log in → Forgot your password?). Each works once. Keep them
    somewhere safe: you won't see them again.
  </p>
  <pre class="codes">{text}</pre>
  {#snippet footer()}
    <button class="btn" onclick={copy}>Copy</button>
    <button class="btn" onclick={download}>Save as file…</button>
    <button class="btn btn-primary" onclick={onclose}>I saved them</button>
  {/snippet}
</Modal>

<style>
  .codes {
    margin: 0.75rem 0 0;
    padding: 0.7rem 1rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: 1.05rem;
    line-height: 1.8;
    letter-spacing: 0.04em;
    columns: 2;
    user-select: all;
  }
</style>
