<script lang="ts">
  import { untrack } from "svelte";
  import {
    api,
    errorCode,
    errorMessage,
    type AdminStats,
    type AdminTranscodes,
    type AdminUser,
    type FeedbackItem,
    type QueueAction,
    type QueueItem,
    type ReportReason,
    type TranscodeJob,
  } from "../lib/api";
  import { formatDuration, formatSize, relativeDate } from "../lib/format";
  import { openProfile } from "../lib/profiles.svelte";
  import { stickyTop } from "../lib/stickyTop";
  import { toast } from "../lib/toasts.svelte";
  import Avatar from "../components/Avatar.svelte";
  import Icon from "../components/Icon.svelte";
  import Modal from "../components/Modal.svelte";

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

  type Tab = "queue" | "users" | "feedback" | "compression";
  let tab = $state<Tab>("queue");
  let stats = $state<AdminStats | null>(null);
  let queue = $state<QueueItem[] | null>(null);
  let users = $state<AdminUser[] | null>(null);
  let feedback = $state<FeedbackItem[] | null>(null);
  let transcodes = $state<AdminTranscodes | null>(null);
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

  function ask(title: string, body: string, label: string, run: () => Promise<void>) {
    confirming = { title, body, label, run };
  }

  async function confirmed() {
    const c = confirming;
    confirming = null;
    await c?.run();
  }

  const REASON: Record<ReportReason, string> = {
    spam: "Spam or ads",
    sexual: "Sexual content",
    violent: "Violence or gore",
    hateful: "Hate or harassment",
    other: "Something else",
  };
  const RESOLUTION: Record<NonNullable<QueueItem["resolution"]>, string> = {
    dismissed: "dismissed",
    hidden: "clip hidden",
    deleted: "clip deleted",
    disabled: "user disabled",
  };

  function queueAction(q: QueueItem, action: QueueAction) {
    const run = () =>
      withBusy(q.id, async () => {
        await api.adminQueueAction(q.id, action);
        queue = await api.adminGet("queue");
        if (action === "disable") users = await api.adminGet("users");
      });
    if (action === "delete") ask(`Delete “${q.clip?.title}”?`, "It's deleted from the server for good: its link stops working for everyone.", "Delete clip", run);
    else if (action === "disable") ask(`Disable ${q.subject.displayName}?`, "They're signed out everywhere and can't log in until you enable them again.", "Disable user", run);
    else void run();
  }

  function unhide(q: QueueItem) {
    if (!q.clip) return;
    const id = q.clip.id;
    void withBusy(q.id, async () => {
      await api.adminSetClipHidden(id, false);
      queue = await api.adminGet("queue");
      toast("The clip is shown again", "success");
    });
  }

  function setDisabled(u: AdminUser, disabled: boolean) {
    const run = () =>
      withBusy(u.id, async () => {
        await api.adminSetUserDisabled(u.id, disabled);
        users = await api.adminGet("users");
        toast(disabled ? `${u.displayName} is disabled` : `${u.displayName} can log in again`, "success");
      });
    if (disabled) ask(`Disable ${u.displayName}?`, "They're signed out everywhere and can't log in until you enable them again.", "Disable", run);
    else void run();
  }

  function passwordLink(u: AdminUser) {
    void withBusy(`pw-${u.id}`, async () => {
      const link = await api.adminPasswordLink(u.id);
      await api.copyText(link.url);
      toast("Password link copied. Send it to them; it works once, for a day.", "success");
    });
  }

  function resolveFeedback(f: FeedbackItem) {
    void withBusy(f.id, async () => {
      await api.adminResolveFeedback(f.id, !f.resolvedAt);
      feedback = await api.adminGet("feedback");
    });
  }

  function deleteFeedback(f: FeedbackItem) {
    ask("Delete this report?", "It's gone for good, with its log.", "Delete", () =>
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
      toast("Back in the queue", "success");
    });
  }

  const STATE_LABEL: Record<TranscodeJob["state"], string> = {
    queued: "Queued",
    running: "Compressing",
    done: "Done",
    skipped: "Kept original",
    failed: "Failed",
  };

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
        <h1>Admin</h1>
        <p class="subtitle">Reports, users and the server's work, like the website's admin page.</p>
      </div>
      <div class="page-tools">
        <button class="btn" onclick={load} aria-label="Refresh" title="Refresh"><Icon name="retry" size={16} /></button>
      </div>
    </header>
    <div class="tabs" role="tablist" aria-label="Admin sections">
      <button role="tab" class:on={tab === "queue"} aria-selected={tab === "queue"} onclick={() => (tab = "queue")}>
        Queue {#if openQueue > 0}<span class="count">{openQueue}</span>{/if}
      </button>
      <button role="tab" class:on={tab === "users"} aria-selected={tab === "users"} onclick={() => (tab = "users")}>Users</button>
      <button role="tab" class:on={tab === "feedback"} aria-selected={tab === "feedback"} onclick={() => (tab = "feedback")}>
        Reports and ideas {#if openFeedback > 0}<span class="count">{openFeedback}</span>{/if}
      </button>
      <button role="tab" class:on={tab === "compression"} aria-selected={tab === "compression"} onclick={() => (tab = "compression")}>Compression</button>
    </div>
  </div>

  {#if loadError}
    <div class="empty">
      <div class="empty-icon error"><Icon name="alert" size={28} /></div>
      <p>{loadError}</p>
      <button class="btn" onclick={load}><Icon name="retry" size={16} /> Try again</button>
    </div>
  {:else if !stats}
    <p class="muted loading"><span class="spinner"></span> Loading…</p>
  {:else}
    <div class="stats">
      <div><b>{stats.users}</b><span>users</span></div>
      <div><b>{stats.clips}</b><span>clips</span></div>
      <div><b>{formatSize(stats.storageBytes)}</b><span>storage</span></div>
      {#if stats.freeBytes !== null}
        <div class:low={stats.diskLow}><b>{formatSize(stats.freeBytes)}</b><span>{stats.diskLow ? "free, uploads wait" : "free"}</span></div>
      {/if}
    </div>

    {#if tab === "queue"}
      {#if !queue || queue.length === 0}
        <p class="muted empty-line">Nothing to look at. Reports from users and big uploads by people who aren't admins land here.</p>
      {:else}
        <ul class="rows">
          {#each queue as q (q.id)}
            <li class:resolved={!!q.resolvedAt} class:busy={busy.has(q.id)}>
              {#if q.clip}
                <img class="thumb" src={q.clip.thumbnailUrl} alt="" loading="lazy" />
              {/if}
              <div class="main">
                <div class="line">
                  <span class="badge" class:bad={q.kind === "report"}>{q.kind === "report" ? "Report" : "Big upload"}</span>
                  {#if q.reason}<strong>{REASON[q.reason]}</strong>{/if}
                  {#if q.kind === "big_upload" && q.sizeBytes !== null}<strong>{formatSize(q.sizeBytes)}</strong>{/if}
                </div>
                <div class="meta">
                  {#if q.clip}<span>clip “{q.clip.title}”{q.clip.hidden ? " (hidden)" : ""}</span>
                  {:else if q.resolution === "deleted"}<span>clip (deleted)</span>
                  {:else if q.kind === "report"}<span>profile</span>{/if}
                  <span>by <button class="link" onclick={() => openProfile(q.subject.username)}>{q.subject.displayName}</button>{q.subject.disabled ? " (disabled)" : ""}</span>
                  {#if q.reporter}<span>reported by {q.reporter.displayName}</span>{/if}
                  <span>{ago(q.createdAt)}</span>
                  {#if q.resolution}<span>{RESOLUTION[q.resolution]}</span>{/if}
                </div>
                {#if q.message}<p class="message">{q.message}</p>{/if}
              </div>
              <div class="actions">
                {#if !q.resolvedAt}
                  {#if q.clip && !q.clip.hidden}<button class="btn btn-sm" onclick={() => queueAction(q, "hide")}>Hide clip</button>{/if}
                  {#if q.clip}<button class="btn btn-sm btn-danger" onclick={() => queueAction(q, "delete")}>Delete clip</button>{/if}
                  {#if !q.subject.disabled && q.subject.username !== myUsername}
                    <button class="btn btn-sm btn-danger" onclick={() => queueAction(q, "disable")}>Disable user</button>
                  {/if}
                  <button class="btn btn-sm" onclick={() => queueAction(q, "dismiss")}>Dismiss</button>
                {:else}
                  {#if q.clip?.hidden}<button class="btn btn-sm" onclick={() => unhide(q)}>Unhide clip</button>{/if}
                  <button class="btn btn-sm btn-ghost" onclick={() => queueAction(q, "reopen")}>Reopen</button>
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
                {#if u.isAdmin}<span class="badge">admin</span>{/if}
                {#if u.disabled}<span class="badge bad">disabled</span>{/if}
              </div>
              <div class="meta">
                <span>{u.clipCount === 1 ? "1 clip" : `${u.clipCount} clips`}</span>
                <span>joined {ago(u.createdAt)}</span>
                <span>{u.lastSeenAt ? `seen ${ago(u.lastSeenAt)}` : "never seen"}</span>
              </div>
              <div class="meta">
                {#if u.app}
                  <span>{u.app.version ? `Klipt ${u.app.version}` : "Klipt app"}</span>
                  {#if u.app.os}<span>{u.app.os}</span>{/if}
                  {#if u.app.gpu}<span>{u.app.gpu}</span>{/if}
                {:else}
                  <span>No app signed in</span>
                {/if}
              </div>
            </div>
            <div class="usage" title="Storage on the server">
              <span class="track"><span class="bar" style:--v={u.storageBytes / maxBytes}></span></span>
              <span>{formatSize(u.storageBytes)}</span>
            </div>
            <div class="actions">
              <button class="btn btn-sm" disabled={busy.has(`pw-${u.id}`)} onclick={() => passwordLink(u)} title="Copies a one-time link to set a new password">Password link</button>
              {#if u.username !== myUsername}
                <button class="btn btn-sm" class:btn-danger={!u.disabled} onclick={() => setDisabled(u, !u.disabled)}>{u.disabled ? "Enable" : "Disable"}</button>
              {/if}
            </div>
          </li>
        {/each}
      </ul>
    {:else if tab === "feedback"}
      {#if !feedback || feedback.length === 0}
        <p class="muted empty-line">Nothing yet. People send problems and ideas from the app's Settings or their Account page.</p>
      {:else}
        <ul class="rows">
          {#each feedback as f (f.id)}
            <li class:resolved={!!f.resolvedAt} class:busy={busy.has(f.id)}>
              <div class="main">
                <div class="line">
                  <span class="badge" class:bad={f.kind === "bug"}>{f.kind === "bug" ? "Problem" : "Idea"}</span>
                  <strong>{f.user.displayName}</strong>
                </div>
                <div class="meta">
                  <span>{ago(f.createdAt)}</span>
                  <span>{f.source === "desktop" ? "from the app" : "from the website"}</span>
                  {#if f.resolvedAt}<span>resolved</span>{/if}
                </div>
                <p class="message">{f.message}</p>
                {#if f.system}
                  <details>
                    <summary>System info</summary>
                    <dl>
                      {#each Object.entries(f.system) as [k, v] (k)}<dt>{k}</dt><dd>{v}</dd>{/each}
                    </dl>
                  </details>
                {/if}
              </div>
              <div class="actions">
                {#if f.hasLogs}<button class="btn btn-sm" disabled={busy.has(`log-${f.id}`)} onclick={() => openLog(f)}>Open log</button>{/if}
                <button class="btn btn-sm" onclick={() => resolveFeedback(f)}>{f.resolvedAt ? "Reopen" : "Resolve"}</button>
                <button class="btn btn-sm btn-ghost danger" onclick={() => deleteFeedback(f)}>Delete</button>
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    {:else if transcodes}
      {@const c = transcodes.counts}
      {#if !transcodes.enabled}<p class="muted empty-line">Compression is turned off on this server (TRANSCODE=off).</p>{/if}
      <p class="muted summary">
        <strong>{formatSize(transcodes.savedBytes)}</strong> saved by compressing · {c.done} compressed · {c.skipped} kept original ·
        {c.queued + c.running} waiting · {c.failed} failed
      </p>
      {#each [{ title: "Now", list: transcodes.active }, { title: "Recently finished", list: transcodes.recent }] as group (group.title)}
        {#if group.list.length > 0}
          <h2 class="group">{group.title}</h2>
          <ul class="rows">
            {#each group.list as j (j.clipId)}
              <li class:busy={busy.has(j.clipId)}>
                <div class="main">
                  <div class="line">
                    <strong>{j.title}</strong>
                    <span class="badge" class:bad={j.state === "failed"}>{STATE_LABEL[j.state]}</span>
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
                    <details><summary>What went wrong</summary><pre>{j.error}</pre></details>
                  {/if}
                </div>
                {#if j.state === "failed"}
                  <div class="actions"><button class="btn btn-sm" onclick={() => retry(j)}>Retry</button></div>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
      {/each}
      {#if transcodes.active.length === 0 && transcodes.recent.length === 0}<p class="muted empty-line">Nothing waiting.</p>{/if}
    {/if}
  {/if}
</section>

{#if confirming}
  {@const c = confirming}
  <Modal title={c.title} onclose={() => (confirming = null)}>
    <p>{c.body}</p>
    {#snippet footer()}
      <button class="btn" onclick={() => (confirming = null)}>Cancel</button>
      <button class="btn btn-danger" onclick={confirmed}>{c.label}</button>
    {/snippet}
  </Modal>
{/if}

<style>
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
    gap: 0 0.9rem;
    color: var(--text-muted);
    font-size: 0.86rem;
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
