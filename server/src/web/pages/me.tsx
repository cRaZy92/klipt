import type { AuthUser } from '../../auth/sessions.js';
import type { ClipWithOwner } from '../../clips/repo.js';
import { thumbnailUrl } from '../../clips/routes.js';
import { topReaction, type DropLink, type GameCount, type MyStorage } from '@klipt/shared';
import { ClipWhen, emptyText, formatDuration, formatSize, GameFilter, Pager, ProcessingPill, SearchBox, viewsLabel, type KindFilter } from '../components.js';
import { Layout } from '../layout.js';

import { esc as e } from '../escape.js';

/**
 * Your clip in the grid: the Feed's card, with who finds it in place of your own name. Its link,
 * visibility, name and deletion are on the clip's page.
 */
function MyClipCard(props: { item: ClipWithOwner }): JSX.Element {
  const { clip, views } = props.item;
  const top = props.item.reactions ? topReaction(props.item.reactions.counts) : null;
  return (
    <div class="card my-card" data-clip-id={clip.id}>
      <div class="thumb">
        <img src={thumbnailUrl(clip, '')} alt="" loading="lazy" width="320" height="180" />
        <ProcessingPill state={clip.transcodeState} />
        {props.item.favorite ? <span class="fav-mark" title="In your favorites">★</span> : ''}
        <span class="dur">{clip.kind === 'screenshot' ? 'Screenshot' : formatDuration(clip.durationMs)}</span>
        <span class={`vis-mark vis-${clip.visibility}`} data-role="visibility">{VISIBILITY_LABEL[clip.visibility]}</span>
      </div>
      <div class="card-text">
        <a class="card-title card-link" href={`/c/${clip.id}`} data-role="title">{e(clip.title)}</a>
        <div class="meta">
          {clip.gameName ? <span class="meta-game">{e(clip.gameName)}</span> : ''}
          <ClipWhen clip={clip} />
          {views > 0 ? <span data-role="views">{viewsLabel(views)}</span> : ''}
          {top ? <span class="top-rx">{`${top.emoji} ${top.count}`}</span> : ''}
        </div>
      </div>
    </div>
  );
}

/** How each visibility reads in lists. */
export const VISIBILITY_LABEL = { link: 'Link only', friends: 'Friends', public: 'Public' } as const;

/** My clips' base path for a set of filters. */
function myBase(kind: KindFilter, favorites: boolean): string {
  const q = new URLSearchParams();
  if (kind) q.set('kind', kind);
  if (favorites) q.set('fav', '1');
  const query = q.toString();
  return query ? `/me?${query}` : '/me';
}

/** Your favorites, and clips or screenshots only; the game and the search stay. */
function MyFilters(props: { kind: KindFilter; favorites: boolean; game?: string; search?: string }): JSX.Element {
  const keep = (to: string) => {
    const q = new URLSearchParams();
    if (props.game) q.set('game', props.game);
    if (props.search) q.set('q', props.search);
    const extra = q.toString();
    return extra ? `${to}${to.includes('?') ? '&' : '?'}${extra}` : to;
  };
  const chip = (label: string, active: boolean, to: string) => (
    <a class={`chip${active ? ' active' : ''}`} href={e(keep(to))}>
      {label}
    </a>
  );
  const kindTo = (k: KindFilter) => myBase(props.kind === k ? undefined : k, props.favorites);
  return (
    <div class="chips">
      {chip('★ Favorites', props.favorites, myBase(props.kind, !props.favorites))}
      {chip('Clips', props.kind === 'clip', kindTo('clip'))}
      {chip('Screenshots', props.kind === 'screenshot', kindTo('screenshot'))}
    </div>
  );
}

export function MePage(props: {
  user: AuthUser;
  items: ClipWithOwner[];
  nextCursor: string | null;
  games: GameCount[];
  game?: string;
  search?: string;
  kind?: KindFilter;
  favorites?: boolean;
  storage: MyStorage;
  drops: DropLink[];
  /** How many of your clips are in Recently deleted. */
  trashed?: number;
}): JSX.Element {
  const { storage } = props;
  const base = myBase(props.kind, !!props.favorites);
  return (
    <Layout title="My clips" user={props.user} nav="me">
      <div class="page-head">
        <div>
          <h1>My clips</h1>
          {storage.clips > 0 || (storage.gifs ?? 0) > 0 ? (
            <p class="page-sub" data-role="storage">
              {storage.clips === 1 ? '1 clip' : `${storage.clips} clips`}
              {storage.gifs ? (storage.gifs === 1 ? ', 1 GIF' : `, ${storage.gifs} GIFs`) : ''}, {formatSize(storage.bytes)} on the server
            </p>
          ) : (
            ''
          )}
        </div>
        <div class="page-head-tools">
          <SearchBox basePath="/me" search={props.search} game={props.game} kind={props.kind} favorites={props.favorites} />
          {props.trashed ? (
            <a class="btn ghost" href="/me/deleted">
              {`Recently deleted (${props.trashed})`}
            </a>
          ) : (
            ''
          )}
          <button type="button" class="btn" data-action="drop-link-new" title="A link someone without an account sends you a video through">
            Drop link
          </button>
        </div>
      </div>
      <DropLinkDialog />
      <MyFilters kind={props.kind} favorites={!!props.favorites} game={props.game} search={props.search} />
      <GameFilter games={props.games} active={props.game} basePath={base} search={props.search} />
      {props.items.length === 0 ? (
        <p class="empty">
          {e(emptyText(props.search, props.favorites ? 'None of your clips are starred.' : "You haven't uploaded any clips yet."))}
        </p>
      ) : (
        <div class="grid">{props.items.map((item) => <MyClipCard item={item} />)}</div>
      )}
      <Pager nextCursor={props.nextCursor} basePath={base} game={props.game} search={props.search} />
      <DropLinks drops={props.drops} />
    </Layout>
  );
}

const STATE_LABEL: Record<DropLink['state'], string> = { open: 'open', used: 'used up', expired: 'expired', off: 'turned off' };

/** "1 clip · open", "2 of 5 clips · used up". */
export function dropLinkLabel(link: Pick<DropLink, 'kind' | 'maxClips' | 'clipsReceived' | 'state'>): string {
  const count = link.kind === 'single' ? '1 clip' : `${link.clipsReceived} of ${link.maxClips} clips`;
  return `${count} · ${STATE_LABEL[link.state]}`;
}

/** Making a drop link: one clip, or up to N within a day, and a note for yourself. */
function DropLinkDialog(): JSX.Element {
  return (
    <dialog class="drop-link-dialog" aria-labelledby="drop-link-title">
      <form class="stack" data-role="drop-link-form">
        <h2 id="drop-link-title">New drop link</h2>
        <p class="muted">Whoever opens it sends you a video from their browser, no account needed, and gets a link to share.</p>
        <label class="radio">
          <input type="radio" name="kind" value="single" checked />
          <span>1 clip <small class="muted">(open 7 days)</small></span>
        </label>
        <label class="radio">
          <input type="radio" name="kind" value="multi" />
          <span>
            Up to <input type="number" name="maxClips" min="2" max="10" value="5" class="input tiny" aria-label="How many clips" /> clips within 24 hours
          </span>
        </label>
        <label class="field">
          <span>Note for you</span>
          <input type="text" name="note" maxlength="60" placeholder="for Peter" class="input" />
        </label>
        <div class="drop-link-made" data-role="drop-link-made" hidden>
          <p class="drop-link" data-role="drop-link-url"></p>
        </div>
        <div class="home-cta">
          <button type="submit" class="btn primary" data-role="drop-link-create">Create link</button>
          <button type="button" class="btn" data-action="dialog-close">Close</button>
        </div>
      </form>
    </dialog>
  );
}

/** Your drop links and what came through each. */
function DropLinks(props: { drops: DropLink[] }): JSX.Element {
  if (props.drops.length === 0) return '';
  return (
    <section class="drop-links">
      <h2>Drop links</h2>
      <ul class="rows plain">
        {props.drops.map((d) => (
          <li class={`row drop-link-row ${d.state}`} data-drop-id={e(d.id)}>
            <div class="row-main">
              <strong>{d.note ? e(d.note) : 'Drop link'}</strong>
              <div class="meta">
                <span>{dropLinkLabel(d)}</span>
                <span>{d.state === 'open' ? `until ${new Date(d.expiresAt).toLocaleString('sk-SK', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Bratislava' })}` : ''}</span>
              </div>
              {d.clips.length > 0 ? (
                <ul class="plain drop-link-clips">
                  {d.clips.map((c) => (
                    <li data-clip-id={e(c.id)}>
                      <a href={e(c.shareUrl)}>
                        <img src={e(c.thumbnailUrl)} alt="" loading="lazy" width="96" height="54" />
                        <span data-role="title">{e(c.title)}</span>
                      </a>
                      <span class="muted">{formatSize(c.sizeBytes)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                ''
              )}
            </div>
            {d.state === 'open' ? (
              <>
                <button type="button" class="btn small" data-action="copy" data-url={e(d.url)}>Copy link</button>
                <button type="button" class="btn small ghost" data-action="drop-link-off">Turn off</button>
              </>
            ) : (
              ''
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
