import type { AuthUser } from '../../auth/sessions.js';
import type { ClipWithOwner } from '../../clips/repo.js';
import { thumbnailUrl } from '../../clips/routes.js';
import { topReaction, type GameCount, type MyStorage } from '@klipt/shared';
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
        <SearchBox basePath="/me" search={props.search} game={props.game} kind={props.kind} favorites={props.favorites} />
      </div>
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
    </Layout>
  );
}
