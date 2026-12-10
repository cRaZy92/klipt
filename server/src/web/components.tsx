import { MIN_AGE } from './pages/legal.js';
import { topReaction, type GameCount } from '@klipt/shared';
import type { ClipWithOwner } from '../clips/repo.js';
import { thumbnailUrl } from '../clips/routes.js';

import { esc as e } from './escape.js';
import { AvatarOf } from './layout.js';

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const SK_DATE = new Intl.DateTimeFormat('sk-SK', {
  timeZone: 'Europe/Bratislava',
  day: 'numeric',
  month: 'numeric',
  year: 'numeric',
});

/** Slovak date, e.g. "10. 11. 2026" (in Slovak time, so late-night clips keep their day). */
export function skDate(date: Date | string): string {
  const parts = SK_DATE.formatToParts(new Date(date));
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('day')}. ${part('month')}. ${part('year')}`;
}

/**
 * When a clip was recorded, if that's worth showing: over a day before its upload (an old clip
 * uploaded later). Otherwise null, and the upload date says it.
 */
export function olderRecording(clip: { recordedAt: Date | string | null; createdAt: Date | string }): Date | null {
  if (!clip.recordedAt) return null;
  const recorded = new Date(clip.recordedAt);
  return new Date(clip.createdAt).getTime() - recorded.getTime() > 24 * 60 * 60 * 1000 ? recorded : null;
}

/** A clip's date for a card: "Recorded 3 years ago" for an old clip uploaded later, else its upload. */
export function ClipWhen(props: { clip: { recordedAt: Date | null; createdAt: Date } }): JSX.Element {
  const recorded = olderRecording(props.clip);
  if (!recorded) return <span>{relativeDate(props.clip.createdAt)}</span>;
  return <span title={`Uploaded ${skDate(props.clip.createdAt)}`}>Recorded {relativeDate(recorded)}</span>;
}

export function relativeDate(date: Date, now = new Date()): string {
  const sec = Math.max(0, Math.floor((now.getTime() - date.getTime()) / 1000));
  const units: [number, string][] = [
    [31536000, 'year'],
    [2592000, 'month'],
    [604800, 'week'],
    [86400, 'day'],
    [3600, 'hour'],
    [60, 'minute'],
  ];
  for (const [size, name] of units) {
    if (sec >= size) {
      const n = Math.floor(sec / size);
      return `${n} ${name}${n === 1 ? '' : 's'} ago`;
    }
  }
  return 'just now';
}

/** 0.4 MB, 9.5 MB, 340 MB, 1.5 GB, 12 GB: one decimal below 10, a trailing ".0" dropped. */
export function formatSize(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  const [value, unit] = gb >= 1 ? [gb, 'GB'] : [bytes / 1024 ** 2, 'MB'];
  const shown = value >= 10 ? String(Math.round(value)) : (bytes > 0 ? Math.max(value, 0.1) : 0).toFixed(1).replace(/\.0$/, '');
  return `${shown} ${unit}`;
}

export function formatGB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

/** A game's round icon: our redirect to Steam's or Discord's (games/icons.ts). Same query as the app's. */
export function gameIconPath(g: { gameName: string; steamAppId: number | null }): string {
  const q = new URLSearchParams();
  if (g.steamAppId !== null) q.set('steam', String(g.steamAppId));
  q.set('name', g.gameName);
  return `/game-icon?${q}`;
}

/** "1 view", "12 views". */
export function viewsLabel(views: number): string {
  return views === 1 ? '1 view' : `${views} views`;
}

/**
 * A small pill on a thumbnail while the server compresses the clip: a clock while it waits in the
 * queue, a spinner while it's being compressed. The clip plays either way.
 */
export function ProcessingPill(props: { state: string | null }): JSX.Element {
  if (props.state !== 'queued' && props.state !== 'running') return '';
  const running = props.state === 'running';
  return (
    <span
      class={`proc ${props.state}`}
      title={running ? 'Compressing on the server to save space. It already plays.' : 'Waiting to be compressed on the server. It already plays.'}
    >
      {running ? (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true">
          <path d="M12 3a9 9 0 1 0 9 9" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2" />
        </svg>
      )}
      {running ? 'Processing' : 'Queued'}
    </span>
  );
}

/** A link to someone's profile; app.js shows their hover card on it. */
export function profileHref(username: string): string {
  return `/u/${encodeURIComponent(username)}`;
}

/**
 * The whole card opens the clip (the title link stretches over it); the owner's picture and name
 * sit above that and open their profile.
 */
export function ClipCard(props: { item: ClipWithOwner }): JSX.Element {
  const { clip, owner, views } = props.item;
  const profile = profileHref(owner.username);
  const top = props.item.reactions ? topReaction(props.item.reactions.counts) : null;
  return (
    <div class="card">
      <div class="thumb">
        <img src={thumbnailUrl(clip, '')} alt="" loading="lazy" width="320" height="180" />
        <ProcessingPill state={clip.transcodeState} />
        {props.item.favorite ? <span class="fav-mark" title="In your favorites">★</span> : ''}
        <span class="dur">{clip.kind === 'screenshot' ? 'Screenshot' : formatDuration(clip.durationMs)}</span>
      </div>
      <div class="card-body">
        <a class="person-link card-avatar" href={profile} tabindex="-1" aria-hidden="true">
          {clip.gameName ? (
            <span class="card-lead">
              <img class="lead-icon" src={e(gameIconPath({ gameName: clip.gameName, steamAppId: clip.steamAppId }))} alt="" loading="lazy" />
              <span class="lead-badge">
                <AvatarOf who={owner} />
              </span>
            </span>
          ) : (
            <AvatarOf who={owner} />
          )}
        </a>
        <div class="card-text">
          <a class="card-title card-link" href={`/c/${clip.id}`}>{e(clip.title)}</a>
          <div class="meta">
            <a class="owner person-link" href={profile}>{e(owner.displayName)}</a>
            {clip.gameName ? <span>{e(clip.gameName)}</span> : ''}
          </div>
          <div class="meta">
            <ClipWhen clip={clip} />
            {views > 0 ? <span data-role="views">{viewsLabel(views)}</span> : ''}
            {top ? <span class="top-rx">{`${top.emoji} ${top.count}`}</span> : ''}
          </div>
        </div>
      </div>
    </div>
  );
}

function href(base: string, params: Record<string, string | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  const s = q.toString();
  return s ? `${base}${base.includes('?') ? '&' : '?'}${s}` : base;
}

/** A search box for the list at `basePath`; the game filter is kept. */
export function SearchBox(props: { basePath: string; search?: string; game?: string; withMe?: boolean; kind?: KindFilter; favorites?: boolean }): JSX.Element {
  return (
    <form class="search" method="get" action={e(props.basePath)} role="search">
      <svg class="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </svg>
      <input type="search" name="q" value={e(props.search ?? '')} placeholder="Search by title, game or friend" aria-label="Search clips" maxlength="100" />
      {props.game ? <input type="hidden" name="game" value={e(props.game)} /> : ''}
      {props.withMe ? <input type="hidden" name="with" value="me" /> : ''}
      {props.kind ? <input type="hidden" name="kind" value={props.kind} /> : ''}
      {props.favorites ? <input type="hidden" name="fav" value="1" /> : ''}
      <button type="submit" class="btn">Search</button>
    </form>
  );
}

/** The empty-list text: a search that found nothing says so. */
export function emptyText(search: string | undefined, otherwise: string): string {
  return search ? `No clips match “${search}”.` : otherwise;
}

export function GameFilter(props: { games: GameCount[]; active?: string; basePath: string; search?: string }): JSX.Element {
  if (props.games.length === 0) return '';
  return (
    <div class="chips game-chips">
      <a class={`chip${props.active ? '' : ' active'}`} href={e(href(props.basePath, { q: props.search }))}>
        All
      </a>
      {props.games.map((g) => (
        <a
          class={`chip${props.active === g.gameName ? ' active' : ''}`}
          href={e(href(props.basePath, { game: g.gameName, q: props.search }))}
          title={e(g.gameName)}
        >
          <img class="chip-icon" src={e(gameIconPath(g))} alt="" loading="lazy" />
          <span class="chip-name">{e(g.gameName)}</span>
          <span class="chip-count">{String(g.count)}</span>
        </a>
      ))}
      <button type="button" class="chip chip-more" aria-expanded="false" hidden></button>
    </div>
  );
}

/** How a profile's clips can be ordered; the first is the default. */
export const SORT_LABELS = { new: 'Newest', old: 'Oldest', views: 'Most viewed' } as const;

/**
 * One row over a list: search, a game dropdown and the order. Picking a game or an order applies
 * it at once (app.js); Enter in the search does too.
 */
export function ListTools(props: { basePath: string; games: GameCount[]; game?: string; search?: string; sort?: string; placeholder: string }): JSX.Element {
  const total = props.games.reduce((n, g) => n + g.count, 0);
  return (
    <form class="list-tools" method="get" action={e(props.basePath)} role="search">
      <label class="search-field">
        <svg class="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        <input type="search" name="q" value={e(props.search ?? '')} placeholder={e(props.placeholder)} aria-label="Search clips" maxlength="100" />
      </label>
      {props.games.length > 0 ? (
        <label class="tool-select">
          <select name="game" class="select" data-autosubmit aria-label="Game">
            <option value="">All games · {String(total)}</option>
            {props.games.map((g) => (
              <option value={e(g.gameName)} selected={props.game === g.gameName}>
                {e(g.gameName)} · {String(g.count)}
              </option>
            ))}
          </select>
        </label>
      ) : props.game ? (
        <input type="hidden" name="game" value={e(props.game)} />
      ) : (
        ''
      )}
      <label class="tool-select">
        <select name="sort" class="select" data-autosubmit aria-label="Sort by">
          {(Object.keys(SORT_LABELS) as (keyof typeof SORT_LABELS)[]).map((k) => (
            <option value={k === 'new' ? '' : k} selected={(props.sort ?? 'new') === k}>{SORT_LABELS[k]}</option>
          ))}
        </select>
      </label>
      <button type="submit" class="btn visually-hidden">Search</button>
    </form>
  );
}

export type KindFilter = 'clip' | 'screenshot' | undefined;

/** The feed's base path for a set of filters ("I'm in it", clips or screenshots, favorites). */
export function feedBase(withMe: boolean, kind: KindFilter, favorites = false): string {
  return href('/', { with: withMe ? 'me' : undefined, kind, fav: favorites ? '1' : undefined });
}

/** The feed's filters: "I'm in it" (clips you're tagged in), your favorites, and clips or screenshots only. */
export function FeedFilters(props: { withMe: boolean; kind: KindFilter; favorites?: boolean; game?: string; search?: string }): JSX.Element {
  const fav = !!props.favorites;
  // The game and the search stay when another filter is switched.
  const chip = (label: string, active: boolean, to: string, title?: string) => (
    <a class={`chip${active ? ' active' : ''}`} href={e(href(to, { game: props.game, q: props.search }))} title={title ?? ''}>
      {label}
    </a>
  );
  const kindTo = (k: KindFilter) => feedBase(props.withMe, props.kind === k ? undefined : k, fav);
  return (
    <div class="chips">
      {chip("I'm in it", props.withMe, feedBase(!props.withMe, props.kind, fav), 'Clips your friends tagged you in')}
      {chip('★ Favorites', fav, feedBase(props.withMe, props.kind, !fav), 'Clips you starred')}
      {chip('Clips', props.kind === 'clip', kindTo('clip'))}
      {chip('Screenshots', props.kind === 'screenshot', kindTo('screenshot'))}
    </div>
  );
}

export function Pager(props: { nextCursor: string | null; basePath: string; game?: string; search?: string; sort?: string }): JSX.Element {
  if (!props.nextCursor) return '';
  return (
    <div class="pager">
      <a class="btn" href={e(href(props.basePath, { game: props.game, q: props.search, sort: props.sort, cursor: props.nextCursor }))}>
        {props.sort === 'old' ? 'Newer clips' : props.sort === 'views' ? 'More clips' : 'Older clips'}
      </a>
    </div>
  );
}

export function ClipGrid(props: { items: ClipWithOwner[]; empty: string }): JSX.Element {
  if (props.items.length === 0) return <p class="empty">{e(props.empty)}</p>;
  return <div class="grid">{props.items.map((item) => <ClipCard item={item} />)}</div>;
}

/** The sign-up forms' "I agree" box: the terms, the privacy policy and the minimum age. */
export function TermsCheckbox(): JSX.Element {
  return (
    <label class="check-line">
      <input type="checkbox" name="acceptTerms" required />
      <span>
        I'm {MIN_AGE} or older and agree to the <a href="/terms" target="_blank">terms</a> and the{' '}
        <a href="/privacy" target="_blank">privacy policy</a>.
      </span>
    </label>
  );
}

/**
 * Asks why a clip or a profile is being reported; `data-action="report-open"` opens it.
 * `loggedOut`: a visitor without an account (clips only), who may leave a way to be answered. */
export function ReportDialog(props: { clipId?: string; username?: string; loggedOut?: boolean }): JSX.Element {
  const what = props.clipId ? 'this clip' : 'this profile';
  return (
    <dialog class="report-dialog">
      <form class="form" data-form="report" data-clip-id={props.clipId ?? ''} data-username={props.username ?? ''}>
        <h2>Report {what}</h2>
        <p class="muted">Only the admin sees reports. They don't tell anyone who sent one.</p>
        <fieldset class="choice-list">
          <label><input type="radio" name="reason" value="spam" required /> <span>Spam or ads</span></label>
          <label><input type="radio" name="reason" value="sexual" /> <span>Sexual content</span></label>
          <label><input type="radio" name="reason" value="violent" /> <span>Violence or gore (beyond a game)</span></label>
          <label><input type="radio" name="reason" value="hateful" /> <span>Hate or harassment</span></label>
          <label><input type="radio" name="reason" value="other" /> <span>Something else, or illegal content</span></label>
        </fieldset>
        <label>
          Anything to add? <span class="muted">(optional)</span>
          <textarea name="message" rows="3" maxlength="1000"></textarea>
        </label>
        {props.loggedOut ? (
          <label>
            Your email, if you'd like an answer <span class="muted">(optional)</span>
            <input name="contact" type="email" maxlength="200" autocomplete="email" />
          </label>
        ) : (
          ''
        )}
        <p class="error" role="alert" hidden></p>
        <div class="dialog-actions">
          <button class="btn ghost" type="button" data-action="dialog-close">Cancel</button>
          <button class="btn primary" type="submit">Send report</button>
        </div>
      </form>
    </dialog>
  );
}
