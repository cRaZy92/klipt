<script lang="ts">
  // A text field that suggests the games you already have, in the app's own style, in place of
  // <datalist>, whose list the system draws. Typing anything else still names a new game.
  import { placeDropdown, portal, suggest, type DropdownPlace } from "../lib/dropdown";
  import { hueOf } from "../lib/format";
  import GameIcon from "./GameIcon.svelte";

  let {
    value = $bindable(),
    games,
    placeholder,
    autofocus = false,
  }: {
    value: string;
    games: { name: string; count?: number; steamAppId?: number | null }[];
    placeholder?: string;
    autofocus?: boolean;
  } = $props();

  const uid = $props.id();
  const listId = `${uid}-list`;

  let input = $state<HTMLInputElement>();
  let list = $state<HTMLElement>();
  let open = $state(false);
  let active = $state(-1);
  let place = $state<DropdownPlace | null>(null);

  const byName = $derived(new Map(games.map((g) => [g.name, g])));
  const matches = $derived(suggest([...byName.keys()], value ?? ""));
  const showing = $derived(open && matches.length > 0);

  function show() {
    active = -1;
    open = true;
  }

  function pick(name: string) {
    value = name;
    open = false;
    input?.focus();
  }

  function onkeydown(e: KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!showing) return show();
      const last = matches.length - 1;
      active = e.key === "ArrowDown" ? (active >= last ? 0 : active + 1) : active <= 0 ? last : active - 1;
    } else if (e.key === "Enter" && showing && active >= 0) {
      // Takes the suggestion instead of submitting the form.
      e.preventDefault();
      pick(matches[active]);
    } else if (e.key === "Escape" && showing) {
      // Closes the list, not the dialog around it.
      e.preventDefault();
      e.stopPropagation();
      open = false;
    }
  }

  $effect(() => {
    if (!showing || !list || !input) return;
    void matches.length;
    const root = document.documentElement;
    // The list never grows past 16rem, so a long list that would scroll anyway shouldn't flip
    // upwards just because all of it can't fit below.
    const cap = 16 * parseFloat(getComputedStyle(root).fontSize);
    place = placeDropdown(input.getBoundingClientRect(), Math.min(list.scrollHeight, cap), {
      width: root.clientWidth,
      height: root.clientHeight,
    });
  });

  $effect(() => {
    if (!showing || active < 0) return;
    list?.children[active]?.scrollIntoView({ block: "nearest" });
  });

  // Each new letter starts over from the top of the shorter list.
  $effect(() => {
    void matches;
    active = -1;
  });

  function focusIfAsked(node: HTMLInputElement) {
    if (autofocus) queueMicrotask(() => node.focus());
  }
</script>

<input
  bind:this={input}
  bind:value
  use:focusIfAsked
  class="input"
  {placeholder}
  autocomplete="off"
  spellcheck="false"
  role="combobox"
  aria-autocomplete="list"
  aria-expanded={showing}
  aria-controls={showing ? listId : undefined}
  aria-activedescendant={showing && active >= 0 ? `${uid}-${active}` : undefined}
  oninput={show}
  onclick={() => (open ? (open = false) : show())}
  onblur={() => (open = false)}
  {onkeydown}
/>

{#if showing}
  <div
    bind:this={list}
    use:portal
    id={listId}
    class="dropdown"
    class:up={place?.up}
    role="listbox"
    style:visibility={place ? undefined : "hidden"}
    style:left={place ? `${place.left}px` : "0"}
    style:top={place?.top != null ? `${place.top}px` : undefined}
    style:bottom={place?.bottom != null ? `${place.bottom}px` : undefined}
    style:width={place ? `${place.minWidth}px` : undefined}
    style:max-width="none"
    style:max-height={place ? `min(${place.maxHeight}px, 16rem)` : undefined}
  >
    {#each matches as name, i (name)}
      {@const game = byName.get(name)}
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <div
        id="{uid}-{i}"
        class="dropdown-option"
        class:active={i === active}
        role="option"
        tabindex="-1"
        aria-selected={i === active}
        style:--hue={hueOf(name)}
        onpointermove={() => (active = i)}
        onpointerdown={(e) => e.preventDefault()}
        onclick={() => pick(name)}
      >
        <GameIcon {name} steamAppId={game?.steamAppId ?? null} size="1.25rem"><span class="game-dot"></span></GameIcon>
        <span class="label">{name}</span>
        {#if game?.count !== undefined}<span class="dropdown-count">{game.count}</span>{/if}
      </div>
    {/each}
  </div>
{/if}
