<script lang="ts" generics="T">
  // A dropdown in the app's own style, in place of <select>, whose list the system draws.
  // Keyboard: arrows, Home/End, PageUp/PageDown, Enter/Space to pick, Escape to close, and
  // typing a name jumps to it (on the closed field too, as a system select does).
  import { tick } from "svelte";
  import Icon from "./Icon.svelte";
  import { placeDropdown, portal, typeahead, type DropdownPlace, type SelectOption } from "../lib/dropdown";

  let {
    value = $bindable(),
    options,
    onchange,
    disabled = false,
    label,
    labelledby,
    size,
    maxWidth,
  }: {
    value: T;
    options: SelectOption<T>[];
    /** Called after `value` changes because the user picked something else. */
    onchange?: (value: T) => void;
    disabled?: boolean;
    /** The accessible name, when no visible label names the field. */
    label?: string;
    /** The id of a visible label naming the field. */
    labelledby?: string;
    size?: "sm";
    /** Caps the closed field's width; a long choice is cut short with "…". */
    maxWidth?: string;
  } = $props();

  const uid = $props.id();
  const triggerId = `${uid}-trigger`;
  const listId = `${uid}-list`;

  let trigger = $state<HTMLButtonElement>();
  let list = $state<HTMLElement>();
  let open = $state(false);
  let active = $state(-1);
  let place = $state<DropdownPlace | null>(null);

  const selectedIndex = $derived(options.findIndex((o) => o.value === value));
  const current = $derived(options[selectedIndex]);

  function show() {
    if (open || disabled || options.length === 0) return;
    active = Math.max(selectedIndex, 0);
    place = null;
    open = true;
  }

  function hide(refocus = true) {
    open = false;
    if (refocus) trigger?.focus();
  }

  function choose(index: number) {
    const option = options[index];
    if (!option || option.value === value) return;
    value = option.value;
    onchange?.(option.value);
  }

  function pick(index: number) {
    hide();
    choose(index);
  }

  // Typing a name: letters typed within a short pause add up to one search.
  let typed = "";
  let typedTimer: ReturnType<typeof setTimeout> | undefined;
  function typeTo(key: string, from: number): number | null {
    clearTimeout(typedTimer);
    typedTimer = setTimeout(() => (typed = ""), 600);
    typed += key;
    // Holding one letter cycles through the names starting with it.
    const query = [...typed].every((c) => c === typed[0]) ? typed[0] : typed;
    return typeahead(
      options.map((o) => o.label),
      query,
      from,
    );
  }

  const printable = (e: KeyboardEvent) => e.key.length === 1 && e.key !== " " && !e.ctrlKey && !e.metaKey && !e.altKey;

  function onTriggerKey(e: KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      show();
    } else if (printable(e)) {
      const index = typeTo(e.key, selectedIndex);
      if (index !== null) choose(index);
    }
  }

  function onListKey(e: KeyboardEvent) {
    const last = options.length - 1;
    const page = Math.max(1, Math.floor((list?.clientHeight ?? 0) / 36) - 1);
    let next: number | null = null;
    switch (e.key) {
      case "ArrowDown":
        next = Math.min(active + 1, last);
        break;
      case "ArrowUp":
        next = Math.max(active - 1, 0);
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = last;
        break;
      case "PageDown":
        next = Math.min(active + page, last);
        break;
      case "PageUp":
        next = Math.max(active - page, 0);
        break;
      case "Enter":
      case " ":
        e.preventDefault();
        pick(active);
        return;
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        hide();
        return;
      case "Tab":
        // Back on the field first, so Tab carries on from there.
        hide();
        return;
      default:
        if (printable(e)) next = typeTo(e.key, active);
    }
    if (next !== null) {
      e.preventDefault();
      active = next;
    }
  }

  function position() {
    if (!trigger || !list) return;
    const root = document.documentElement;
    place = placeDropdown(trigger.getBoundingClientRect(), list.scrollHeight, {
      width: root.clientWidth,
      height: root.clientHeight,
    });
  }

  // Once open: place the list, focus it and follow the field while the page scrolls or resizes.
  $effect(() => {
    if (!open || !list) return;
    position();
    // Only once the list is placed and visible: a hidden element can't take focus.
    void tick().then(() => list?.focus({ preventScroll: true }));
    const onScroll = (e: Event) => {
      if (e.target !== list) position();
    };
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!list?.contains(target) && !trigger?.contains(target)) hide(false);
    };
    window.addEventListener("resize", position);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("pointerdown", onDown, true);
    };
  });

  // Keep the highlighted choice in view.
  $effect(() => {
    if (!open || !place || active < 0) return;
    list?.children[active]?.scrollIntoView({ block: "nearest" });
  });

  // The field's choices can change while it's open (e.g. a microphone unplugged).
  $effect(() => {
    if (open && options.length === 0) hide(false);
    else if (active > options.length - 1) active = options.length - 1;
  });
</script>

<button
  bind:this={trigger}
  id={triggerId}
  type="button"
  class="input select"
  class:sm={size === "sm"}
  class:open
  style:max-width={maxWidth}
  {disabled}
  role="combobox"
  aria-haspopup="listbox"
  aria-expanded={open}
  aria-controls={open ? listId : undefined}
  aria-label={label}
  aria-labelledby={labelledby ? `${labelledby} ${triggerId}` : undefined}
  onclick={() => (open ? hide() : show())}
  onkeydown={onTriggerKey}
>
  <!-- Every choice sits in the same cell, only the current one visible, so the field is as wide
       as its longest choice (as a system select is) and doesn't jump when the choice changes. -->
  <span class="value">
    {#each options as option, i (i)}
      <span class="choice" class:current={i === selectedIndex} aria-hidden={i !== selectedIndex}>
        <span class="text">{option.label}</span>
        {#if option.count !== undefined}<span class="dropdown-count">{option.count}</span>{/if}
      </span>
    {/each}
  </span>
  <span class="chevron"><Icon name="chevronDown" size={16} /></span>
</button>

{#if open}
  <div
    bind:this={list}
    use:portal
    id={listId}
    class="dropdown"
    class:up={place?.up}
    role="listbox"
    tabindex="-1"
    aria-label={label}
    aria-labelledby={labelledby}
    aria-activedescendant={active >= 0 ? `${uid}-${active}` : undefined}
    style:visibility={place ? undefined : "hidden"}
    style:left={place ? `${place.left}px` : "0"}
    style:top={place?.top != null ? `${place.top}px` : undefined}
    style:bottom={place?.bottom != null ? `${place.bottom}px` : undefined}
    style:min-width={place ? `${place.minWidth}px` : undefined}
    style:max-height={place ? `${place.maxHeight}px` : undefined}
    onkeydown={onListKey}
  >
    {#each options as option, i (i)}
      <!-- svelte-ignore a11y_click_events_have_key_events -->
      <div
        id="{uid}-{i}"
        class="dropdown-option"
        class:active={i === active}
        class:selected={i === selectedIndex}
        role="option"
        tabindex="-1"
        aria-selected={i === selectedIndex}
        onpointermove={() => (active = i)}
        onclick={() => pick(i)}
      >
        <span class="label">{option.label}</span>
        {#if option.count !== undefined}<span class="dropdown-count">{option.count}</span>{/if}
        <span class="check">{#if i === selectedIndex}<Icon name="check" size={16} />{/if}</span>
      </div>
    {/each}
  </div>
{/if}

<style>
  .select {
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
    gap: 0.5rem;
    max-width: 100%;
    padding-right: 0.55rem;
    color: var(--text);
    text-align: left;
    cursor: pointer;
  }

  .select:disabled {
    cursor: default;
    opacity: 0.55;
  }

  .select.open {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-soft);
  }

  .select.sm {
    height: 2rem;
    padding-left: 0.65rem;
    font-size: 0.85rem;
  }

  .value {
    display: grid;
    flex: 1;
    min-width: 0;
  }

  .choice {
    display: flex;
    grid-area: 1 / 1;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
    visibility: hidden;
  }

  .choice.current {
    visibility: visible;
  }

  .text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .chevron {
    display: inline-flex;
    flex-shrink: 0;
    color: var(--text-muted);
    transition: transform 0.15s var(--ease-out);
  }

  .select:hover:not(:disabled) .chevron {
    color: var(--text);
  }

  .select.open .chevron {
    transform: rotate(180deg);
  }
</style>
