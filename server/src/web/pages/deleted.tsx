import type { AuthUser } from '../../auth/sessions.js';
import { daysLeft, type TrashedClip } from '../../clips/trash.js';
import { emptyText, formatDuration, formatSize, type KindFilter } from '../components.js';
import { esc as e } from '../escape.js';
import { Layout } from '../layout.js';

/** At this many days left or fewer, "N days left" turns into a warning. */
export const WARN_DAYS = 3;

/** "30 days left", "1 day left", with the warning class near the end. */
function DaysLeft(props: { purgeAt: string; now: Date }): JSX.Element {
  const n = daysLeft(new Date(props.purgeAt), props.now);
  return <span class={`days-left${n <= WARN_DAYS ? ' warn' : ''}`}>{n === 1 ? '1 day left' : `${n} days left`}</span>;
}

/** Recently deleted's path for a set of filters. */
function deletedHref(kind: KindFilter, search?: string): string {
  const q = new URLSearchParams();
  if (kind) q.set('kind', kind);
  if (search) q.set('q', search);
  const query = q.toString();
  return query ? `/me/deleted?${query}` : '/me/deleted';
}

/** Your clips in the trash: Restore or Delete forever each, or empty it. Removed for good after 30 days. */
export function DeletedPage(props: { user: AuthUser; items: TrashedClip[]; kind?: KindFilter; search?: string; now: Date }): JSX.Element {
  const chip = (label: string, k: KindFilter) => (
    <a class={`chip${props.kind === k ? ' active' : ''}`} href={e(deletedHref(props.kind === k ? undefined : k, props.search))}>
      {label}
    </a>
  );
  return (
    <Layout title="Recently deleted" user={props.user} nav="me">
      <div class="page-head">
        <div>
          <a class="back-link" href="/me">← My clips</a>
          <h1>Recently deleted</h1>
          <p class="page-sub">Removed for good 30 days after you delete them.</p>
        </div>
        <div class="page-head-tools">
          <form class="search" method="get" action="/me/deleted" role="search">
            <input type="search" name="q" value={e(props.search ?? '')} placeholder="Search by title or game" aria-label="Search deleted clips" maxlength="100" />
            {props.kind ? <input type="hidden" name="kind" value={props.kind} /> : ''}
            <button type="submit" class="btn">Search</button>
          </form>
          {props.items.length > 0 ? (
            <button type="button" class="btn danger" data-action="trash-empty" data-count={String(props.items.length)} data-ids={e(props.items.map((c) => c.id).join(','))}>
              Empty trash
            </button>
          ) : (
            ''
          )}
        </div>
      </div>
      <div class="chips">
        {chip('Clips', 'clip')}
        {chip('Screenshots', 'screenshot')}
      </div>
      {props.items.length === 0 ? (
        <p class="empty">{e(emptyText(props.search, 'Nothing deleted in the last 30 days.'))}</p>
      ) : (
        <ul class="rows plain trash-rows">
          {props.items.map((c) => (
            <li class="row trash-row" data-clip-id={e(c.id)}>
              <img class="trash-thumb" src={e(c.thumbnailUrl)} alt="" loading="lazy" width="128" height="72" />
              <div class="row-main">
                <strong data-role="title">{e(c.title)}</strong>
                <div class="meta">
                  {c.gameName ? <span>{e(c.gameName)}</span> : ''}
                  <span>{c.kind === 'screenshot' ? 'Screenshot' : formatDuration(c.durationMs)}</span>
                  <span>{formatSize(c.sizeBytes)}</span>
                  <DaysLeft purgeAt={c.purgeAt} now={props.now} />
                </div>
              </div>
              <button type="button" class="btn small" data-action="trash-restore">Restore</button>
              <button type="button" class="btn small ghost danger" data-action="trash-forever">Delete forever</button>
            </li>
          ))}
        </ul>
      )}
    </Layout>
  );
}

/** Your own clip's link while it's in Recently deleted: when it goes, and Restore. */
export function TrashedClipPage(props: { user: AuthUser; clip: TrashedClip }): JSX.Element {
  const when = new Date(props.clip.purgeAt).toLocaleDateString('sk-SK', { dateStyle: 'medium' });
  return (
    <Layout title={props.clip.title} user={props.user}>
      <div class="center-card" data-clip-id={e(props.clip.id)}>
        <h1>{e(props.clip.title)}</h1>
        <p class="muted">This clip is in Recently deleted. It will be removed for good on {when}.</p>
        <div class="home-cta">
          <button type="button" class="btn primary" data-action="trash-restore" data-reload="1">Restore</button>
          <a class="btn" href="/me/deleted">Recently deleted</a>
        </div>
      </div>
    </Layout>
  );
}
