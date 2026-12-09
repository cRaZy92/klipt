<script lang="ts">
  import { REACTION_EMOJIS, type ClipReactions, type ReactionEmoji } from "@klipt/shared";
  import { t } from "../lib/i18n.svelte";

  let {
    reactions,
    readonly = false,
    onpick,
  }: {
    reactions: ClipReactions;
    /** Your own clip: counts only. */
    readonly?: boolean;
    onpick?: (emoji: ReactionEmoji) => void;
  } = $props();

  // The emoji just picked plays a short pop (not one already picked when the row appears).
  let popped = $state<ReactionEmoji | null>(null);
  function choose(emoji: ReactionEmoji) {
    popped = reactions.mine === emoji ? null : emoji;
    onpick?.(emoji);
  }
</script>

<section class="reactions" aria-label={t("player.reaction")}>
  <span class="heading">{t("player.reaction")}</span>
  <div class="row">
    {#each REACTION_EMOJIS as emoji (emoji)}
      {@const n = reactions.counts[emoji] ?? 0}
      <button
        type="button"
        class="rx"
        class:on={reactions.mine === emoji}
        class:pop={popped === emoji && reactions.mine === emoji}
        aria-pressed={reactions.mine === emoji}
        disabled={readonly}
        onclick={() => choose(emoji)}
        onanimationend={() => (popped = null)}
      >
        <span class="e">{emoji}</span>{#if n > 0}<span>{n}</span>{/if}
      </button>
    {/each}
  </div>
</section>

<style>
  .reactions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 14px;
    padding: 12px 16px;
    border-top: 1px solid var(--border);
  }
  .heading {
    font-family: var(--font-display);
    font-weight: 700;
    font-size: 15px;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .rx {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 36px;
    min-width: 44px;
    padding: 0 11px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font: 600 13px var(--font);
    cursor: pointer;
    transition:
      transform 0.12s var(--ease-out),
      border-color 0.12s,
      background 0.12s;
  }
  .rx:hover:not(:disabled) {
    border-color: var(--border-strong);
    background: var(--surface-2);
  }
  .rx:active:not(:disabled) {
    transform: scale(0.94);
  }
  .rx.on {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent-text);
  }
  .rx:disabled {
    cursor: default;
    color: var(--text-muted);
  }
  .e {
    font-size: 18px;
    line-height: 1;
  }
  .rx.pop .e {
    animation: rx-pop 0.45s var(--ease-out);
  }
  .rx.pop::after {
    content: "";
    position: absolute;
    inset: -1px;
    border-radius: inherit;
    border: 2px solid var(--accent);
    animation: rx-ring 0.5s ease-out forwards;
    pointer-events: none;
  }
  @keyframes rx-pop {
    0% {
      transform: scale(1);
    }
    30% {
      transform: scale(1.55) rotate(-12deg) translateY(-3px);
    }
    55% {
      transform: scale(0.9) rotate(6deg);
    }
    80% {
      transform: scale(1.08) rotate(-2deg);
    }
    100% {
      transform: none;
    }
  }
  @keyframes rx-ring {
    from {
      opacity: 0.9;
      transform: scale(1);
    }
    to {
      opacity: 0;
      transform: scale(1.35);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .rx.pop .e,
    .rx.pop::after {
      animation: none;
    }
  }
</style>
