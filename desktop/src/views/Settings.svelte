<script lang="ts">
  import Select from "../components/Select.svelte";
  import { chooseLanguage, LANGUAGES, languageSetting, t, formatNumber } from "../lib/i18n.svelte";
  import { onDestroy, tick, untrack } from "svelte";
  import { cached, refresh } from "../lib/cache";
  import { open as openDialog } from "@tauri-apps/plugin-dialog";
  import {
    api,
    errorCode,
    errorFields,
    errorMessage,
    nameOf,
    type Account,
    type FeedbackKind,
    type Person,
    type SessionInfo,
    type ShortcutApp,
    type AudioDevice,
    type Display,
    type HotkeyStatus,
    type InputCaptureStatus,
    type MyStorage,
    type Quality,
    type Resolution,
    type Settings,
    type SettingsSaved,
    type UpdateCheck,
  } from "../lib/api";
  import { bufferLabel, formatSize, hotkeyLabel, relativeDate } from "../lib/format";
  import { acceleratorFromKeydown } from "../lib/hotkey";
  import {
    BITRATE_KBPS_MAX,
    BITRATE_KBPS_MIN,
    BUFFER_SECONDS_MAX,
    BUFFER_SECONDS_MIN,
    CLEANUP_DAYS_MAX,
    CLEANUP_DAYS_MIN,
    EDITOR_CACHE_GB_MAX,
    EDITOR_CACHE_GB_MIN,
    INPUT_GROUP_COMMAND,
    PRESET_KBPS,
    bitrateKbps,
    inputCaptureLine,
    parseAppList,
    estimateRamMb,
    sameSettings,
    validateSettings,
    errorStillShowing,
  } from "../lib/settings";
  import { toast } from "../lib/toasts.svelte";
  import Icon from "../components/Icon.svelte";
  import Modal from "../components/Modal.svelte";
  import Keys from "../components/Keys.svelte";
  import ResourcesPanel from "../components/ResourcesPanel.svelte";
  import FeedbackDialog from "../components/FeedbackDialog.svelte";
  import MoveClipsDialog from "../components/MoveClipsDialog.svelte";
  import Avatar from "../components/Avatar.svelte";
  import AvatarCropDialog from "../components/AvatarCropDialog.svelte";
  import { pickProfilePicture } from "../lib/thumbnailImage";
  import WhatsNew from "../components/WhatsNew.svelte";
  import RecoveryCodesDialog from "../components/RecoveryCodesDialog.svelte";
  import { save as saveDialog } from "@tauri-apps/plugin-dialog";
  import { noticeText } from "../lib/notices";
  import { openProfile } from "../lib/profiles.svelte";
  import type { UserNotice } from "../lib/api";
  import { CHANGELOG } from "../lib/changelog";

  let {
    active = true,
    settings,
    account,
    hotkeyStatus,
    onsaved,
    onlogout,
    onaccount,
    onappearance,
    dirty = $bindable(false),
  }: {
    /** This is the screen shown (it's kept alive, hidden, while another one is). */
    active?: boolean;
    /** The saved settings. */
    settings: Settings;
    account: Account;
    /** The shortcut as the system reports it, or why it isn't working. */
    hotkeyStatus: HotkeyStatus;
    /** After a save: the new settings and, if the shortcut was rebound, how the system shows it. */
    onsaved: (settings: Settings, result: SettingsSaved) => void;
    /** Log out (the app asks first when a change couldn't be saved). */
    onlogout: () => void;
    /** The account changed (a new display name). */
    onaccount: (account: Account) => void;
    /** Open the Appearance screen (colours, themes, frames and banners). */
    onappearance: () => void;
    /** A change that can't be saved (a field to fix, or a failed save), for the app's "Discard changes?" guard. */
    dirty?: boolean;
  } = $props();

  const TAKEN = () => t("settings.hotkeyTaken");

  const RESOLUTIONS = $derived<{ value: Resolution; label: string }[]>([
    { value: "p720", label: "720p (1280 × 720)" },
    { value: "p1080", label: "1080p (1920 × 1080)" },
    { value: "p1440", label: "1440p (2560 × 1440)" },
    { value: "native", label: t("settings.resolutionNative") },
  ]);

  const CHANNELS = $derived<{ value: Settings["updateChannel"]; label: string }[]>([
    { value: "stable", label: t("settings.updateChannelStable") },
    { value: "dev", label: t("settings.updateChannelDev") },
  ]);
  const QUALITIES = $derived<{ value: Quality; label: string }[]>([
    { value: "low", label: t("settings.qualityLow", { mbps: PRESET_KBPS.low / 1000 }) },
    { value: "medium", label: t("settings.qualityMedium", { mbps: PRESET_KBPS.medium / 1000 }) },
    { value: "high", label: t("settings.qualityHigh", { mbps: PRESET_KBPS.high / 1000 }) },
    { value: "custom", label: t("settings.qualityCustom") },
  ]);

  // Settings → General: the language applies and saves at once, through its own command.
  function pickLanguage(value: string) {
    chooseLanguage(value, api.setLanguage).catch((e) => toast(errorMessage(e), "error"));
  }

  // svelte-ignore state_referenced_locally
  let draft = $state<Settings>({ ...settings });
  let saving = $state(false);
  /** Problems from the last failed save, with the draft they were found in. */
  // svelte-ignore state_referenced_locally
  let saveErrors = $state<{ errors: Record<string, string>; draft: Settings }>({ errors: {}, draft: settings });
  /** The problems still showing: one disappears as soon as its field is edited. */
  const fieldErrors = $derived(
    Object.fromEntries(
      Object.entries(saveErrors.errors).filter(([field]) => errorStillShowing(field, draft, saveErrors.draft)),
    ) as Record<string, string>,
  );
  function setErrors(errors: Record<string, string>) {
    saveErrors = { errors, draft: $state.snapshot(draft) };
    // Show the first tab that needs fixing, once; the user can still move between tabs.
    const first = Object.keys(errors)[0];
    if (first && !Object.keys(errors).some((f) => tabOf(f) === tab)) tab = tabOf(first);
  }
  /** A shortcut problem from the last save (e.g. taken), shown in the Hotkey section. */
  let hotkeyProblem = $state<string | null>(null);

  // What the system and server report, shown at once from the last answer (see cache.ts) and
  // refreshed quietly whenever this screen is shown. A "failed" note shows only with no answer at all.
  type AppInfo = Awaited<ReturnType<typeof api.appInfo>>;
  let info = $state(cached<AppInfo>("appInfo"));
  /** Settings → About → What's new: every version's patch notes. */
  let notesOpen = $state(false);
  let displays = $state<Display[] | null>(cached<Display[]>("displays") ?? null);
  let displaysFailed = $state(false);
  let mics = $state<AudioDevice[] | null>(cached<AudioDevice[]>("mics") ?? null);
  let micsFailed = $state(false);
  let folderSize = $state(cached<number>("folderSize"));
  let folderSizeFailed = $state(false);
  let storage = $state(cached<MyStorage>("storage"));
  let storageFailed = $state(false);

  /** Which shortcut is being recorded. */
  let capturing = $state<"hotkey" | "screenshotHotkey" | "recordHotkey" | null>(null);
  let captureHint = $state<string | null>(null);
  let captureBox = $state<HTMLDivElement>();

  // Changes save by themselves a moment after the last one, and at once when the screen is left.
  // The server address isn't edited here (logging in changes it).
  const pending = $derived(!sameSettings({ ...draft, serverUrl: settings.serverUrl }, settings));
  const invalid = $derived(validateSettings(draft).length > 0);
  /** The last save failed for a reason other than a field (shown with Try again). */
  let saveFailed = $state(false);
  /** "Saved" shows for a moment after a save. */
  let justSaved = $state(false);
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let savedTimer: ReturnType<typeof setTimeout> | null = null;
  $effect(() => {
    dirty = pending && (invalid || saveFailed);
  });
  $effect(() => {
    if (!pending) return;
    $state.snapshot(draft);
    untrack(() => {
      saveFailed = false;
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(flushSave, 800);
    });
  });
  function flushSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    if (pending && !saving && !saveFailed) void save();
  }
  $effect(() => {
    if (!active) untrack(flushSave);
  });
  onDestroy(flushSave);

  const ramMb = $derived(estimateRamMb(bitrateKbps(draft), draft.bufferSeconds || 0));
  /** How far along its track the buffer slider is, 0–100. */
  const bufferFill = $derived(
    Math.min(100, Math.max(0, (((draft.bufferSeconds || 0) - BUFFER_SECONDS_MIN) / (BUFFER_SECONDS_MAX - BUFFER_SECONDS_MIN)) * 100)),
  );

  /** The shortcut as shown: what the system reports, unless the user picked a new one. */
  const hotkeyChanged = $derived(draft.hotkey !== settings.hotkey);
  const hotkeyShown = $derived(
    hotkeyChanged ? hotkeyLabel(draft.hotkey) : (hotkeyStatus.display ?? hotkeyLabel(settings.hotkey)),
  );
  const screenshotShown = $derived(
    draft.screenshotHotkey !== settings.screenshotHotkey
      ? hotkeyLabel(draft.screenshotHotkey)
      : (hotkeyStatus.screenshotDisplay ?? hotkeyLabel(draft.screenshotHotkey)),
  );
  const recordShown = $derived(
    draft.recordHotkey !== settings.recordHotkey
      ? hotkeyLabel(draft.recordHotkey)
      : (hotkeyStatus.recordDisplay ?? hotkeyLabel(draft.recordHotkey)),
  );
  const hotkeyStatusError = $derived(
    hotkeyChanged || hotkeyStatus.display
      ? null
      : hotkeyStatus.errorCode === "hotkey_taken"
        ? TAKEN()
        : hotkeyStatus.error,
  );

  /** The saved display, even when it isn't connected now, so the choice isn't silently lost. */
  const missingDisplay = $derived(
    draft.displayId && displays && !displays.some((d) => d.id === draft.displayId) ? draft.displayId : null,
  );
  const missingMic = $derived(
    draft.micDeviceId && mics && !mics.some((m) => m.id === draft.micDeviceId) ? draft.micDeviceId : null,
  );

  // Settings → Hotkey: running overlays that bring shortcuts of their own.
  let shortcutApps = $state<ShortcutApp[]>([]);
  function refreshShortcutApps() {
    api.shortcutApps().then((apps) => (shortcutApps = apps)).catch(() => {});
  }
  const clashingApps = $derived(shortcutApps.filter((a) => a.clashes.length > 0));
  const otherApps = $derived(shortcutApps.filter((a) => a.clashes.length === 0));

  // Settings → Account: the picture (cropped in a dialog), the name friends see, and the password.
  let cropping = $state<string | null>(null);
  async function choosePicture() {
    try {
      cropping = await pickProfilePicture();
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  // svelte-ignore state_referenced_locally
  let nameDraft = $state(account.customName ?? "");
  let savingName = $state(false);
  let nameError = $state<string | null>(null);
  const nameChanged = $derived(nameDraft.trim() !== (account.customName ?? ""));

  async function saveName(e: SubmitEvent) {
    e.preventDefault();
    savingName = true;
    nameError = null;
    try {
      const next = await api.updateProfile(nameDraft);
      nameDraft = next.customName ?? "";
      onaccount(next);
      toast(next.customName ? t("settings.nameShown", { name: next.displayName }) : t("settings.nameCleared"), "success");
    } catch (err) {
      nameError = errorMessage(err);
    } finally {
      savingName = false;
    }
  }

  let savingProfileVisibility = $state(false);
  async function setProfileVisibility(v: "friends" | "public") {
    if (v === account.profileVisibility) return;
    savingProfileVisibility = true;
    try {
      onaccount(await api.setProfileVisibility(v));
      toast(v === "public" ? t("settings.profilePublic") : t("settings.profileFriends"), "success");
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      savingProfileVisibility = false;
    }
  }

  let savingShowFavorites = $state(false);
  async function setShowFavorites(show: boolean) {
    savingShowFavorites = true;
    try {
      onaccount(await api.setShowFavorites(show));
      toast(show ? t("settings.favoritesShown") : t("settings.favoritesHidden"), "success");
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      savingShowFavorites = false;
    }
  }

  let codesLeft = $state<number | null>(null);
  let codesPassword = $state("");
  let makingCodes = $state(false);
  let codesError = $state<string | null>(null);
  let newCodes = $state<string[] | null>(null);
  let sessions = $state<SessionInfo[] | null>(null);
  let blocked = $state<Person[] | null>(null);

  /** What admins did about your clips or account; null while loading (and on older servers). */
  let notices = $state<UserNotice[] | null>(null);
  let exporting = $state(false);
  let deletePassword = $state("");
  let deleteSure = $state(false);
  let deleting = $state(false);
  let deleteError = $state<string | null>(null);

  async function exportData() {
    exporting = true;
    try {
      const day = new Date().toISOString().slice(0, 10);
      const path = await saveDialog({ defaultPath: `klipt-${account.username}-${day}.json`, filters: [{ name: t("settings.data.jsonFile"), extensions: ["json"] }] });
      if (!path) return;
      await api.exportAccount(path);
      toast(t("settings.data.saved"), "success");
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      exporting = false;
    }
  }

  let zipping = $state(false);

  /** How many effects are downloaded here; null until asked (or when nothing to show). */
  let effectsHere = $state<{ count: number; shown: boolean } | null>(null);
  let removingEffects = $state(false);
  $effect(() => {
    untrack(() => {
      api
        .effectsStatus()
        .then((s) => (effectsHere = { count: s.localHash ? s.effects.length : 0, shown: !!(s.localHash || s.server) }))
        .catch(() => {});
    });
  });

  async function removeDownloadedEffects() {
    removingEffects = true;
    try {
      await api.removeDownloadedEffects();
      effectsHere = { count: 0, shown: true };
      toast(t("effects.removed"), "success");
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      removingEffects = false;
    }
  }

  async function downloadAllClips() {
    zipping = true;
    try {
      const day = new Date().toISOString().slice(0, 10);
      const path = await saveDialog({ defaultPath: `klipt-${account.username}-clips-${day}.zip`, filters: [{ name: t("settings.allClips.zipFile"), extensions: ["zip"] }] });
      if (!path) return;
      await api.downloadAllClips(path);
      toast(t("settings.allClips.saved"), "success");
    } catch (err) {
      toast(errorMessage(err), "error");
    } finally {
      zipping = false;
    }
  }

  async function deleteAccount(e: SubmitEvent) {
    e.preventDefault();
    if (!deletePassword || !deleteSure) return;
    deleting = true;
    deleteError = null;
    try {
      await api.deleteAccount(deletePassword);
      deletePassword = "";
      toast(t("settings.delete.done"), "success");
      onlogout();
    } catch (err) {
      deleteError = errorMessage(err);
    } finally {
      deleting = false;
    }
  }

  function loadAccountLists() {
    api.listNotices().then((n) => (notices = n)).catch(() => (notices = []));
    api.recoveryCodesLeft().then((r) => (codesLeft = r.left)).catch(() => {});
    api.listSessions().then((s) => (sessions = s)).catch(() => (sessions = []));
    api.listBlocks().then((b) => (blocked = b)).catch(() => (blocked = []));
  }

  $effect(() => {
    if (tab === "account") untrack(loadAccountLists);
  });

  async function makeCodes(e: SubmitEvent) {
    e.preventDefault();
    makingCodes = true;
    codesError = null;
    try {
      newCodes = (await api.makeRecoveryCodes(codesPassword)).codes;
      codesPassword = "";
      codesLeft = newCodes.length;
    } catch (err) {
      codesError = errorMessage(err);
    } finally {
      makingCodes = false;
    }
  }

  async function signOutSession(id: string) {
    try {
      await api.revokeSession(id);
      sessions = (sessions ?? []).filter((s) => s.id !== id);
      toast(t("settings.signedOutThere"), "success");
    } catch (err) {
      toast(errorMessage(err), "error");
    }
  }

  async function unblock(username: string) {
    try {
      await api.setBlocked(username, false);
      blocked = (blocked ?? []).filter((b) => b.username !== username);
      toast(t("settings.unblocked", { name: username }), "success");
    } catch (err) {
      toast(errorMessage(err), "error");
    }
  }

  let pw = $state({ current: "", next: "", again: "" });
  let changingPassword = $state(false);
  let passwordError = $state<string | null>(null);

  async function changePassword(e: SubmitEvent) {
    e.preventDefault();
    passwordError = null;
    if (!pw.current || !pw.next) {
      passwordError = t("settings.passwordFillIn");
      return;
    }
    if (pw.next.length < 8) {
      passwordError = t("settings.passwordShort");
      return;
    }
    if (pw.next !== pw.again) {
      passwordError = t("settings.passwordMismatch");
      return;
    }
    changingPassword = true;
    try {
      await api.changePassword(pw.current, pw.next);
      pw = { current: "", next: "", again: "" };
      toast(t("settings.passwordChanged"), "success");
    } catch (err) {
      passwordError = errorMessage(err);
    } finally {
      changingPassword = false;
    }
  }

  let feedbackKind = $state<FeedbackKind | null>(null);

  function openLogs() {
    api.openLogsFolder().catch((e) => toast(errorMessage(e), "error"));
  }

  function refreshAll() {
    if (!info) refresh("appInfo", api.appInfo).then((i) => (info = i)).catch(() => {});
    refresh("displays", api.listDisplays)
      .then((d) => ((displays = d), (displaysFailed = false)))
      .catch(() => {
        if (displays === null) (displays = []), (displaysFailed = true);
      });
    refresh("mics", api.listAudioDevices)
      .then((m) => ((mics = m), (micsFailed = false)))
      .catch(() => {
        if (mics === null) (mics = []), (micsFailed = true);
      });
    refresh("storage", api.myStorage)
      .then((st) => ((storage = st), (storageFailed = false)))
      .catch(() => (storageFailed = storage === undefined));
    refreshFolderSize();
    refreshShortcutApps();
  }

  function refreshFolderSize() {
    refresh("folderSize", api.clipsFolderSize)
      .then((b) => ((folderSize = b), (folderSizeFailed = false)))
      .catch(() => (folderSizeFailed = folderSize === undefined));
    api.localTrashSize().then((b) => (trashSize = b)).catch(() => (trashSize = undefined));
  }

  /** What Recently deleted takes on this PC (its videos in the clips folder's .trash). */
  let trashSize = $state<number | undefined>(undefined);
  let confirmEmptyTrash = $state(false);
  let emptyingTrash = $state(false);

  async function emptyTrash() {
    emptyingTrash = true;
    try {
      const ids = (await api.localTrash()).map((c) => c.id);
      const freed = await api.emptyLocalTrash(ids);
      toast(t("settings.trash.emptied", { size: formatSize(freed) }), "success");
      confirmEmptyTrash = false;
      refreshFolderSize();
    } catch (e) {
      toast(errorMessage(e), "error");
    } finally {
      emptyingTrash = false;
    }
  }

  $effect(() => {
    if (active) untrack(refreshAll);
  });

  // A save may have moved the clips folder: measure the new one.
  // svelte-ignore state_referenced_locally
  let measuredDir = settings.outputDir;
  $effect(() => {
    if (settings.outputDir !== measuredDir) {
      measuredDir = settings.outputDir;
      untrack(refreshFolderSize);
    }
  });

  function displayLabel(d: Display): string {
    return `${d.name} — ${d.width} × ${d.height}${d.primary ? ` (${t("settings.displayMain")})` : ""}`;
  }

  async function save() {
    const errors = validateSettings(draft);
    setErrors(Object.fromEntries(errors.map((e) => [e.field, e.message])));
    if (errors.length > 0) return;
    saving = true;
    saveFailed = false;
    hotkeyProblem = null;
    const oldFolder = settings.outputDir;
    const sent = $state.snapshot(draft);
    try {
      const result = await api.setSettings(sent);
      onsaved(result.settings, result);
      // A change made while this one was saving stays, and saves next.
      if (sameSettings($state.snapshot(draft), sent)) draft = { ...result.settings };
      setErrors({});
      justSaved = true;
      if (savedTimer) clearTimeout(savedTimer);
      savedTimer = setTimeout(() => (justSaved = false), 2000);
      if (result.recorderRestarted) toast(t("settings.restarted"), "success");
      if (result.settings.outputDir !== oldFolder) void offerMove(oldFolder);
    } catch (e) {
      const code = errorCode(e);
      if (code === "invalid_settings") {
        setErrors(Object.fromEntries(errorFields(e).map((f) => [f.field, f.message])));
      } else if (code === "hotkey_taken" || code === "hotkey_unavailable") {
        // Nothing was saved and the old shortcut still works. Keep the other changes.
        hotkeyProblem = code === "hotkey_taken" ? TAKEN() : errorMessage(e);
        toast(hotkeyProblem, "error");
        draft.hotkey = settings.hotkey;
      } else {
        saveFailed = true;
        toast(errorMessage(e), "error");
      }
    } finally {
      saving = false;
    }
  }

  function retrySave() {
    saveFailed = false;
    flushSave();
  }

  async function startCapture(target: "hotkey" | "screenshotHotkey" | "recordHotkey" = "hotkey") {
    capturing = target;
    captureHint = null;
    hotkeyProblem = null;
    await tick();
    captureBox?.focus();
  }

  function stopCapture() {
    capturing = null;
    captureHint = null;
  }

  function oncapturekey(e: KeyboardEvent) {
    e.preventDefault();
    e.stopPropagation();
    const result = acceleratorFromKeydown(e);
    switch (result.kind) {
      case "accel":
        if (capturing) draft[capturing] = result.accel;
        stopCapture();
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

  /** The clips left in the old folder after it changed, offered to move (null: nothing to ask). */
  let moveOffer = $state<{ from: string; count: number; bytes: number } | null>(null);

  async function offerMove(from: string) {
    try {
      const { count, bytes } = await api.clipsToMove(from);
      if (count > 0) moveOffer = { from, count, bytes };
    } catch (e) {
      toast(t("settings.oldFolderFailed", { reason: errorMessage(e) }), "error");
    }
  }

  async function chooseFolder() {
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        defaultPath: draft.outputDir || undefined,
        title: t("settings.chooseFolder"),
      });
      if (typeof picked === "string" && picked) {
        draft.outputDir = picked;
      }
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  const TABS = [
    { id: "recording", label: "settings.tab.recording", icon: "record" },
    { id: "audio", label: "settings.tab.audio", icon: "mic" },
    { id: "hotkey", label: "settings.tab.hotkey", icon: "keyboard" },
    { id: "clips", label: "settings.tab.clips", icon: "folder" },
    { id: "general", label: "settings.tab.general", icon: "sliders" },
    { id: "resources", label: "settings.tab.resources", icon: "pulse" },
    { id: "account", label: "settings.tab.account", icon: "user" },
    { id: "about", label: "settings.tab.about", icon: "info" },
  ] as const;
  type Tab = (typeof TABS)[number]["id"];
  let tab = $state<Tab>("recording");

  // Settings → Account is split in parts, one shown at a time.
  const ACCOUNT_TABS = [
    { id: "profile", label: "settings.accountTab.profile" },
    { id: "privacy", label: "settings.accountTab.privacy" },
    { id: "security", label: "settings.accountTab.security" },
    { id: "data", label: "settings.data.title" },
  ] as const;
  let accountTab = $state<(typeof ACCOUNT_TABS)[number]["id"]>("profile");

  // The input display's capture: what it's doing, asked every few seconds while the Recording
  // tab shows and the (saved) setting is on.
  let inputStatus = $state<InputCaptureStatus>("off");
  const inputLine = $derived(inputCaptureLine(inputStatus));
  $effect(() => {
    if (!active || tab !== "recording" || !settings.inputCapture) {
      inputStatus = "off";
      return;
    }
    let stopped = false;
    const poll = () =>
      api
        .inputCaptureStatus()
        .then((s) => {
          if (!stopped) inputStatus = s;
        })
        .catch(() => {});
    poll();
    const timer = setInterval(poll, 3000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  });

  async function copyInputCommand() {
    try {
      await api.copyText(INPUT_GROUP_COMMAND);
      toast(t("settings.recording.inputsCopied"), "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  // Settings → About: "Check for updates".
  let updateCheck = $state<{ checking: boolean; result: UpdateCheck | null; error: string | null; installing: boolean }>({
    checking: false,
    result: null,
    error: null,
    installing: false,
  });

  async function checkForUpdate() {
    Object.assign(updateCheck, { checking: true, result: null, error: null });
    try {
      updateCheck.result = await api.checkForUpdate();
    } catch (e) {
      updateCheck.error = errorMessage(e);
    } finally {
      updateCheck.checking = false;
    }
  }

  async function installFoundUpdate() {
    updateCheck.installing = true;
    try {
      await api.installUpdate(); // restarts Klipt when it succeeds
    } catch (e) {
      updateCheck.installing = false;
      toast(errorMessage(e), "error");
    }
  }

  async function copyFoundCommand(command: string) {
    try {
      await api.copyText(command);
      toast(t("settings.commandCopied"), "success");
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }

  const FIELD_TAB: Record<string, Tab> = {
    micEnabled: "audio",
    micDeviceId: "audio",
    voiceApps: "audio",
    hotkey: "hotkey",
    screenshotHotkey: "hotkey",
    recordHotkey: "hotkey",
    outputDir: "clips",
    cleanupDays: "clips",
    cleanupKinds: "clips",
    editorCacheGb: "clips",
    startWithOs: "general",
    saveSound: "general",
    saveNotification: "general",
    friendNotifications: "general",
    copyLinkOnUpload: "general",
    updateChannel: "about",
  };
  const tabOf = (field: string): Tab => FIELD_TAB[field] ?? "recording";
  const tabsWithErrors = $derived(new Set(Object.keys(fieldErrors).map(tabOf)));

  function onTabKey(e: KeyboardEvent, i: number) {
    const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    tab = TABS[(i + step + TABS.length) % TABS.length].id;
    document.getElementById(`tab-${tab}`)?.focus();
  }

  async function openFolder() {
    try {
      await api.openClipsFolder();
    } catch (e) {
      toast(errorMessage(e), "error");
    }
  }
</script>

<div class="settings">
  <header class="bar">
    <h1>{t("settings.title")}</h1>
    {#if saving}
      <span class="save-status" role="status"><span class="spinner"></span> {t("common.saving")}</span>
    {:else if pending && saveFailed}
      <span class="save-status failed" role="status">{t("settings.notSaved")}</span>
      <button class="btn" onclick={retrySave}>{t("common.tryAgain")}</button>
    {:else if pending && invalid}
      <span class="save-status failed" role="status">{t("settings.fixToSave")}</span>
    {:else if justSaved}
      <span class="save-status" role="status">✓ {t("settings.saved")}</span>
    {/if}
  </header>

  <!-- The header and section list stay put; only the section's content scrolls. -->
  <div class="body">
  <div class="tabs" role="tablist" aria-label={t("settings.sections")} aria-orientation="vertical">
    {#each TABS as tb, i (tb.id)}
      <button
        id="tab-{tb.id}"
        role="tab"
        class="tab"
        class:active={tab === tb.id}
        aria-selected={tab === tb.id}
        tabindex={tab === tb.id ? 0 : -1}
        onclick={() => (tab = tb.id)}
        onkeydown={(e) => onTabKey(e, i)}
      >
        <Icon name={tb.icon} size={18} />
        {t(tb.label)}
        {#if tabsWithErrors.has(tb.id)}<span class="tab-dot" aria-label={t("settings.needsFixing")}></span>{/if}
      </button>
    {/each}
  </div>

  <div class="scroll"><div class="inner">
  {#if Object.keys(fieldErrors).length > 0}
    <p class="form-error top-error" role="alert">{t("settings.fixFirst")}</p>
  {/if}
  <div class="sections" role="tabpanel" aria-labelledby="tab-{tab}">
    {#if tab === "recording"}
    <section>
      <h2>{t("settings.recording.title")}</h2>

      <fieldset class="row">
        <legend>{t("settings.recording.when")}</legend>
        <div class="choices">
          <label class="choice">
            <input type="radio" name="mode" value="always" bind:group={draft.recordingMode} />
            <span><strong>{t("settings.recording.always")}</strong><small>{t("settings.recording.alwaysHelp")}</small></span>
          </label>
          <label class="choice">
            <input type="radio" name="mode" value="whileGameRunning" bind:group={draft.recordingMode} />
            <span><strong>{t("settings.recording.whileGame")}</strong><small>{t("settings.recording.whileGameHelp")}</small></span>
          </label>
        </div>
      </fieldset>

      <div class="row">
        <span class="label" id="display-label">{t("settings.recording.display")}</span>
        <Select
          bind:value={draft.displayId}
          labelledby="display-label"
          disabled={displays === null}
          options={[
            { value: null, label: t("settings.recording.displayAuto") },
            ...(displays ?? []).map((d) => ({ value: d.id, label: displayLabel(d) })),
            ...(missingDisplay ? [{ value: missingDisplay, label: t("settings.recording.notConnected", { name: missingDisplay }) }] : []),
          ]}
        />
        {#if displays === null}
          <small class="help">{t("settings.recording.displaysLoading")}</small>
        {:else if displaysFailed}
          <small class="help">{t("settings.recording.displaysFailed")}</small>
        {/if}
      </div>

      <div class="grid">
        <div class="row">
          <span class="label" id="resolution-label">{t("settings.recording.resolution")}</span>
          <Select bind:value={draft.resolution} labelledby="resolution-label" options={RESOLUTIONS} />
          <small class="help">{t("settings.recording.resolutionHelp")}</small>
        </div>

        <fieldset class="row">
          <legend>{t("settings.recording.fps")}</legend>
          <div class="segmented" role="radiogroup" aria-label={t("settings.recording.fps")}>
            {#each [30, 60] as fps (fps)}
              <label class:active={draft.fps === fps}>
                <input type="radio" name="fps" value={fps} bind:group={draft.fps} />
                {fps} fps
              </label>
            {/each}
          </div>
          {#if fieldErrors.fps}<small class="error">{fieldErrors.fps}</small>{/if}
        </fieldset>
      </div>

      <div class="grid">
        <div class="row">
          <span class="label" id="quality-label">{t("settings.recording.quality")}</span>
          <Select bind:value={draft.quality} labelledby="quality-label" options={QUALITIES} />
        </div>

        {#if draft.quality === "custom"}
          <label class="row">
            <span class="label">{t("settings.recording.bitrate")}</span>
            <input
              class="input"
              type="number"
              min={BITRATE_KBPS_MIN}
              max={BITRATE_KBPS_MAX}
              step="500"
              bind:value={draft.customBitrateKbps}
              aria-invalid={!!fieldErrors.customBitrateKbps}
            />
            {#if fieldErrors.customBitrateKbps}
              <small class="error">{fieldErrors.customBitrateKbps}</small>
            {:else}
              <small class="help">{t("settings.recording.bitrateHelp")}</small>
            {/if}
          </label>
        {/if}
      </div>

      <div class="row">
        <label class="label" for="buffer-seconds">{t("settings.recording.buffer")}</label>
        <div class="buffer">
          <input
            class="range"
            type="range"
            min={BUFFER_SECONDS_MIN}
            max={BUFFER_SECONDS_MAX}
            step="5"
            bind:value={draft.bufferSeconds}
            style:--fill="{bufferFill}%"
            aria-label={t("settings.recording.bufferAria")}
          />
          <input
            id="buffer-seconds"
            class="input seconds"
            type="number"
            min={BUFFER_SECONDS_MIN}
            max={BUFFER_SECONDS_MAX}
            bind:value={draft.bufferSeconds}
            aria-invalid={!!fieldErrors.bufferSeconds}
          />
          <span class="muted">{t("common.seconds")}</span>
        </div>
        {#if fieldErrors.bufferSeconds}
          <small class="error">{fieldErrors.bufferSeconds}</small>
        {:else}
          <small class="help">
            {t("settings.recording.bufferHelp", { length: bufferLabel(draft.bufferSeconds || 0) })}
            <strong>{t("settings.recording.bufferRam", { mb: formatNumber(ramMb) })}</strong>.
          </small>
        {/if}
      </div>

      <label class="toggle">
        <input type="checkbox" role="switch" bind:checked={draft.inputCapture} />
        <span class="switch" aria-hidden="true"></span>
        <span
          ><strong>{t("settings.recording.inputs")}</strong><small>{t("settings.recording.inputsHelp")}</small></span
        >
      </label>
      {#if inputLine && draft.inputCapture}
        <div class="input-status">
          <small>{t(inputLine.key)}</small>
          {#if inputLine.command}
            <div class="input-command">
              <code>{inputLine.command}</code>
              <button type="button" class="btn btn-sm" onclick={copyInputCommand}>{t("common.copy")}</button>
            </div>
            <small class="muted">{t("settings.recording.inputsNoAccessNote")}</small>
          {/if}
        </div>
      {/if}
    </section>

    {:else if tab === "audio"}
    <section>
      <h2>{t("settings.audio.title")}</h2>
      <p class="intro muted">{t("settings.audio.intro")}</p>
      <label class="toggle">
        <input type="checkbox" role="switch" bind:checked={draft.micEnabled} />
        <span class="switch" aria-hidden="true"></span>
        <span><strong>{t("settings.audio.mic")}</strong><small>{t("settings.audio.micHelp")}</small></span>
      </label>
      <div class="row">
        <span class="label" id="mic-label">{t("settings.audio.microphone")}</span>
        <Select
          bind:value={draft.micDeviceId}
          labelledby="mic-label"
          disabled={!draft.micEnabled || mics === null}
          options={[
            { value: null, label: t("settings.audio.defaultMic") },
            ...(mics ?? []).map((m) => ({ value: m.id, label: m.name })),
            ...(missingMic ? [{ value: missingMic, label: t("settings.audio.unavailableMic") }] : []),
          ]}
        />
        {#if micsFailed}
          <small class="help">{t("settings.audio.micsFailed")}</small>
        {/if}
      </div>
      {#if info}
        {#if info.platform === "linux"}
          <label class="row">
            <span class="label">{t("settings.audio.voiceApps")}</span>
            <input
              class="input"
              value={draft.voiceApps.join(", ")}
              onchange={(e) => (draft.voiceApps = parseAppList(e.currentTarget.value))}
              placeholder="discord, vesktop"
              aria-invalid={!!fieldErrors.voiceApps}
            />
            {#if fieldErrors.voiceApps}
              <small class="error">{fieldErrors.voiceApps}</small>
            {:else}
              <small class="help">{t("settings.audio.voiceAppsHelp")}</small>
            {/if}
          </label>
        {/if}
      {/if}
    </section>

    {:else if tab === "hotkey"}
    <section>
      <h2>{t("settings.hotkey.title")}</h2>
      <p class="intro muted">{t("settings.hotkey.intro")}</p>
      <div class="hotkey">
        {#if capturing === "hotkey"}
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
          <button class="btn" onclick={() => startCapture("hotkey")} disabled={!!capturing}>{t("common.change")}</button>
        {/if}
      </div>
      {#if capturing === "hotkey"}
        <small class={captureHint ? "error" : "help"}>
          {captureHint ?? t("settings.hotkey.captureHelp")}
        </small>
      {:else if hotkeyProblem}
        <small class="error">{hotkeyProblem}</small>
      {:else if fieldErrors.hotkey}
        <small class="error">{fieldErrors.hotkey}</small>
      {:else if hotkeyChanged}
        <small class="help">{t("settings.hotkey.onSave")}</small>
      {:else if hotkeyStatusError}
        <small class="error">{hotkeyStatusError}</small>
      {/if}
      {#each clashingApps as app (app.name)}
        <div class="clash" role="alert">
          <Icon name="alert" size={16} />
          <span>
            <strong>{app.name}</strong> {t("settings.hotkey.clashUses")}
            {#each app.clashes as key, i (key)}{i > 0 ? ", " : ""}<Keys shortcut={hotkeyLabel(key)} />{/each}. {t("settings.hotkey.clashOnlyOne", { app: app.name })}
          </span>
        </div>
      {/each}
      {#if otherApps.length}
        <small class="help apps-hint">
          {t("settings.hotkey.otherApps")}
          {#each otherApps as app, i (app.name)}{i > 0 ? "; " : ""}<strong>{app.name}</strong>
            ({app.shortcuts.map(hotkeyLabel).join(", ")}){/each}.
        </small>
      {/if}
    </section>

    <section>
      <h2>{t("settings.screenshot.title")}</h2>
      <p class="intro muted">{t("settings.screenshot.intro")}</p>
      <div class="hotkey">
        {#if capturing === "screenshotHotkey"}
          <div
            class="capture"
            tabindex="0"
            role="textbox"
            aria-label={t("settings.screenshot.pressNew")}
            bind:this={captureBox}
            onkeydown={oncapturekey}
            onblur={stopCapture}
          >
            {t("settings.hotkey.pressNewDots")}
          </div>
          <button class="btn" onmousedown={(e) => e.preventDefault()} onclick={stopCapture}>{t("common.cancel")}</button>
        {:else}
          {#if draft.screenshotHotkey}
            <span class="keycaps"><Keys shortcut={screenshotShown} size="lg" /></span>
          {:else}
            <span class="muted">{t("settings.hotkey.none")}</span>
          {/if}
          <button class="btn" onclick={() => startCapture("screenshotHotkey")} disabled={!!capturing}>
            {draft.screenshotHotkey ? t("common.change") : t("settings.hotkey.set")}
          </button>
          {#if draft.screenshotHotkey}
            <button class="btn btn-ghost" onclick={() => (draft.screenshotHotkey = "")}>{t("settings.hotkey.turnOff")}</button>
          {/if}
        {/if}
      </div>
      {#if capturing === "screenshotHotkey"}
        <small class={captureHint ? "error" : "help"}>
          {captureHint ?? t("settings.hotkey.captureHelp")}
        </small>
      {:else if fieldErrors.screenshotHotkey}
        <small class="error">{fieldErrors.screenshotHotkey}</small>
      {:else if draft.screenshotHotkey !== settings.screenshotHotkey}
        <small class="help">{t("settings.hotkey.onSave")}</small>
      {:else if hotkeyStatus.screenshotError}
        <small class="error">{hotkeyStatus.screenshotError}</small>
      {/if}
    </section>

    <section>
      <h2>{t("settings.record.title")}</h2>
      <p class="intro muted">{t("settings.record.intro")}</p>
      <div class="hotkey">
        {#if capturing === "recordHotkey"}
          <div
            class="capture"
            tabindex="0"
            role="textbox"
            aria-label={t("settings.record.pressNew")}
            bind:this={captureBox}
            onkeydown={oncapturekey}
            onblur={stopCapture}
          >
            {t("settings.hotkey.pressNewDots")}
          </div>
          <button class="btn" onmousedown={(e) => e.preventDefault()} onclick={stopCapture}>{t("common.cancel")}</button>
        {:else}
          {#if draft.recordHotkey}
            <span class="keycaps"><Keys shortcut={recordShown} size="lg" /></span>
          {:else}
            <span class="muted">{t("settings.hotkey.none")}</span>
          {/if}
          <button class="btn" onclick={() => startCapture("recordHotkey")} disabled={!!capturing}>
            {draft.recordHotkey ? t("common.change") : t("settings.hotkey.set")}
          </button>
          {#if draft.recordHotkey}
            <button class="btn btn-ghost" onclick={() => (draft.recordHotkey = "")}>{t("settings.hotkey.turnOff")}</button>
          {/if}
        {/if}
      </div>
      {#if capturing === "recordHotkey"}
        <small class={captureHint ? "error" : "help"}>
          {captureHint ?? t("settings.hotkey.captureHelp")}
        </small>
      {:else if fieldErrors.recordHotkey}
        <small class="error">{fieldErrors.recordHotkey}</small>
      {:else if draft.recordHotkey !== settings.recordHotkey}
        <small class="help">{t("settings.hotkey.onSave")}</small>
      {:else if hotkeyStatus.recordError}
        <small class="error">{hotkeyStatus.recordError}</small>
      {/if}
    </section>

    {:else if tab === "clips"}
    <section>
      <h2>{t("settings.folder.title")}</h2>
      <div class="folder">
        <code class="path" title={draft.outputDir}>{draft.outputDir}</code>
        <button class="btn" onclick={chooseFolder}>{t("common.changeDots")}</button>
        <button class="btn btn-ghost" onclick={openFolder} disabled={draft.outputDir !== settings.outputDir}>
          <Icon name="folder" size={16} /> {t("settings.folder.open")}
        </button>
      </div>
      {#if fieldErrors.outputDir}<small class="error">{fieldErrors.outputDir}</small>{/if}
      {#if draft.outputDir === settings.outputDir}
        <p class="muted folder-size">
          {#if folderSize !== undefined}
            {t("settings.folder.takes")} <strong>{formatSize(folderSize)}</strong>.
          {:else if folderSizeFailed}
            {t("settings.folder.measureFailed")}
          {:else}
            {t("settings.folder.measuring")}
          {/if}
        </p>
        {#if trashSize}
          <p class="muted folder-size">
            {t("settings.trash.size")} <strong>{formatSize(trashSize)}</strong>.
            <button class="btn btn-sm btn-ghost" onclick={() => (confirmEmptyTrash = true)}>
              <Icon name="trash" size={14} /> {t("settings.trash.empty")}
            </button>
          </p>
        {/if}
      {/if}
    </section>

    {#if confirmEmptyTrash}
      <Modal title={t("settings.trash.empty")} onclose={() => (confirmEmptyTrash = false)}>
        <p>{t("settings.trash.confirm")}</p>
        {#snippet footer()}
          <button class="btn" onclick={() => (confirmEmptyTrash = false)} disabled={emptyingTrash}>{t("common.cancel")}</button>
          <button class="btn btn-danger" onclick={emptyTrash} disabled={emptyingTrash}>
            {#if emptyingTrash}<span class="spinner"></span>{/if}
            {t("settings.trash.empty")}
          </button>
        {/snippet}
      </Modal>
    {/if}

    <section>
      <h2>{t("settings.cleanup.title")}</h2>
      <label class="toggle">
        <input type="checkbox" role="switch" bind:checked={draft.cleanupEnabled} />
        <span class="switch" aria-hidden="true"></span>
        <span>
          <strong>{t("settings.cleanup.enable")}</strong>
          <small>{t("settings.cleanup.enableHelp")}</small>
        </span>
      </label>
      <div class="cleanup-options" class:off={!draft.cleanupEnabled}>
      <div class="row">
        <label class="label" for="cleanup-days">{t("settings.cleanup.olderThan")}</label>
        <div class="days">
          <input
            id="cleanup-days"
            class="input seconds"
            type="number"
            min={CLEANUP_DAYS_MIN}
            max={CLEANUP_DAYS_MAX}
            bind:value={draft.cleanupDays}
            aria-invalid={!!fieldErrors.cleanupDays}
          />
          <span class="muted">{t("common.days")}</span>
        </div>
        {#if fieldErrors.cleanupDays}<small class="error">{fieldErrors.cleanupDays}</small>{/if}
      </div>
      <fieldset class="row">
        <legend>{t("settings.cleanup.kinds")}</legend>
        <div class="choices">
          <label class="choice">
            <input type="checkbox" bind:checked={draft.cleanupLocal} />
            <span><strong>{t("settings.cleanup.local")}</strong><small>{t("settings.cleanup.localHelp")}</small></span>
          </label>
          <label class="choice">
            <input type="checkbox" bind:checked={draft.cleanupUploaded} />
            <span><strong>{t("settings.cleanup.uploaded")}</strong><small>{t("settings.cleanup.uploadedHelp")}</small></span>
          </label>
          <label class="choice">
            <input type="checkbox" bind:checked={draft.cleanupFavorites} />
            <span><strong>{t("settings.cleanup.favorites")}</strong></span>
          </label>
        </div>
        {#if fieldErrors.cleanupKinds}<small class="error">{fieldErrors.cleanupKinds}</small>{/if}
      </fieldset>
      </div>
    </section>

    <section>
      <h2>{t("settings.editor.title")}</h2>
      <div class="row">
        <label class="label" for="editor-cache">{t("settings.editor.cache")}</label>
        <div class="days">
          <input
            id="editor-cache"
            class="input seconds"
            type="number"
            step="0.5"
            min={EDITOR_CACHE_GB_MIN}
            max={EDITOR_CACHE_GB_MAX}
            bind:value={draft.editorCacheGb}
            aria-invalid={!!fieldErrors.editorCacheGb}
          />
          <span class="muted">GB</span>
        </div>
        <small class="muted">{t("settings.editor.cacheHelp")}</small>
        {#if fieldErrors.editorCacheGb}<small class="error">{fieldErrors.editorCacheGb}</small>{/if}
      </div>
    </section>

    {#if effectsHere?.shown}
      <section>
        <h2>{t("effects.settingsTitle")}</h2>
        <p class="intro muted">{effectsHere.count ? t("effects.settingsHave", { count: effectsHere.count }) : t("effects.settingsNone")}</p>
        {#if effectsHere.count}
          <div class="help-actions">
            <button class="btn" onclick={removeDownloadedEffects} disabled={removingEffects}>
              {#if removingEffects}<span class="spinner"></span>{:else}<Icon name="trash" size={16} />{/if} {t("effects.removeDownloaded")}
            </button>
          </div>
        {/if}
      </section>
    {/if}

    {:else if tab === "general"}
    <section>
      <h2>{t("settings.general.title")}</h2>
      <div class="row">
        <span class="label" id="language-label">{t("settings.general.language")}</span>
        <Select
          value={languageSetting() as string}
          labelledby="language-label"
          options={[
            { value: "system", label: t("settings.general.languageSystem") },
            ...LANGUAGES.map((l) => ({ value: l.code as string, label: l.name })),
          ]}
          onchange={pickLanguage}
        />
      </div>
      <label class="toggle">
        <input type="checkbox" role="switch" bind:checked={draft.startWithOs} />
        <span class="switch" aria-hidden="true"></span>
        <span><strong>{t("settings.general.startWithOs")}</strong><small>{t("settings.general.startWithOsHelp")}</small></span>
      </label>
      <label class="toggle">
        <input type="checkbox" role="switch" bind:checked={draft.saveSound} />
        <span class="switch" aria-hidden="true"></span>
        <span><strong>{t("settings.general.saveSound")}</strong></span>
      </label>
      <label class="toggle">
        <input type="checkbox" role="switch" bind:checked={draft.saveNotification} />
        <span class="switch" aria-hidden="true"></span>
        <span><strong>{t("settings.general.saveNotification")}</strong></span>
      </label>
      <label class="toggle">
        <input type="checkbox" role="switch" bind:checked={draft.friendNotifications} />
        <span class="switch" aria-hidden="true"></span>
        <span><strong>{t("settings.general.friendNotifications")}</strong><small>{t("settings.general.friendNotificationsHelp")}</small></span>
      </label>
      <label class="toggle">
        <input type="checkbox" role="switch" bind:checked={draft.copyLinkOnUpload} />
        <span class="switch" aria-hidden="true"></span>
        <span
          ><strong>{t("settings.general.copyLink")}</strong><small
            >{t("settings.general.copyLinkHelp")}</small
          ></span
        >
      </label>
    </section>

    {:else if tab === "resources"}
    <ResourcesPanel />

    {:else if tab === "account"}
    <header class="account-head {account.looks?.banner ? `has-banner banner-${account.looks.banner}` : ''}">
      <Avatar name={account.displayName} url={account.avatarUrl} frame={account.looks?.frame} size={64} />
      <div class="account-who">
        <h2>{account.displayName}</h2>
        <p class="muted">@{account.username} · <code>{account.serverUrl}</code></p>
        <p class="muted account-storage">
          {t("settings.account.storage")}:
          {#if storage}
            {[t("common.clipCount", { count: storage.clips }), storage.gifs ? t("settings.gifCount", { count: storage.gifs }) : null, formatSize(storage.bytes)].filter(Boolean).join(" · ")}
          {:else if storageFailed}
            {t("settings.account.unreachable")}
          {:else}
            …
          {/if}
        </p>
      </div>
      <div class="account-head-actions">
        <button class="btn" onclick={() => openProfile(account.username)}><Icon name="user" size={16} /> {t("nav.yourProfile")}</button>
        <button class="btn btn-ghost" onclick={onlogout}><Icon name="logout" size={16} /> {t("common.logOut")}</button>
      </div>
    </header>

    {#if notices && notices.length > 0}
    <section class="notices">
      <h2>{t("notices.title")}</h2>
      <ul class="notice-list">
        {#each notices as n (n.id)}
          <li>
            {noticeText(n)}
            <small class="muted">{relativeDate(new Date(n.createdAt), Date.now())}</small>
          </li>
        {/each}
      </ul>
      <p class="intro muted">{t("notices.appeal")}</p>
    </section>
    {/if}

    <div class="segmented account-tabs" role="tablist" aria-label={t("settings.account.sections")}>
      {#each ACCOUNT_TABS as at (at.id)}
        <button role="tab" class:active={accountTab === at.id} aria-selected={accountTab === at.id} onclick={() => (accountTab = at.id)}>
          {t(at.label)}
          {#if at.id === "security" && codesLeft === 0}<span class="account-dot" title={t("settings.account.noCodes")} aria-label={t("settings.account.noCodes")}></span>{/if}
        </button>
      {/each}
    </div>

    {#if accountTab === "profile"}
    <section>
      <h2>{t("settings.picture.title")}</h2>
      <div class="picture-row">
        <Avatar name={account.displayName} url={account.avatarUrl} frame={account.looks?.frame} size={56} />
        <div class="picture-text">
          <p class="muted">{t("settings.picture.intro")}</p>
          <div class="help-actions">
            <button class="btn btn-primary" onclick={choosePicture}>{t("settings.picture.change")}</button>
          </div>
        </div>
      </div>
    </section>

    <section>
      <h2>{t("settings.name.title")}</h2>
      <p class="intro muted">{t("settings.name.intro", { username: account.username })}</p>
      <form class="inline-form" onsubmit={saveName}>
        <input
          class="input"
          bind:value={nameDraft}
          placeholder={account.username}
          maxlength="32"
          aria-label={t("settings.name.aria")}
          aria-invalid={!!nameError}
        />
        <button class="btn btn-primary" type="submit" disabled={savingName || !nameChanged}>
          {#if savingName}<span class="spinner"></span> {t("common.saving")}{:else}{t("settings.name.save")}{/if}
        </button>
      </form>
      {#if nameError}<small class="error">{nameError}</small>{/if}
    </section>

    <section class="setting-line">
      <div>
        <h2>{t("nav.appearance")}</h2>
        <p class="muted">{t("appearance.intro")}</p>
      </div>
      <button class="btn" onclick={onappearance}><Icon name="palette" size={16} /> {t("settings.looks.open")}</button>
    </section>

    {:else if accountTab === "privacy"}
    <section>
      <h2>{t("settings.profile.title")}</h2>
      <p class="intro muted">{t("settings.profile.intro")}</p>
      <div class="pick-list" role="radiogroup" aria-label={t("settings.profile.title")}>
        <label class="pick">
          <input type="radio" name="profile-visibility" checked={account.profileVisibility !== "public"} disabled={savingProfileVisibility} onchange={() => setProfileVisibility("friends")} />
          <span><strong>{t("settings.profile.friends")}</strong><small>{t("settings.profile.friendsHelp")}</small></span>
        </label>
        <label class="pick">
          <input type="radio" name="profile-visibility" checked={account.profileVisibility === "public"} disabled={savingProfileVisibility} onchange={() => setProfileVisibility("public")} />
          <span><strong>{t("settings.profile.public")}</strong><small>{t("settings.profile.publicHelp")}</small></span>
        </label>
      </div>
    </section>

    <section>
      <label class="toggle">
        <input type="checkbox" role="switch" checked={account.showFavorites} disabled={savingShowFavorites} onchange={(e) => setShowFavorites(e.currentTarget.checked)} />
        <span class="switch" aria-hidden="true"></span>
        <span><strong>{t("settings.profile.showFavorites")}</strong><small>{t("settings.profile.showFavoritesHelp")}</small></span>
      </label>
    </section>

    <section>
      <h2>{t("settings.blocked.title")}</h2>
      {#if blocked === null}
        <p class="muted"><span class="spinner"></span> {t("common.loading")}</p>
      {:else if blocked.length === 0}
        <p class="intro muted">{t("settings.blocked.none")}</p>
      {:else}
        <ul class="plain-rows">
          {#each blocked as b (b.username)}
            <li>
              <Avatar name={nameOf(b)} url={b.avatarUrl ?? null} size={28} />
              <span class="row-text"><strong>{nameOf(b)}</strong><small class="muted">@{b.username}</small></span>
              <button class="btn btn-sm" onclick={() => unblock(b.username)}>{t("settings.blocked.unblock")}</button>
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    {:else if accountTab === "security"}
    <section>
      <h2>{t("settings.sessions.title")}</h2>
      {#if sessions === null}
        <p class="muted"><span class="spinner"></span> {t("common.loading")}</p>
      {:else}
        <ul class="plain-rows">
          {#each sessions as s (s.id)}
            <li>
              <span class="row-text">
                <strong>{s.label ?? (s.kind === "web" ? t("settings.sessions.web") : t("settings.sessions.desktop"))}</strong>
                <small class="muted">{s.kind === "web" ? t("settings.sessions.website") : t("settings.sessions.app")} · {t("settings.sessions.lastUsed", { when: relativeDate(new Date(s.lastUsedAt), Date.now()) })}{s.current ? ` · ${t("settings.sessions.thisApp")}` : ""}</small>
              </span>
              {#if !s.current}
                <button class="btn btn-sm btn-ghost danger" onclick={() => signOutSession(s.id)}>{t("settings.sessions.signOut")}</button>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <section>
      <h2>{t("settings.password.title")}</h2>
      <p class="intro muted">{t("settings.password.intro")}</p>
      <form class="password-form" onsubmit={changePassword}>
        <input type="text" class="sr-only" autocomplete="username" value={account.username} tabindex="-1" aria-hidden="true" readonly />
        <label class="row">
          <span class="label">{t("settings.password.current")}</span>
          <input class="input" type="password" autocomplete="current-password" bind:value={pw.current} />
        </label>
        <div class="grid">
          <label class="row">
            <span class="label">{t("settings.password.new")}</span>
            <input class="input" type="password" autocomplete="new-password" bind:value={pw.next} />
          </label>
          <label class="row">
            <span class="label">{t("settings.password.again")}</span>
            <input class="input" type="password" autocomplete="new-password" bind:value={pw.again} />
          </label>
        </div>
        {#if passwordError}<small class="error">{passwordError}</small>{/if}
        <div>
          <button class="btn" type="submit" disabled={changingPassword}>
            {#if changingPassword}<span class="spinner"></span> {t("settings.password.changing")}{:else}{t("settings.password.change")}{/if}
          </button>
        </div>
      </form>
      <small class="help">{t("settings.password.forgot")}</small>
    </section>

    <section class:warn={codesLeft === 0}>
      <h2>{t("settings.codes.title")}</h2>
      <p class="intro muted">
        {#if codesLeft === null}
          {t("settings.codes.each")}
        {:else if codesLeft > 0}
          {t("settings.codes.left", { count: codesLeft })}
        {:else}
          {t("settings.codes.none")}
        {/if}
        {t("settings.codes.replace")}
      </p>
      <form class="inline-form" onsubmit={makeCodes}>
        <input type="text" class="sr-only" autocomplete="username" value={account.username} tabindex="-1" aria-hidden="true" readonly />
        <input class="input" type="password" autocomplete="current-password" placeholder={t("settings.codes.password")} aria-label={t("settings.codes.password")} bind:value={codesPassword} />
        <button class="btn" type="submit" disabled={makingCodes || !codesPassword}>
          {#if makingCodes}<span class="spinner"></span>{/if} {t("settings.codes.make")}
        </button>
      </form>
      {#if codesError}<small class="error">{codesError}</small>{/if}
    </section>

    {:else}
    <section>
      <h2>{t("settings.data.title")}</h2>
      <p class="intro muted">{t("settings.data.intro")}</p>
      <div class="help-actions">
        <button class="btn" onclick={exportData} disabled={exporting}>
          {#if exporting}<span class="spinner"></span>{:else}<Icon name="download" size={16} />{/if} {t("settings.data.download")}
        </button>
        <button class="btn btn-ghost" onclick={() => api.openLegal(account.serverUrl, "privacy").catch((e) => toast(errorMessage(e), "error"))}>{t("settings.data.privacy")}</button>
        <button class="btn btn-ghost" onclick={() => api.openLegal(account.serverUrl, "terms").catch((e) => toast(errorMessage(e), "error"))}>{t("settings.data.terms")}</button>
      </div>
    </section>

    <section>
      <h2>{t("settings.allClips.title")}</h2>
      {#if storage && !storage.clips && !storage.gifs}
        <p class="intro muted">{t("settings.allClips.none")}</p>
      {:else}
        <p class="intro muted">
          {t("settings.allClips.intro")}
          {#if storage}({[t("common.clipCount", { count: storage.clips }), storage.gifs ? t("settings.gifCount", { count: storage.gifs }) : null, formatSize(storage.bytes)].filter(Boolean).join(" · ")}){/if}
        </p>
        <div class="help-actions">
          <button class="btn" onclick={downloadAllClips} disabled={zipping}>
            {#if zipping}<span class="spinner"></span>{:else}<Icon name="download" size={16} />{/if} {t("settings.allClips.download")}
          </button>
        </div>
      {/if}
    </section>

    <section class="danger-zone">
      <h2>{t("settings.delete.title")}</h2>
      <p class="intro muted">{t("settings.delete.intro")}</p>
      <form class="password-form" onsubmit={deleteAccount}>
        <input type="text" class="sr-only" autocomplete="username" value={account.username} tabindex="-1" aria-hidden="true" readonly />
        <label class="row">
          <span class="label">{t("settings.codes.password")}</span>
          <input class="input" type="password" autocomplete="current-password" bind:value={deletePassword} />
        </label>
        <label class="pick danger">
          <input type="checkbox" bind:checked={deleteSure} />
          <span><strong>{t("settings.delete.sure")}</strong></span>
        </label>
        {#if deleteError}<small class="error">{deleteError}</small>{/if}
        <div>
          <button class="btn btn-danger" type="submit" disabled={deleting || !deletePassword || !deleteSure}>
            {#if deleting}<span class="spinner"></span>{/if} {t("settings.delete.button")}
          </button>
        </div>
      </form>
    </section>
    {/if}

    {:else if tab === "about"}
    <section>
      <h2>{t("settings.help.title")}</h2>
      <p class="intro muted">{t("settings.help.intro")}</p>
      <div class="help-actions">
        <button class="btn" onclick={() => (feedbackKind = "bug")}><Icon name="alert" size={16} /> {t("feedback.reportProblem")}</button>
        <button class="btn" onclick={() => (feedbackKind = "idea")}><Icon name="bulb" size={16} /> {t("feedback.suggestFeature")}</button>
        <button class="btn btn-ghost" onclick={openLogs}><Icon name="folder" size={16} /> {t("settings.help.logs")}</button>
      </div>
    </section>

    <section>
      <h2>{t("settings.about.title")}</h2>
      {#if info}
        <p class="about">
          {#if info.dev}
            Klipt · {t("settings.about.dev")}
          {:else}
            Klipt <strong>{info.version}</strong>
            {#if info.commit}
              <span class="muted">· {t("settings.about.build")} <code>{info.commit}</code></span>
            {/if}
          {/if}
        </p>
      {/if}
      <div class="update-check">
        <button class="btn" onclick={() => (notesOpen = true)}><Icon name="info" size={16} /> {t("whatsNew.title")}</button>
        <button class="btn" onclick={checkForUpdate} disabled={updateCheck.checking || updateCheck.installing}>
          {#if updateCheck.checking}<span class="spinner"></span> {t("settings.about.checking")}{:else}<Icon name="retry" size={16} /> {t("settings.about.check")}{/if}
        </button>
        {#if updateCheck.result?.status === "upToDate"}
          <span class="update-result ok"><Icon name="check" size={16} /> {t("settings.about.latest")}</span>
        {:else if updateCheck.result?.status === "unsupported"}
          <span class="update-result muted">{updateCheck.result.reason}</span>
        {:else if updateCheck.error}
          <span class="update-result error"><Icon name="alert" size={16} /> {updateCheck.error}</span>
        {/if}
      </div>
      {#if account.isAdmin}
        <div class="row channel">
          <span class="label" id="channel-label">{t("settings.updateChannel")}</span>
          <Select bind:value={draft.updateChannel} labelledby="channel-label" options={CHANNELS} />
          <small class="muted">{t("settings.updateChannelHint")}</small>
        </div>
      {/if}
      {#if updateCheck.result?.status === "available"}
        {@const found = updateCheck.result}
        <div class="update-found">
          <span><Icon name="download" size={16} /> <strong>Klipt {found.version}</strong> {t("settings.about.available")}</span>
          {#if found.command}
            <span class="muted">{t("settings.about.runInTerminal")}</span>
            <code title={found.command}>{found.command}</code>
            <div><button class="btn btn-sm btn-primary" onclick={() => copyFoundCommand(found.command!)}>{t("settings.about.copyCommand")}</button></div>
          {:else}
            <div>
              <button class="btn btn-sm btn-primary" onclick={installFoundUpdate} disabled={updateCheck.installing}>
                {#if updateCheck.installing}<span class="spinner"></span> {t("update.installing")}{:else}{t("update.restartToInstall")}{/if}
              </button>
            </div>
          {/if}
        </div>
      {/if}
    </section>
    {/if}
  </div>
</div></div>
</div>
</div>

{#if feedbackKind}
  <FeedbackDialog kind={feedbackKind} onclose={() => (feedbackKind = null)} />
{/if}

{#if moveOffer}
  <MoveClipsDialog
    from={moveOffer.from}
    count={moveOffer.count}
    bytes={moveOffer.bytes}
    onclose={() => {
      moveOffer = null;
      void refreshFolderSize();
    }}
  />
{/if}

{#if cropping}
  <AvatarCropDialog
    src={cropping}
    onclose={() => (cropping = null)}
    onsaved={(a) => {
      cropping = null;
      onaccount(a);
      toast(t("settings.picture.saved"), "success");
    }}
  />
{/if}

{#if newCodes}
  <RecoveryCodesDialog codes={newCodes} onclose={() => (newCodes = null)} />
{/if}

{#if notesOpen}
  <WhatsNew entries={CHANGELOG} title={t("whatsNew.title")} onclose={() => (notesOpen = false)} />
{/if}

<style>
  .notice-list {
    margin: 0 0 0.6rem;
    padding-left: 1.2rem;
    display: grid;
    gap: 0.5rem;
  }

  .notice-list small {
    display: block;
  }

  .plain-rows {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .plain-rows li {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.55rem 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
  }

  .row-text {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
  }

  .settings {
    position: relative;
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
  }

  .bar {
    display: flex;
    flex: none;
    align-items: center;
    gap: 0.85rem;
    min-height: 2.6rem;
    margin: 1.75rem 2rem 1.25rem;
  }

  h1 {
    font-size: 1.85rem;
    font-weight: 750;
    line-height: 1.1;
  }

  .save-status {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    margin-left: auto;
    color: var(--text-muted);
    font-size: 0.85rem;
    font-weight: 600;
    animation: rise 0.25s var(--ease-out);
  }

  .save-status.failed {
    color: var(--warning);
  }

  .body {
    display: flex;
    flex: 1;
    min-height: 0;
  }

  .tabs {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 0.2rem;
    /* Wide enough for the longest label in every language (Slovak "Priečinok klipov"). */
    width: 14.5rem;
    padding: 0 0.75rem 1.5rem 2rem;
    overflow-y: auto;
  }

  .tab {
    position: relative;
    display: flex;
    align-items: center;
    gap: 0.7rem;
    padding: 0.6rem 0.75rem;
    border: 0;
    border-radius: 10px;
    background: none;
    color: var(--text-muted);
    font: inherit;
    font-weight: 600;
    text-align: left;
    white-space: nowrap;
    cursor: pointer;
    transition:
      background 0.15s,
      color 0.15s;
  }

  .tab > :global(svg) {
    flex: none;
  }

  .tab:hover {
    background: var(--surface);
    color: var(--text);
  }

  .tab.active {
    background: var(--accent-soft);
    color: var(--text);
  }

  .tab.active :global(svg) {
    color: var(--accent-text);
  }

  .tab-dot {
    width: 0.5rem;
    height: 0.5rem;
    margin-left: auto;
    border-radius: 50%;
    background: var(--danger);
    box-shadow: 0 0 8px var(--danger);
  }

  .scroll {
    /* Contains the hidden screen-reader text, which would otherwise poke out below. */
    position: relative;
    flex: 1;
    min-width: 0;
    overflow-y: auto;
  }

  .inner {
    max-width: 46rem;
    padding: 0 2rem 3rem 1rem;
  }

  .top-error {
    margin-bottom: 1rem;
  }

  .sections {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  section {
    display: flex;
    flex-direction: column;
    gap: 1.1rem;
    padding: 1.4rem 1.5rem 1.5rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: linear-gradient(180deg, var(--surface), rgba(21, 20, 29, 0.55));
    animation: rise 0.3s var(--ease-out) backwards;
  }

  .cleanup-options {
    display: flex;
    flex-direction: column;
    gap: 1.1rem;
    transition: opacity 0.15s;
  }

  /* Cleanup is off: its options stay editable but read as not in effect. */
  .cleanup-options.off {
    opacity: 0.5;
  }

  .about {
    color: var(--text-muted);
  }

  .about strong {
    color: var(--text);
  }

  .update-check {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.9rem;
    margin-top: 0.75rem;
  }

  .update-result {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.9rem;
  }

  .update-result.ok {
    color: var(--success);
  }

  .update-result.error {
    color: var(--danger, #ff5c70);
  }

  .update-result.muted,
  .update-found .muted {
    color: var(--text-muted);
  }

  .update-found {
    display: grid;
    gap: 0.5rem;
    margin-top: 0.8rem;
    padding: 0.8rem 0.9rem;
    border: 1px solid var(--accent);
    border-radius: var(--radius);
    background: var(--accent-soft);
  }

  .update-found > span:first-child {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
  }

  .input-status {
    display: grid;
    gap: 0.4rem;
    margin: -0.25rem 0 0.75rem 3.1rem;
  }
  .input-command {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .input-command code {
    padding: 0.4rem 0.55rem;
    border-radius: 6px;
    background: rgba(0, 0, 0, 0.3);
    font-size: 0.8rem;
    user-select: all;
  }

  /* The whole command shows, wrapped (a grid item won't shrink, so one long line was cut off). */
  .update-found code {
    min-width: 0;
    padding: 0.4rem 0.55rem;
    border-radius: 6px;
    background: rgba(0, 0, 0, 0.3);
    font-size: 0.8rem;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: all;
  }

  h2 {
    font-size: 1.2rem;
    font-weight: 700;
  }

  .intro {
    margin-top: -0.65rem;
    font-size: 0.9rem;
  }

  fieldset {
    margin: 0;
    padding: 0;
    border: none;
    min-width: 0;
  }

  .row {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
  }

  .label,
  legend {
    padding: 0;
    margin-bottom: 0.4rem;
    font-size: 0.87rem;
    font-weight: 600;
    color: var(--text-muted);
  }

  .row > .label {
    margin-bottom: 0;
  }

  .grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 1rem;
  }

  .input:disabled {
    opacity: 0.55;
  }

  .input[aria-invalid="true"] {
    border-color: var(--danger);
  }

  .help {
    color: var(--text-faint);
    font-size: 0.84rem;
  }

  .help strong {
    color: var(--text-muted);
  }

  .error {
    color: var(--danger-text);
    font-size: 0.84rem;
  }

  .choices {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.6rem;
  }

  .choice {
    display: flex;
    align-items: flex-start;
    gap: 0.7rem;
    padding: 0.8rem 0.9rem;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--bg);
    cursor: pointer;
    transition:
      border-color 0.15s,
      background 0.15s,
      box-shadow 0.15s;
  }

  .choice:hover:not(.disabled) {
    border-color: var(--border-strong);
  }

  .choice:has(input:checked) {
    border-color: color-mix(in srgb, var(--accent) 70%, transparent);
    background: var(--accent-softer);
    box-shadow: 0 0 0 3px var(--accent-softer);
  }

  .choice input {
    margin: 0.2rem 0 0;
    accent-color: var(--accent);
  }

  .choice span,
  .toggle > span:last-child {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }

  .choice strong,
  .toggle strong {
    font-weight: 600;
  }

  .choice small,
  .toggle small {
    color: var(--text-faint);
    font-size: 0.84rem;
  }

  .segmented {
    display: inline-flex;
    padding: 0.22rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--bg);
  }

  .segmented label {
    flex: 1;
    padding: 0.42rem 0.9rem;
    border-radius: 6px;
    text-align: center;
    font-weight: 600;
    color: var(--text-muted);
    cursor: pointer;
    transition:
      background 0.15s,
      color 0.15s;
  }

  .segmented label:hover {
    color: var(--text);
  }

  .segmented label.active {
    background: var(--accent);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);
    color: #fff;
  }

  .segmented label:has(input:focus-visible) {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .segmented input,
  .toggle input {
    position: absolute;
    opacity: 0;
    pointer-events: none;
  }

  .buffer {
    display: flex;
    align-items: center;
    gap: 0.9rem;
  }

  .buffer .range {
    flex: 1;
  }

  .seconds {
    width: 5.5rem;
  }

  .toggle {
    position: relative;
    display: flex;
    align-items: center;
    gap: 0.9rem;
    padding: 0.2rem 0;
    cursor: pointer;
  }

  .switch {
    position: relative;
    flex: none;
    width: 2.6rem;
    height: 1.5rem;
    border: 1px solid var(--border-strong);
    border-radius: 999px;
    background: var(--surface-3);
    transition:
      background 0.2s,
      border-color 0.2s,
      box-shadow 0.2s;
  }

  .switch::after {
    content: "";
    position: absolute;
    top: 0.2rem;
    left: 0.2rem;
    width: 1rem;
    height: 1rem;
    border-radius: 50%;
    background: var(--text-muted);
    transition:
      transform 0.2s var(--ease-out),
      background 0.2s;
  }

  .toggle input:checked + .switch {
    border-color: transparent;
    background: var(--accent);
  }

  .toggle input:checked + .switch::after {
    transform: translateX(1.1rem);
    background: #fff;
  }

  .toggle input:focus-visible + .switch {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }

  .hotkey {
    display: flex;
    align-items: center;
    gap: 1.25rem;
    min-height: 4rem;
  }

  .keycaps {
    font-size: 0.85rem;
  }

  .capture {
    flex: 1;
    max-width: 20rem;
    padding: 0.7rem 1rem;
    border: 1px dashed var(--accent);
    border-radius: 12px;
    background: var(--accent-soft);
    color: var(--text);
    font-weight: 600;
    outline: none;
    animation: pulse 1.4s ease-in-out infinite;
  }

  @keyframes pulse {
    50% {
      border-color: transparent;
    }
  }

  .folder-size {
    margin: 0.75rem 0 0;
    font-size: 0.9rem;
  }

  .days {
    display: flex;
    align-items: center;
    gap: 0.6rem;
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

  .clash {
    display: flex;
    gap: 0.55rem;
    align-items: flex-start;
    padding: 0.65rem 0.8rem;
    border: 1px solid rgba(255, 93, 108, 0.35);
    border-radius: 10px;
    background: var(--danger-soft);
    color: var(--danger-text);
    font-size: 0.88rem;
    line-height: 1.45;
  }

  .clash :global(svg) {
    flex: none;
    margin-top: 0.15rem;
  }

  .apps-hint {
    line-height: 1.5;
  }

  .inline-form {
    display: flex;
    gap: 0.6rem;
    max-width: 30rem;
  }

  .inline-form .input {
    flex: 1;
  }

  .password-form {
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
    max-width: 30rem;
  }

  .help-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }
  /* Settings → Account: who you are on top, then the parts of the account one at a time. */
  .account-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 1rem 1.2rem;
    padding: 1.3rem 1.5rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: linear-gradient(180deg, var(--surface), rgba(21, 20, 29, 0.55));
    animation: rise 0.3s var(--ease-out) backwards;
  }

  .account-head.has-banner {
    border-color: transparent;
    background: var(--banner);
  }

  .account-head.has-banner .muted {
    color: var(--text);
    opacity: 0.8;
  }

  .account-who {
    flex: 1 1 14rem;
    min-width: 0;
  }

  .account-who h2 {
    margin: 0;
    font-size: 1.5rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .account-who p {
    margin: 0.15rem 0 0;
    font-size: 0.88rem;
    overflow-wrap: anywhere;
  }

  .account-who code {
    font-size: 0.82rem;
  }

  .account-head-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .account-tabs {
    align-self: flex-start;
    margin-top: 0.5rem;
  }

  .account-dot {
    width: 0.45rem;
    height: 0.45rem;
    border-radius: 50%;
    background: var(--gold, #ffc94d);
  }

  .picture-row {
    display: flex;
    align-items: center;
    gap: 1.1rem;
    flex-wrap: wrap;
  }

  .picture-text {
    flex: 1 1 16rem;
  }

  .picture-text p {
    margin: 0 0 0.6rem;
    font-size: 0.9rem;
  }

  /* A title and text with its one button on the right. */
  section.setting-line {
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.75rem 1.5rem;
  }

  section.setting-line > div {
    flex: 1 1 18rem;
  }

  section.setting-line h2 {
    margin: 0 0 0.3rem;
  }

  section.setting-line p {
    margin: 0;
    font-size: 0.9rem;
  }

  section.warn {
    border-color: rgba(255, 201, 77, 0.35);
  }

  section.danger-zone {
    border-color: rgba(255, 93, 108, 0.3);
  }
</style>
