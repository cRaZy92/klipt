<script lang="ts">
  import { t } from "../lib/i18n.svelte";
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
      toast(t("codes.copied"), "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  async function download() {
    try {
      const path = await saveDialog({ defaultPath: "klipt-recovery-codes.txt", filters: [{ name: t("codes.textFile"), extensions: ["txt"] }] });
      if (!path) return;
      await api.saveTextFile(path, `${t("codes.fileHeading")}\n\n${text}\n`);
      toast(t("codes.saved"), "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }
</script>

<Modal title={t("codes.title")} onclose={() => {}} closeOnBackdrop={false} closable={false}>
  <p class="muted">{t("codes.body")}</p>
  <pre class="codes">{text}</pre>
  {#snippet footer()}
    <button class="btn" onclick={copy}>{t("common.copy")}</button>
    <button class="btn" onclick={download}>{t("codes.saveFile")}</button>
    <button class="btn btn-primary" onclick={onclose}>{t("codes.savedThem")}</button>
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
