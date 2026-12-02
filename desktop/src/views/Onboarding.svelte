<script lang="ts">
  import { chooseLanguage, LANGUAGES, languageSetting, t, formatNumber } from "../lib/i18n.svelte";
  import { onMount, tick } from "svelte";
  import { open as openDialog } from "@tauri-apps/plugin-dialog";
  import {
    api,
    errorCode,
    errorFields,
    errorMessage,
    on,
    type ClipView,
    type Display,
    type HotkeyStatus,
    type Settings,
    type SettingsSaved,
  } from "../lib/api";
  import { bufferLabel, hotkeyLabel } from "../lib/format";
  import { acceleratorFromKeydown } from "../lib/hotkey";
  import { bitrateKbps, estimateRamMb } from "../lib/settings";
  import { releaseVideo } from "../lib/releaseVideo";
  import Icon from "../components/Icon.svelte";
  import Keys from "../components/Keys.svelte";

  // The first-start setup: which screen to record, the save-clip shortcut (tried out with a test
  // clip), the clip length and the clips folder. Each step starts on the current (default) value;
  // Skip keeps it, Skip setup keeps all of them. The screen and the shortcut are applied as soon as
  // they're picked, so the test clip uses them.
  let {
    settings,
    hotkeyStatus,
    ondone,
  }: {
    settings: Settings;
    hotkeyStatus: HotkeyStatus;
    ondone: (saved: Settings, result: SettingsSaved) => void;
  } = $props();

  type StepId = "screen" | "shortcut" | "length" | "folder";
  const LENGTHS = [15, 30, 60, 120, 300];
  const TAKEN = () => t("settings.hotkeyTaken");

  // The language can be picked right away; it applies and saves at once.
  function pickLanguage(value: string) {
    // A failure keeps the language as it was; Settings has the picker too.
    chooseLanguage(value, api.setLanguage).catch(() => {});
  }

  // svelte-ignore state_referenced_locally
  const initial = {
    hotkey: settings.hotkey,
    bufferSeconds: settings.bufferSeconds,
    outputDir: settings.outputDir,
    displayId: settings.displayId,
  };
  let hotkey = $state(initial.hotkey);
  let bufferSeconds = $state(initial.bufferSeconds);
  let outputDir = $state(initial.outputDir);
  let displayId = $state(initial.displayId);
  /** What the recorder runs with now: changes on the screen and shortcut steps are applied right away. */
  // svelte-ignore state_referenced_locally
  let applied = $state({ hotkey: initial.hotkey, displayId: initial.displayId });
  /** What the system bound the shortcut as, once Klipt applied a new one. */
  let boundDisplay = $state<string | null>(null);

  let displays = $state<Display[] | null>(null);
  let stepIndex = $state(0);
  let saving = $state(false);
  let applying = $state(false);
  let capturing = $state(false);
  let captureHint = $state<string | null>(null);
  let captureBox = $state<HTMLElement>();
  /** A problem from saving, shown on the step it belongs to. */
  let problem = $state<{ step: StepId; message: string } | null>(null);

  /** The test clip: waiting for the shortcut, or the clip it saved (and a URL to play it). */
  let test = $state<{ clip: ClipView; url: string } | null>(null);
  let testNote = $state<string | null>(null);
  let testVideo = $state<HTMLVideoElement>();

  // One display: nothing to pick.
  const steps = $derived<{ id: StepId; name: string }[]>([
    ...(displays && displays.length > 1 ? [{ id: "screen" as const, name: t("onboarding.step.screen") }] : []),
    { id: "shortcut", name: t("onboarding.step.shortcut") },
    { id: "length", name: t("onboarding.step.length") },
    { id: "folder", name: t("onboarding.step.folder") },
  ]);
  const step = $derived(steps[Math.min(stepIndex, steps.length - 1)]!.id);
  const last = $derived(stepIndex >= steps.length - 1);
  // Unchanged, show what the system actually bound (KDE may have let the user pick another key).
  const hotkeyShown = $derived(
    hotkey === initial.hotkey && !boundDisplay
      ? (hotkeyStatus.display ?? hotkeyLabel(hotkey))
      : hotkey === applied.hotkey
        ? (boundDisplay ?? hotkeyLabel(hotkey))
        : hotkeyLabel(hotkey),
  );
  const ramMb = $derived(estimateRamMb(bitrateKbps(settings), bufferSeconds));
  const lengths = $derived(LENGTHS.includes(bufferSeconds) ? LENGTHS : [...LENGTHS, bufferSeconds].sort((a, b) => a - b));
  const primaryId = $derived(displays?.find((d) => d.primary)?.id ?? null);
  /** The display that is picked: the main one while "automatic" (null). */
  const pickedDisplay = $derived(displayId ?? primaryId);

  onMount(() => {
    api
      .listDisplays()
      .then((d) => (displays = d))
      .catch(() => (displays = []));
    const stops = [
      // The shortcut pressed while the shortcut step is open: that's the test clip.
      on("clip-saved", (clip) => {
        if (step !== "shortcut" || clip.kind !== "clip" || clip.isRecording) return;
        void showTest(clip);
      }),
      on("save-busy", () => step === "shortcut" && (testNote = t("app.alreadySaving"))),
      on("recorder-error", (e) => step === "shortcut" && (testNote = e.message)),
    ];
    return () => stops.forEach((stop) => stop());
  });

  async function showTest(clip: ClipView) {
    testNote = null;
    try {
      const url = await api.clipPlayUrl(clip.id);
      if (testVideo) releaseVideo(testVideo);
      test = { clip, url };
    } catch (e) {
      testNote = errorMessage(e);
    }
  }

  async function deleteTest() {
    if (!test) return;
    const { clip } = test;
    if (testVideo) releaseVideo(testVideo);
    test = null;
    try {
      await api.deleteClip(clip.id, true);
      testNote = t("onboarding.testDeleted");
    } catch (e) {
      testNote = errorMessage(e);
    }
  }

  function shortLength(seconds: number): string {
    return seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
  }

  function displayName(d: Display): string {
    return `${d.width} × ${d.height}${d.primary ? ` · ${t("settings.displayMain")}` : ""}`;
  }

  /**
   * Applies the screen and the shortcut now (the rest waits for Finish), so a test clip uses them.
   * Returns false when it failed; the problem is shown on `at`.
   */
  async function apply(at: StepId): Promise<boolean> {
    if (hotkey === applied.hotkey && displayId === applied.displayId) return true;
    applying = true;
    problem = null;
    try {
      const result = await api.setSettings({ ...$state.snapshot(settings), hotkey, displayId, onboarded: false });
      applied = { hotkey: result.settings.hotkey, displayId: result.settings.displayId };
      if (result.hotkeyDisplay) boundDisplay = result.hotkeyDisplay;
      if (result.recorderRestarted) testNote = t("onboarding.restarted");
      return true;
    } catch (e) {
      const code = errorCode(e);
      problem = { step: at, message: code === "hotkey_taken" ? TAKEN() : (errorFields(e)[0]?.message ?? errorMessage(e)) };
      return false;
    } finally {
      applying = false;
    }
  }

  async function startCapture() {
    capturing = true;
    captureHint = null;
    problem = null;
    await tick();
    captureBox?.focus();
  }

  function stopCapture() {
    capturing = false;
    captureHint = null;
  }

  function oncapturekey(e: KeyboardEvent) {
    e.preventDefault();
    e.stopPropagation();
    const result = acceleratorFromKeydown(e);
    switch (result.kind) {
      case "accel":
        hotkey = result.accel;
        stopCapture();
        void apply("shortcut");
        break;
      case "cancel":
        stopCapture();
        break;
      case "needsModifier":
        captureHint = t("settings.captureNeedsModifier");
        break;
      case "unsupported":
        captureHint = t("settings.captureUnsupported");
        break;
      case "modifiersOnly":
        break;
    }
  }

  async function chooseFolder() {
    problem = null;
    try {
      const picked = await openDialog({ directory: true, multiple: false, defaultPath: outputDir || undefined, title: t("settings.chooseFolder") });
      if (typeof picked === "string" && picked) outputDir = picked;
    } catch (e) {
      problem = { step: "folder", message: errorMessage(e) };
    }
  }

  function leaveShortcut() {
    stopCapture();
    if (testVideo) releaseVideo(testVideo);
  }

  /** Skip this step: keep its default. */
  async function skip() {
    if (step === "screen") displayId = initial.displayId;
    if (step === "shortcut") (hotkey = initial.hotkey), leaveShortcut();
    if (step === "length") bufferSeconds = initial.bufferSeconds;
    if (step === "folder") outputDir = initial.outputDir;
    if ((step === "screen" || step === "shortcut") && !(await apply(step))) return;
    goTo(stepIndex + 1);
  }

  async function next() {
    if ((step === "screen" || step === "shortcut") && !(await apply(step))) return;
    if (step === "shortcut") leaveShortcut();
    goTo(stepIndex + 1);
  }

  function goTo(index: number) {
    problem = null;
    if (index < steps.length) stepIndex = index;
    else void finish();
  }

  async function finish(all = { hotkey, bufferSeconds, outputDir, displayId }) {
    saving = true;
    problem = null;
    try {
      const result = await api.setSettings({ ...$state.snapshot(settings), ...all, onboarded: true });
      ondone(result.settings, result);
    } catch (e) {
      const code = errorCode(e);
      const go = (id: StepId) => (stepIndex = Math.max(0, steps.findIndex((s) => s.id === id)));
      if (code === "hotkey_taken" || code === "hotkey_unavailable") {
        go("shortcut");
        problem = { step: "shortcut", message: code === "hotkey_taken" ? TAKEN() : errorMessage(e) };
      } else if (code === "invalid_settings") {
        const field = errorFields(e)[0];
        const at: StepId =
          field?.field === "hotkey" ? "shortcut" : field?.field === "bufferSeconds" ? "length" : field?.field === "displayId" ? "screen" : "folder";
        go(at);
        problem = { step: at, message: field?.message ?? errorMessage(e) };
      } else {
        problem = { step, message: errorMessage(e) };
      }
    } finally {
      saving = false;
    }
  }

  /** Skip setup: every default, saved so the setup doesn't come back. */
  function skipAll() {
    leaveShortcut();
    void finish({ ...initial });
  }
</script>

<div class="screen">
  <div class="card">
    <header>
      <div class="brand"><span class="logo"><Icon name="logo" size={22} /></span> {t("onboarding.title")}</div>
      <select class="input language" value={languageSetting()} onchange={(e) => pickLanguage(e.currentTarget.value)} aria-label={t("settings.general.language")}>
        <option value="system">{t("settings.general.languageSystem")}</option>
        {#each LANGUAGES as l (l.code)}
          <option value={l.code}>{l.name}</option>
        {/each}
      </select>
      <button class="btn btn-ghost btn-sm" onclick={skipAll} disabled={saving}>{t("onboarding.skipSetup")}</button>
    </header>

    <ol class="steps" aria-label={t("onboarding.stepsAria")}>
      {#each steps as s, i (s.id)}
        <li class:done={i < stepIndex} class:current={i === stepIndex} aria-current={i === stepIndex ? "step" : undefined}>
          <span class="num">{i + 1}</span>{s.name}
        </li>
      {/each}
    </ol>

    <section class="body">
      {#if step === "screen"}
        <h1>{t("onboarding.screen.title")}</h1>
        <p class="muted">{t("onboarding.screen.intro")}</p>
        <div class="displays" role="radiogroup" aria-label={t("onboarding.step.screen")}>
          {#each displays ?? [] as d (d.id)}
            {@const value = d.primary && initial.displayId === null ? null : d.id}
            <button
              class="display"
              class:on={pickedDisplay === d.id}
              role="radio"
              aria-checked={pickedDisplay === d.id}
              onclick={() => (displayId = value)}
            >
              <span class="display-shape" style={`aspect-ratio:${d.width}/${d.height}`}><Icon name="pc" size={18} /></span>
              <strong>{d.name}</strong>
              <small>{displayName(d)}</small>
            </button>
          {/each}
        </div>
        {#if problem?.step === "screen"}
          <small class="error">{problem.message}</small>
        {:else}
          <small class="help">{t("onboarding.changeLater")}</small>
        {/if}
      {:else if step === "shortcut"}
        <h1>{t("onboarding.shortcut.title")}</h1>
        <p class="muted">{t("onboarding.shortcut.intro")}</p>
        <div class="hotkey">
          {#if capturing}
            <div
              class="capture"
              tabindex="0"
              role="textbox"
              aria-label={t("settings.hotkey.pressNew")}
              bind:this={captureBox}
              onkeydown={oncapturekey}
              onblur={stopCapture}
            >
              {t("settings.hotkey.pressNewDots")}
            </div>
            <button class="btn" onmousedown={(e) => e.preventDefault()} onclick={stopCapture}>{t("common.cancel")}</button>
          {:else}
            <span class="keycaps"><Keys shortcut={hotkeyShown} size="lg" /></span>
            <button class="btn" onclick={startCapture} disabled={applying}>{t("common.change")}</button>
          {/if}
        </div>
        {#if capturing}
          <small class={captureHint ? "error" : "help"}>{captureHint ?? t("settings.hotkey.captureHelp")}</small>
        {:else if problem?.step === "shortcut"}
          <small class="error">{problem.message}</small>
        {:else if hotkeyStatus.error && hotkey === initial.hotkey && !boundDisplay}
          <small class="error">{hotkeyStatus.error}</small>
        {/if}

        <div class="test" aria-live="polite">
          {#if applying}
            <p class="test-wait"><span class="spinner"></span> {t("onboarding.settingUp")}</p>
          {:else if test}
            <!-- svelte-ignore a11y_media_has_caption -->
            <video bind:this={testVideo} src={test.url} controls autoplay playsinline></video>
            <div class="test-row">
              <small class="help">{t("onboarding.testClip", { length: bufferLabel(Math.round(test.clip.durationMs / 1000)) })}</small>
              <button class="btn btn-ghost btn-sm" onclick={deleteTest}>{t("onboarding.deleteIt")}</button>
            </div>
          {:else}
            <p class="test-wait">
              <Icon name="play" size={16} />
              <span>{t("onboarding.tryBefore")} <Keys shortcut={hotkeyShown} /> {t("onboarding.tryAfter")}</span>
            </p>
          {/if}
          {#if testNote}<small class="help">{testNote}</small>{/if}
        </div>
      {:else if step === "length"}
        <h1>{t("onboarding.length.title")}</h1>
        <p class="muted">{t("onboarding.length.intro")}</p>
        <div class="choices" role="radiogroup" aria-label={t("onboarding.step.length")}>
          {#each lengths as s (s)}
            <button class="chip" class:on={bufferSeconds === s} role="radio" aria-checked={bufferSeconds === s} onclick={() => (bufferSeconds = s)}>
              {shortLength(s)}
            </button>
          {/each}
        </div>
        {#if problem?.step === "length"}
          <small class="error">{problem.message}</small>
        {:else}
          <small class="help">
            {t("onboarding.length.memory", { length: bufferLabel(bufferSeconds) })}
            <strong>{t("settings.recording.bufferRam", { mb: formatNumber(ramMb) })}</strong>. {t("onboarding.length.trimLater")}
          </small>
        {/if}
      {:else}
        <h1>{t("onboarding.folder.title")}</h1>
        <p class="muted">{t("onboarding.folder.intro")}</p>
        <div class="folder">
          <code class="path" title={outputDir}>{outputDir}</code>
          <button class="btn" onclick={chooseFolder}>{t("common.changeDots")}</button>
        </div>
        {#if problem?.step === "folder"}
          <small class="error">{problem.message}</small>
        {:else if outputDir === initial.outputDir}
          <small class="help">{t("onboarding.folder.default")}</small>
        {/if}
      {/if}
    </section>

    <footer>
      <button
        class="btn btn-ghost"
        onclick={() => (step === "shortcut" && leaveShortcut(), goTo(stepIndex - 1))}
        disabled={stepIndex === 0 || saving || applying}
      >
        {t("common.back")}
      </button>
      <span class="spacer"></span>
      <button class="btn" onclick={skip} disabled={saving || applying}>{t("onboarding.skip")}</button>
      <button class="btn btn-primary" onclick={next} disabled={saving || capturing || applying}>
        {#if saving}<span class="spinner"></span> {t("common.saving")}{:else if last}{t("onboarding.finish")}{:else}{t("onboarding.next")}{/if}
      </button>
    </footer>
  </div>
</div>

<style>
  .screen {
    display: grid;
    place-items: center;
    min-height: 100%;
    padding: 2rem;
    background:
      radial-gradient(36rem 28rem at 0% 0%, color-mix(in srgb, var(--accent) 30%, transparent), transparent 65%),
      var(--bg);
  }

  .card {
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
    width: min(34rem, 100%);
    padding: 1.75rem;
    border: 1px solid var(--border);
    border-radius: 18px;
    background: var(--surface);
    box-shadow: 0 24px 60px -24px rgba(0, 0, 0, 0.6);
  }

  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.6rem;
  }

  header .brand {
    margin-right: auto;
    white-space: nowrap;
  }

  .language {
    width: auto;
    padding-block: 0.3rem;
    font-size: 0.85rem;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    font-family: var(--font-display);
    font-weight: 700;
  }

  .logo {
    display: grid;
    place-items: center;
    width: 2.1rem;
    height: 2.1rem;
    border-radius: 10px;
    background: linear-gradient(145deg, var(--accent-hover), color-mix(in srgb, var(--accent) 88%, #000));
    color: #fff;
  }

  .steps {
    display: flex;
    gap: 0.5rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .steps li {
    display: flex;
    flex: 1;
    align-items: center;
    gap: 0.45rem;
    padding-top: 0.6rem;
    border-top: 3px solid var(--surface-3);
    color: var(--text-faint);
    font-size: 0.85rem;
  }

  .steps li.done,
  .steps li.current {
    border-top-color: var(--accent);
    color: var(--text);
  }

  .num {
    display: grid;
    place-items: center;
    width: 1.3rem;
    height: 1.3rem;
    border-radius: 50%;
    background: var(--surface-3);
    font-size: 0.75rem;
    font-weight: 700;
  }

  .current .num,
  .done .num {
    background: var(--accent);
    color: #fff;
  }

  .body {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    min-height: 12rem;
  }

  h1 {
    font-size: 1.5rem;
    font-weight: 750;
  }

  .body p {
    margin: 0 0 0.5rem;
  }

  .hotkey {
    display: flex;
    align-items: center;
    gap: 1.25rem;
    min-height: 4rem;
  }

  .capture {
    flex: 1;
    padding: 0.7rem 1rem;
    border: 1px dashed var(--accent);
    border-radius: 12px;
    background: var(--accent-soft);
    font-weight: 600;
    outline: none;
    animation: pulse 1.4s ease-in-out infinite;
  }

  @keyframes pulse {
    50% {
      border-color: transparent;
    }
  }

  .choices {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .chip {
    padding: 0.55rem 1rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }

  .chip:hover {
    background: var(--surface-3);
  }

  .chip.on {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent-text);
  }

  .folder {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    min-width: 0;
  }

  .path {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    padding: 0.6rem 0.8rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg);
    font-size: 0.88rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .help {
    color: var(--text-muted);
  }

  .error {
    color: var(--danger);
  }

  footer {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .spacer {
    flex: 1;
  }

  .displays {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
  }

  .display {
    display: flex;
    flex: 1 1 9rem;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.25rem;
    padding: 0.8rem;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .display:hover {
    background: var(--surface-3);
  }

  .display.on {
    border-color: var(--accent);
    background: var(--accent-soft);
  }

  .display small {
    color: var(--text-muted);
  }

  .display-shape {
    display: grid;
    place-items: center;
    width: 4.5rem;
    max-height: 3.2rem;
    margin-bottom: 0.35rem;
    border: 2px solid var(--border-strong, var(--border));
    border-radius: 6px;
    color: var(--text-faint);
  }

  .display.on .display-shape {
    border-color: var(--accent);
    color: var(--accent-text);
  }

  .test {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 0.8rem;
    border: 1px dashed var(--border);
    border-radius: 12px;
    background: var(--bg);
  }

  .test video {
    width: 100%;
    max-height: 14rem;
    border-radius: 8px;
    background: #000;
  }

  .test-wait {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin: 0;
    color: var(--text-muted);
  }

  .test-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }
</style>
