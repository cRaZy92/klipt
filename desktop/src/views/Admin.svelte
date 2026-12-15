<script lang="ts">
  import { t, type Key } from "../lib/i18n.svelte";
  import { untrack } from "svelte";
  import {
    api,
    errorCode,
    errorMessage,
    type AdminGif,
    type AdminVisitorClip,
    type AdminStats,
    type AdminTranscodes,
    type AdminUser,
    type FeedbackItem,
    type QueueAction,
    type ServerEffectsPack,
    type QueueItem,
    type ReportReason,
    type TranscodeJob,
  } from "../lib/api";
  import { formatCount, formatDuration, formatSize, relativeDate, viewsLabel } from "../lib/format";
  import { openProfile } from "../lib/profiles.svelte";
  import { stickyTop } from "../lib/stickyTop";
  import { toast } from "../lib/toasts.svelte";
  import Avatar from "../components/Avatar.svelte";
  import Icon from "../components/Icon.svelte";
  import Modal from "../components/Modal.svelte";
  import { open as openDialog } from "@tauri-apps/plugin-dialog";

  // The website's admin page in the app: the queue (reports and big uploads), users, problem
  // reports and ideas, and the compression queue, with everything that can be done about them.
  let {
    active = true,
    myUsername,
    onqueue,
    onunauthorized,
  }: {
    active?: boolean;
    myUsername: string;
    /** How many queue items are open, for the side bar's badge. */
    onqueue: (open: number) => void;
    onunauthorized: () => void;
  } = $props();

  type Tab = "queue" | "users" | "feedback" | "compression" | "gifs" | "visitors" | "effects";
  let tab = $state<Tab>("queue");
  let stats = $state<AdminStats | null>(null);
  let queue = $state<QueueItem[] | null>(null);
  let users = $state<AdminUser[] | null>(null);
  let feedback = $state<FeedbackItem[] | null>(null);
  let transcodes = $state<AdminTranscodes | null>(null);
  /** Everyone's latest GIFs; null on servers before GIFs. */
  let gifs = $state<AdminGif[] | null>(null);
  /** Clips sent through drop links; null on servers before drop links. */
  let visitors = $state<AdminVisitorClip[] | null>(null);
  /** The server's effects pack; undefined until asked. */
  let effectsPack = $state<ServerEffectsPack | null | undefined>(undefined);
  let effectsBusy = $state(false);
  let loadError = $state<string | null>(null);
  let busy = $state<Set<string>>(new Set());
  let now = $state(Date.now());
  /** A destructive action waiting for "yes". */
  let confirming = $state<{ title: string; body: string; label: string; run: () => Promise<void> } | null>(null);

  const openQueue = $derived(queue?.filter((q) => !q.resolvedAt).length ?? 0);
  const openFeedback = $derived(feedback?.filter((f) => !f.resolvedAt).length ?? 0);
  const sortedUsers = $derived(users ? [...users].sort((a, b) => b.storageBytes - a.storageBytes) : []);
  const maxBytes = $derived(Math.max(1, ...sortedUsers.map((u) => u.storageBytes)));

  $effect(() => onqueue(openQueue));

  function failed(e: unknown) {
    if (errorCode(e) === "unauthorized") onunauthorized();
    else toast(errorMessage(e), "error");
  }

  async function load() {
    loadError = null;
    now = Date.now();
    try {
      [stats, queue, users, feedback, transcodes] = await Promise.all([
        api.adminGet("stats"),
        api.adminGet("queue"),
        api.adminGet("users"),
        api.adminGet("feedback"),
        api.adminGet("transcodes"),
      ]);
      gifs = await api.adminGet("gifs").catch(() => null);
      visitors = await api.adminGet("visitor-clips").catch(() => null);
      effectsPack = await api.serverEffectsPack().catch(() => null);
    } catch (e) {
      if (errorCode(e) === "unauthorized") onunauthorized();
      loadError = errorMessage(e);
    }
  }

  $effect(() => {
    if (active) untrack(() => void load());
  });

  // The compression queue moves on by itself: refreshed while there's work and the screen is shown.
  $effect(() => {
    if (!active || tab !== "compression" || !transcodes || transcodes.counts.queued + transcodes.counts.running === 0) return;
    const timer = setInterval(() => {
      api.adminGet("transcodes").then((t) => (transcodes = t)).catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  });

  async function withBusy(id: string, work: () => Promise<void>) {
    busy = new Set([...busy, id]);
    try {
      await work();
    } catch (e) {
      failed(e);
    } finally {
      busy = new Set([...busy].filter((b) => b !== id));
    }
  }

  async function uploadEffects() {
    const path = await openDialog({ multiple: false, directory: false, filters: [{ name: "Zip", extensions: ["zip"] }] });
    if (typeof path !== "string") return;
    effectsBusy = true;
    try {
      effectsPack = await api.uploadEffectsPack(path);
      toast(t("effects.adminUploaded"), "success");
    } catch (e) {
      failed(e);
    } finally {
      effectsBusy = false;
    }
  }

  function removeEffects() {
    ask(t("effects.adminTitle"), t("effects.adminRemoveConfirm"), t("effects.adminRemove"), async () => {
      effectsBusy = true;
      try {
        await api.removeEffectsPack();
        effectsPack = null;
      } catch (e) {
        failed(e);
      } finally {
        effectsBusy = false;
      }
    });
  }

  function ask(title: string, body: string, label: string, run: () => Promise<void>) {
    confirming = { title, body, label, run };
  }

  async function confirmed() {
    const c = confirming;
    confirming = null;
    await c?.run();
  }

  const REASON = (r: ReportReason) => t(`report.reason.${r}` as Key);
  const RESOLUTION = (r: NonNullable<QueueItem["resolution"]>) => t(`admin.resolution.${r}` as Key);

  function queueAction(q: QueueItem, action: QueueAction) {
    const run = () =>
      withBusy(q.id, async () => {
        await api.adminQueueAction(q.id, action);
        queue = await api.adminGet("queue");
        if (action === "disable") users = await api.adminGet("users");
      });
    if (action === "delete") ask(t("admin.deleteClipTitle", { title: q.clip?.title ?? "" }), t("admin.deleteClipBody"), t("admin.deleteClip"), run);
    else if (action === "disable") ask(t("admin.disableTitle", { name: q.subject.displayName }), t("admin.disableBody"), t("admin.disableUser"), run);
    else void run();
  }

  function unhide(q: QueueItem) {
    if (!q.clip) return;
    const id = q.clip.id;
    void withBusy(q.id, async () => {
      await api.adminSetClipHidden(id, false);
      queue = await api.adminGet("queue");
      toast(t("admin.unhidden"), "success");
    });
  }

  function deleteGif(g: AdminGif) {
    ask(t("admin.deleteGifTitle", { title: g.title }), t("admin.deleteGifBody"), t("common.delete"), () =>
      withBusy(g.id, async () => {
        await api.adminDeleteGif(g.id);
        gifs = gifs?.filter((x) => x.id !== g.id) ?? null;
        stats = await api.adminGet("stats");
        toast(t("admin.gifDeleted"), "success");
      }),
    );
  }

  function setVisitorHidden(c: AdminVisitorClip, hidden: boolean) {
    void withBusy(c.id, async () => {
      await api.adminSetClipHidden(c.id, hidden);
      visitors = await api.adminGet("visitor-clips");
    });
  }

  function deleteVisitor(c: AdminVisitorClip) {
    ask(t("admin.deleteClipTitle", { title: c.title }), t("admin.deleteClipBody"), t("admin.deleteClip"), () =>
      withBusy(c.id, async () => {
        await api.adminDeleteClip(c.id);
        visitors = visitors?.filter((x) => x.id !== c.id) ?? null;
        stats = await api.adminGet("stats");
      }),
    );
  }

  function setDisabled(u: AdminUser, disabled: boolean) {
    const run = () =>
      withBusy(u.id, async () => {
        await api.adminSetUserDisabled(u.id, disabled);
        users = await api.adminGet("users");
        toast(disabled ? `${u.displayName} is disabled` : `${u.displayName} can log in again`, "success");
      });
    if (disabled) ask(t("admin.disableTitle", { name: u.displayName }), t("admin.disableBody"), t("admin.disable"), run);
    else void run();
  }

  function passwordLink(u: AdminUser) {
    void withBusy(`pw-${u.id}`, async () => {
      const link = await api.adminPasswordLink(u.id);
      await api.copyText(link.url);
      toast(t("admin.passwordLinkCopied"), "success");
    });
  }

  function resolveFeedback(f: FeedbackItem) {
    void withBusy(f.id, async () => {
      await api.adminResolveFeedback(f.id, !f.resolvedAt);
      feedback = await api.adminGet("feedback");
    });
  }

  function deleteFeedback(f: FeedbackItem) {
    ask(t("admin.deleteReportTitle"), t("admin.deleteReportBody"), t("common.delete"), () =>
      withBusy(f.id, async () => {
        await api.adminDeleteFeedback(f.id);
        feedback = (feedback ?? []).filter((x) => x.id !== f.id);
      }),
    );
  }

  function openLog(f: FeedbackItem) {
    void withBusy(`log-${f.id}`, () => api.adminOpenFeedbackLog(f.id));
  }

  function retry(j: TranscodeJob) {
    void withBusy(j.clipId, async () => {
      await api.adminRetryTranscode(j.clipId);
      transcodes = await api.adminGet("transcodes");
      toast(t("admin.backInQueue"), "success");
    });
  }

  const STATE_LABEL = (s: TranscodeJob["state"]) => t(`admin.state.${s}` as Key);

  function sizes(j: TranscodeJob): string {
    if (j.state === "done" && j.originalBytes) {
      const saved = Math.round((1 - j.sizeBytes / j.originalBytes) * 100);
      return `${formatSize(j.originalBytes)} → ${formatSize(j.sizeBytes)} (−${saved}%)`;
    }
    return formatSize(j.sizeBytes);
  }

  const ago = (iso: string) => relativeDate(new Date(iso), now);
</script>

<section class="page">
  <div class="page-top" use:stickyTop>
    <header class="page-head">
      <div>
        <h1>{t("nav.admin")}</h1>
      </div>
      <div class="page-tools">
        <button class="btn" onclick={load}><Icon name="retry" size={16} /> {t("common.refresh")}</button>
      </div>
    </header>
    <div class="tabs" role="tablist" aria-label={t("admin.sections")}>
      <button role="tab" class:on={tab === "queue"} aria-selected={tab === "queue"} onclick={() => (tab = "queue")}>
        {t("admin.tab.queue")} {#if openQueue > 0}<span class="count">{openQueue}</span>{/if}
      </button>
      <button role="tab" class:on={tab === "users"} aria-selected={tab === "users"} onclick={() => (tab = "users")}>{t("admin.tab.users")}</button>
      <button role="tab" class:on={tab === "feedback"} aria-selected={tab === "feedback"} onclick={() => (tab = "feedback")}>
        {t("admin.tab.feedback")} {#if openFeedback > 0}<span class="count">{openFeedback}</span>{/if}
      </button>
      <button role="tab" class:on={tab === "compression"} aria-selected={tab === "compression"} onclick={() => (tab = "compression")}>{t("admin.tab.compression")}</button>
      {#if gifs}
        <button role="tab" class:on={tab === "gifs"} aria-selected={tab === "gifs"} onclick={() => (tab = "gifs")}>{t("nav.gifs")}</button>
      {/if}
      <button role="tab" class:on={tab === "effects"} aria-selected={tab === "effects"} onclick={() => (tab = "effects")}>{t("effects.lane")}</button>
      {#if visitors}
        <button role="tab" class:on={tab === "visitors"} aria-selected={tab === "visitors"} onclick={() => (tab = "visitors")}>{t("admin.tab.visitors")}</button>
      {/if}
    </div>
  </div>

  {#if loadError}
    <div class="empty">
      <div class="empty-icon error"><Icon name="alert" size={28} /></div>
      <p>{loadError}</p>
      <button class="btn" onclick={load}><Icon name="retry" size={16} /> {t("common.tryAgain")}</button>
    </div>
  {:else if !stats}
    <p class="muted loading"><span class="spinner"></span> {t("common.loading")}</p>
  {:else}
    <div class="stats">
      <div><b>{formatCount(stats.users)}</b><span>{t("admin.stat.users", { count: stats.users })}</span></div>
      <div><b>{formatCount(stats.clips)}</b><span>{t("profile.clipsWord", { count: stats.clips })}</span></div>
      {#if stats.gifs !== undefined}
        <div><b>{formatCount(stats.gifs)}</b><span>{t("admin.stat.gifs", { count: stats.gifs })}</span></div>
      {/if}
      <div><b>{formatSize(stats.storageBytes)}</b><span>{t("admin.stat.storage")}</span></div>
      {#if stats.freeBytes !== null}
        <div class:low={stats.diskLow}><b>{formatSize(stats.freeBytes)}</b><span>{stats.diskLow ? t("admin.stat.freeLow") : t("admin.stat.free")}</span></div>
      {/if}
    </div>

    {#if tab === "queue"}
      {#if !queue || queue.length === 0}
        <p class="muted empty-line">{t("admin.queueEmpty")}</p>
      {:else}
        <ul class="rows">
          {#each queue as q (q.id)}
            <li class:resolved={!!q.resolvedAt} class:busy={busy.has(q.id)}>
              {#if q.clip}
                <img class="thumb" src={q.clip.thumbnailUrl} alt="" loading="lazy" />
              {/if}
              <div class="main">
                <div class="line">
                  <span class="badge" class:bad={q.kind === "report"}>{q.kind === "report" ? t("admin.report") : t("admin.bigUpload")}</span>
                  {#if q.reason}<strong>{REASON(q.reason)}</strong>{/if}
                  {#if q.kind === "big_upload" && q.sizeBytes !== null}<strong>{formatSize(q.sizeBytes)}</strong>{/if}
                </div>
                <div class="meta">
                  {#if q.clip}<span>{t("admin.clipTitle", { title: q.clip.title })}{q.clip.hidden ? ` (${t("admin.hidden")})` : ""}</span>
                  {:else if q.resolution === "deleted"}<span>{t("admin.clipDeleted")}</span>
                  {:else if q.kind === "report"}<span>{t("admin.profile")}</span>{/if}
                  <span>{t("admin.by")} <button class="link" onclick={() => openProfile(q.subject.username)}>{q.subject.displayName}</button>{q.subject.disabled ? ` (${t("admin.disabled")})` : ""}</span>
                  {#if q.reporter}<span>{t("admin.reportedBy", { name: q.reporter.displayName })}</span>{:else if q.kind === "report"}<span>{q.reporterContact ? t("admin.reportedByVisitorContact", { contact: q.reporterContact }) : t("admin.reportedByVisitor")}</span>{/if}
                  <span>{ago(q.createdAt)}</span>
                  {#if q.resolution}<span>{RESOLUTION(q.resolution)}</span>{/if}
                </div>
                {#if q.message}<p class="message">{q.message}</p>{/if}
              </div>
              <div class="actions">
                {#if !q.resolvedAt}
                  {#if q.clip && !q.clip.hidden}<button class="btn btn-sm" onclick={() => queueAction(q, "hide")}>{t("admin.hideClip")}</button>{/if}
                  {#if q.clip}<button class="btn btn-sm btn-danger" onclick={() => queueAction(q, "delete")}>{t("admin.deleteClip")}</button>{/if}
                  {#if !q.subject.disabled && q.subject.username !== myUsername}
                    <button class="btn btn-sm btn-danger" onclick={() => queueAction(q, "disable")}>{t("admin.disableUser")}</button>
                  {/if}
                  <button class="btn btn-sm" onclick={() => queueAction(q, "dismiss")}>{t("admin.dismiss")}</button>
                {:else}
                  {#if q.clip?.hidden}<button class="btn btn-sm" onclick={() => unhide(q)}>{t("admin.unhideClip")}</button>{/if}
                  <button class="btn btn-sm btn-ghost" onclick={() => queueAction(q, "reopen")}>{t("admin.reopen")}</button>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    {:else if tab === "users"}
      <ul class="rows">
        {#each sortedUsers as u (u.id)}
          <li class:resolved={u.disabled} class:busy={busy.has(u.id)}>
            <Avatar name={u.displayName} url={u.avatarUrl} size={36} />
            <div class="main">
              <div class="line">
                <button class="link strong" onclick={() => openProfile(u.username)}>{u.displayName}</button>
                {#if u.displayName !== u.username}<span class="muted">@{u.username}</span>{/if}
                {#if u.isAdmin}<span class="badge">{t("admin.adminBadge")}</span>{/if}
                {#if u.disabled}<span class="badge bad">{t("admin.disabled")}</span>{/if}
              </div>
              <div class="meta">
                <span>{t("common.clipCount", { count: u.clipCount })}</span>
                {#if u.gifCount}<span>{t("admin.gifCount", { count: u.gifCount })}</span>{/if}
                <span>{t("admin.joined", { when: ago(u.createdAt) })}</span>
                <span>{u.lastSeenAt ? t("admin.seen", { when: ago(u.lastSeenAt) }) : t("admin.neverSeen")}</span>
              </div>
              <div class="meta">
                {#if u.app}
                  <span>{u.app.version ? `Klipt ${u.app.version}` : t("admin.kliptApp")}</span>
                  {#if u.app.os}<span>{u.app.os}</span>{/if}
                  {#if u.app.gpu}<span>{u.app.gpu}</span>{/if}
                {:else}
                  <span>{t("admin.noApp")}</span>
                {/if}
              </div>
            </div>
            <div class="usage" title={t("admin.storageTitle")}>
              <span class="track"><span class="bar" style:--v={u.storageBytes / maxBytes}></span></span>
              <span>{formatSize(u.storageBytes)}</span>
            </div>
            <div class="actions">
              <button class="btn btn-sm" disabled={busy.has(`pw-${u.id}`)} onclick={() => passwordLink(u)} title={t("admin.passwordLinkTitle")}>{t("admin.passwordLink")}</button>
              {#if u.username !== myUsername}
                <button class="btn btn-sm" class:btn-danger={!u.disabled} onclick={() => setDisabled(u, !u.disabled)}>{u.disabled ? t("admin.enable") : t("admin.disable")}</button>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {:else if tab === "feedback"}
      {#if !feedback || feedback.length === 0}
        <p class="muted empty-line">{t("admin.feedbackEmpty")}</p>
      {:else}
        <ul class="rows">
          {#each feedback as f (f.id)}
            <li class:resolved={!!f.resolvedAt} class:busy={busy.has(f.id)}>
              <div class="main">
                <div class="line">
                  <span class="badge" class:bad={f.kind === "bug"}>{f.kind === "bug" ? t("admin.problem") : t("admin.idea")}</span>
                  <strong>{f.user.displayName}</strong>
                </div>
                <div class="meta">
                  <span>{ago(f.createdAt)}</span>
                  <span>{f.source === "desktop" ? t("admin.fromApp") : t("admin.fromWebsite")}</span>
                  {#if f.resolvedAt}<span>{t("admin.resolved")}</span>{/if}
                </div>
                <p class="message">{f.message}</p>
                {#if f.system}
                  <details>
                    <summary>{t("admin.systemInfo")}</summary>
                    <dl>
                      {#each Object.entries(f.system) as [k, v] (k)}<dt>{k}</dt><dd>{v}</dd>{/each}
                    </dl>
                  </details>
                {/if}
              </div>
              <div class="actions">
                {#if f.hasLogs}<button class="btn btn-sm" disabled={busy.has(`log-${f.id}`)} onclick={() => openLog(f)}>{t("admin.openLog")}</button>{/if}
                <button class="btn btn-sm" onclick={() => resolveFeedback(f)}>{f.resolvedAt ? t("admin.reopen") : t("admin.resolve")}</button>
                <button class="btn btn-sm btn-ghost danger" onclick={() => deleteFeedback(f)}>{t("common.delete")}</button>
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    {:else if tab === "gifs" && gifs}
      {#if gifs.length === 0}
        <p class="muted empty-line">{t("admin.gifsEmpty")}</p>
      {:else}
        <ul class="rows">
          {#each gifs as g (g.id)}
            <li class:busy={busy.has(g.id)}>
              <img class="thumb gif-thumb" src={g.url} alt="" loading="lazy" />
              <div class="main">
                <div class="line"><strong>{g.title}</strong></div>
                <div class="meta">
                  <span>{t("admin.by")} <button class="link" onclick={() => openProfile(g.owner.username)}>{g.owner.displayName}</button></span>
                  <span>{ago(g.createdAt)}</span>
                  <span>{formatSize(g.sizeBytes)}</span>
                </div>
              </div>
              <div class="actions">
                <button class="btn btn-sm" onclick={() => api.copyText(g.url).then(() => toast(t("common.linkCopied"), "success"), failed)}>
                  {t("common.copyLink")}
                </button>
                <button class="btn btn-sm btn-danger" onclick={() => deleteGif(g)}>{t("common.delete")}</button>
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    {:else if tab === "visitors" && visitors}
      {#if visitors.length === 0}
        <p class="muted empty-line">{t("admin.visitorsEmpty")}</p>
      {:else}
        <ul class="rows">
          {#each visitors as c (c.id)}
            <li class:busy={busy.has(c.id)}>
              <img class="thumb" src={c.thumbnailUrl} alt="" loading="lazy" />
              <div class="main">
                <div class="line"><strong>{c.title}</strong>{#if c.hidden} <span class="muted">({t("admin.hidden")})</span>{/if}</div>
                <div class="meta">
                  {#if c.maker}
                    <span>{t("admin.via")} <button class="link" onclick={() => openProfile(c.maker!.username)}>{c.maker.displayName}</button></span>
                  {:else}
                    <span>{t("admin.linkGone")}</span>
                  {/if}
                  <span>{ago(c.createdAt)}</span>
                  <span>{formatSize(c.sizeBytes)}</span>
                  <span>{viewsLabel(c.views)}</span>
                </div>
              </div>
              <div class="actions">
                <button class="btn btn-sm" onclick={() => api.copyText(c.shareUrl).then(() => toast(t("common.linkCopied"), "success"), failed)}>
                  {t("common.copyLink")}
                </button>
                <button class="btn btn-sm" onclick={() => setVisitorHidden(c, !c.hidden)}>{c.hidden ? t("admin.unhide") : t("admin.hide")}</button>
                <button class="btn btn-sm btn-danger" onclick={() => deleteVisitor(c)}>{t("common.delete")}</button>
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    {:else if tab === "effects"}
      <h2 class="group">{t("effects.adminTitle")}</h2>
      {#if effectsPack === undefined}
        <p class="muted loading"><span class="spinner"></span> {t("common.loading")}</p>
      {:else}
        <p class="muted summary">
          {#if effectsPack}
            {t("effects.adminInfo", { count: effectsPack.count, size: formatSize(effectsPack.size), date: effectsPack.uploadedAt ? ago(effectsPack.uploadedAt) : "—" })}
          {:else}
            {t("effects.adminNone")}
          {/if}
        </p>
        <div class="effects-actions">
          <button class="btn" onclick={uploadEffects} disabled={effectsBusy}>
            {#if effectsBusy}<span class="spinner"></span> {t("effects.adminUploading")}{:else}<Icon name="upload" size={16} /> {t("effects.adminUpload")}{/if}
          </button>
          {#if effectsPack}
            <button class="btn btn-danger" onclick={removeEffects} disabled={effectsBusy}>{t("effects.adminRemove")}</button>
          {/if}
        </div>
      {/if}
    {:else if transcodes}
      {@const c = transcodes.counts}
      {#if !transcodes.enabled}<p class="muted empty-line">{t("admin.compressionOff")}</p>{/if}
      <p class="muted summary">
        <strong>{formatSize(transcodes.savedBytes)}</strong> {t("admin.summary", { done: c.done, skipped: c.skipped, waiting: c.queued + c.running, failed: c.failed })}
      </p>
      {#each [{ title: t("admin.now"), list: transcodes.active }, { title: t("admin.recent"), list: transcodes.recent }] as group (group.title)}
        {#if group.list.length > 0}
          <h2 class="group">{group.title}</h2>
          <ul class="rows">
            {#each group.list as j (j.clipId)}
              <li class:busy={busy.has(j.clipId)}>
                <div class="main">
                  <div class="line">
                    <strong>{j.title}</strong>
                    <span class="badge" class:bad={j.state === "failed"}>{STATE_LABEL(j.state)}</span>
                  </div>
                  <div class="meta">
                    <span>{j.owner}</span>
                    <span>{formatDuration(j.durationMs)}</span>
                    <span>{sizes(j)}</span>
                    {#if j.finishedAt}<span>{ago(j.finishedAt)}</span>{/if}
                  </div>
                  {#if j.progress !== null}
                    <div class="progress"><span style:width="{Math.round(j.progress * 100)}%"></span></div>
                  {/if}
                  {#if j.error}
                    <details><summary>{t("admin.whatWentWrong")}</summary><pre>{j.error}</pre></details>
                  {/if}
                </div>
                {#if j.state === "failed"}
                  <div class="actions"><button class="btn btn-sm" onclick={() => retry(j)}>{t("common.retry")}</button></div>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      {/each}
      {#if transcodes.active.length === 0 && transcodes.recent.length === 0}<p class="muted empty-line">{t("admin.nothingWaiting")}</p>{/if}
    {/if}
  {/if}
</section>

{#if confirming}
  {@const c = confirming}
  <Modal title={c.title} onclose={() => (confirming = null)}>
    <p>{c.body}</p>
    {#snippet footer()}
      <button class="btn" onclick={() => (confirming = null)}>{t("common.cancel")}</button>
      <button class="btn btn-danger" onclick={confirmed}>{c.label}</button>
    {/snippet}
  </Modal>
{/if}

<style>
  .effects-actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .tabs {
    display: inline-flex;
    gap: 0.25rem;
    margin-top: 0.75rem;
    padding: 0.25rem;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface);
  }

  .tabs button {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.4rem 0.9rem;
    border: 0;
    border-radius: 999px;
    background: none;
    color: var(--text-muted);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }

  .tabs button.on {
    background: var(--surface-3);
    color: var(--text);
  }

  .count {
    padding: 0 0.45rem;
    border-radius: 999px;
    background: var(--accent);
    color: #fff;
    font-size: 0.78rem;
  }

  .loading,
  .empty-line {
    padding: 1.5rem 0;
  }

  .stats {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
    margin: 1rem 0;
  }

  .stats div {
    display: flex;
    flex-direction: column;
    min-width: 7rem;
    padding: 0.6rem 0.9rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
  }

  .stats b {
    font-size: 1.2rem;
  }

  .stats span {
    color: var(--text-muted);
    font-size: 0.85rem;
  }

  .stats .low {
    border-color: var(--danger);
  }

  .rows {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .rows li {
    display: flex;
    align-items: flex-start;
    gap: 0.9rem;
    padding: 0.75rem 0.9rem;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--surface);
  }

  .rows li.resolved {
    opacity: 0.6;
  }

  .rows li.busy {
    opacity: 0.5;
    pointer-events: none;
  }

  .gif-thumb {
    object-fit: contain;
  }

  .thumb {
    width: 7rem;
    aspect-ratio: 16 / 9;
    flex: none;
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    object-fit: cover;
  }

  .main {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 0.25rem;
    min-width: 0;
  }

  .line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }

  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0 0.45rem;
    color: var(--text-muted);
    font-size: 0.86rem;
  }

  .meta > span + span::before {
    content: "·";
    margin-right: 0.45rem;
  }

  .message {
    margin: 0.3rem 0 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .badge {
    padding: 0.1rem 0.5rem;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent-text);
    font-size: 0.78rem;
    font-weight: 650;
  }

  .badge.bad {
    background: color-mix(in srgb, var(--danger) 18%, transparent);
    color: var(--danger);
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.4rem;
    max-width: 16rem;
  }

  .danger {
    color: var(--danger);
  }

  .link {
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-decoration: underline;
    text-decoration-color: var(--border-strong);
    cursor: pointer;
  }

  .link.strong {
    font-weight: 650;
    text-decoration: none;
  }

  .usage {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 0.3rem;
    width: 7rem;
    color: var(--text-muted);
    font-size: 0.85rem;
  }

  .track {
    width: 100%;
    height: 6px;
    border-radius: 3px;
    background: var(--surface-3);
  }

  .bar {
    display: block;
    width: calc(var(--v) * 100%);
    height: 100%;
    border-radius: 3px;
    background: var(--accent);
  }

  .summary {
    margin: 0 0 0.75rem;
  }

  .group {
    margin: 1.25rem 0 0.5rem;
    font-size: 1rem;
  }

  .progress {
    height: 6px;
    margin-top: 0.3rem;
    border-radius: 3px;
    background: var(--surface-3);
  }

  .progress span {
    display: block;
    height: 100%;
    border-radius: 3px;
    background: var(--accent);
  }

  details summary {
    color: var(--text-muted);
    font-size: 0.86rem;
    cursor: pointer;
  }

  dl {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 0.15rem 0.9rem;
    margin: 0.4rem 0 0;
    font-size: 0.86rem;
  }

  dt {
    color: var(--text-muted);
  }

  dd {
    margin: 0;
    overflow-wrap: anywhere;
  }

  pre {
    max-height: 12rem;
    overflow: auto;
    font-size: 0.8rem;
    white-space: pre-wrap;
  }
</style>
