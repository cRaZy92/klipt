<script lang="ts">
  import type { UserNotice } from "@klipt/shared";
  import { t } from "../lib/i18n.svelte";
  import { api, errorMessage } from "../lib/api";
  import { noticeText } from "../lib/notices";
  import { toast } from "../lib/toasts.svelte";
  import Modal from "./Modal.svelte";

  // What an admin did about your clips or account, and why: shown once when the app learns of it.
  let { notices, server, onclose }: { notices: UserNotice[]; server: string; onclose: () => void } = $props();

  async function openTerms() {
    try {
      await api.openLegal(server, "terms");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }
</script>

<Modal title={t("notices.title")} {onclose} width="30rem">
  <ul class="notices">
    {#each notices as n (n.id)}
      <li>{noticeText(n)}</li>
    {/each}
  </ul>
  <p class="muted">{t("notices.appeal")}</p>
  {#snippet footer()}
    <button class="btn" onclick={openTerms}>{t("notices.rules")}</button>
    <button class="btn btn-primary" onclick={onclose}>{t("whatsNew.gotIt")}</button>
  {/snippet}
</Modal>

<style>
  .notices {
    margin: 0 0 12px;
    padding-left: 1.2rem;
    display: grid;
    gap: 8px;
  }
</style>
