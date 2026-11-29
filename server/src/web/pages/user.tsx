import { esc as e } from '../escape.js';
import type { FriendState, GameCount } from '@klipt/shared';
import type { AuthUser } from '../../auth/sessions.js';
import type { ClipWithOwner, ProfileStats } from '../../clips/repo.js';
import { ClipGrid, emptyText, ListTools, Pager, ReportDialog, viewsLabel } from '../components.js';
import { AvatarOf, Layout } from '../layout.js';
import { RarestBadges } from '../badges.js';
import { avatarUrl } from '../../users/ref.js';
import { joinedLabel, type EarnedAchievement } from '@klipt/shared';
import type { UserRefRow } from '../../users/ref.js';

/** Add friend / Requested / Accept / Friends, for someone else's profile. */
function FriendButton(props: { state: FriendState | null; username: string; loginNext: string }): JSX.Element {
  const name = e(props.username);
  if (props.state === null) {
    return <a class="btn primary" href={`/login?next=${encodeURIComponent(props.loginNext)}`}>Log in to add</a>;
  }
  if (props.state === 'self') return <></>;
  const button = (action: string, label: string, cls = 'btn') => (
    <button type="button" class={cls} data-action={action} data-username={name}>
      {label}
    </button>
  );
  return (
    <div class="friend-button" data-friend-state={props.state}>
      {props.state === 'none' ? button('friend-add', 'Add friend', 'btn primary') : ''}
      {props.state === 'outgoing' ? <>{button('friend-remove', 'Requested · Cancel')}</> : ''}
      {props.state === 'incoming' ? <>{button('friend-add', 'Accept', 'btn primary')}{button('friend-remove', 'Decline')}</> : ''}
      {props.state === 'friends' ? <>
        <span class="badge">Friends</span>
        {button('friend-remove', 'Unfriend', 'btn small')}
      </> : ''}
    </div>
  );
}

export function UserPage(props: {
  user: AuthUser | null;
  username: string;
  displayName: string;
  items: ClipWithOwner[];
  nextCursor: string | null;
  games: GameCount[];
  game?: string;
  search?: string;
  sort?: string;
  /** Null: the full profile is hidden from this viewer (a Friends profile, not a friend). */
  stats: ProfileStats | null;
  /** Where the viewer stands with the owner; null when logged out. */
  friendState: FriendState | null;
  /** Where "Log in to add" comes back to. */
  loginNext: string;
  /** The profile's owner as others see them. */
  owner: UserRefRow;
  /** Their equipped banner, if any. */
  banner: string | null;
  /** Rarest first. */
  badges: EarnedAchievement[];
  joinedAt: Date;
  /** The viewer blocked them. */
  blockedByMe?: boolean;
  /** Their Favorites album, when the viewer may see it. */
  favorites?: { count: number; coverUrl: string | null } | null;
}): JSX.Element {
  const { stats } = props;
  const other = props.friendState !== null && props.friendState !== 'self';
  const base = `/u/${encodeURIComponent(props.username)}`;
  const favorites = props.favorites && (props.favorites.count > 0 || props.friendState === 'self') ? props.favorites : null;
  const who = { name: props.displayName, avatarUrl: avatarUrl(props.owner, '') };
  return (
    <Layout title={props.displayName} user={props.user}>
      <header class={`profile-head${props.banner ? ` has-banner banner-${props.banner}` : ''}`}>
        <div class="ph-actions">
          {props.blockedByMe ? (
            <div class="friend-button">
              <span class="badge">Blocked</span>
              <button type="button" class="btn small" data-action="unblock" data-username={e(props.username)}>Unblock</button>
            </div>
          ) : (
            <FriendButton state={props.friendState} username={props.username} loginNext={props.loginNext} />
          )}
          {other ? (
            <details class="profile-menu">
              <summary class="btn ghost small" aria-label="More">•••</summary>
              <div class="menu">
                <button type="button" data-action="report-open">Report profile</button>
                {props.blockedByMe ? '' : <button type="button" class="danger" data-action="block" data-username={e(props.username)}>Block</button>}
              </div>
            </details>
          ) : (
            ''
          )}
        </div>
        <div class="ph-main">
          <AvatarOf who={props.owner} size="lg" />
          <div class="ph-id">
            <h1>{e(props.displayName)}</h1>
            <p class="muted handle">
              {props.displayName !== props.username ? <>@{e(props.username)} · </> : ''}
              <span class="joined">{joinedLabel(props.joinedAt)}</span>
            </p>
            <RarestBadges earned={props.badges} who={who} />
          </div>
          {(stats && stats.clips > 0) || favorites ? (
            <div class="ph-stats">
              <div class="ph-numbers">
                {stats && stats.clips > 0 ? <>
                  <div class="ph-stat" data-stat="clips"><b>{stats.clips}</b><span>{stats.clips === 1 ? 'clip' : 'clips'}</span></div>
                  <div class="ph-stat" data-stat="views"><b>{stats.views}</b><span>{stats.views === 1 ? 'view' : 'views'}</span></div>
                </> : ''}
                {favorites ? (
                  <a class="ph-stat fav" data-stat="favorites" href={`${base}/favorites`} title={`Clips ${props.friendState === 'self' ? 'you' : e(props.displayName)} starred`}>
                    <b>{favorites.count}</b><span>★ favorites</span>
                  </a>
                ) : (
                  ''
                )}
              </div>
              {stats?.top ? (
                <p class="ph-top" data-stat="top">
                  <span>Most watched</span>
                  <a href={`/c/${e(stats.top.id)}`}>{e(stats.top.title)}</a>
                  <span>{viewsLabel(stats.top.views)}</span>
                </p>
              ) : (
                ''
              )}
            </div>
          ) : (
            ''
          )}
        </div>
      </header>
      {other ? <ReportDialog username={props.username} /> : ''}
      {props.blockedByMe ? <p class="muted profile-private">You blocked {e(props.displayName)}. You don't see each other's clips, and they can't add you.</p> : ''}
      {stats === null && !props.blockedByMe ? <p class="muted profile-private">Only friends see everything {e(props.displayName)} posts. These are their public clips.</p> : ''}
      <ListTools basePath={base} games={props.games} game={props.game} search={props.search} sort={props.sort} placeholder={`Search ${props.displayName}'s clips`} />
      <ClipGrid items={props.items} empty={emptyText(props.search, props.game ? 'No clips for this game.' : 'No clips here yet.')} />
      <Pager nextCursor={props.nextCursor} basePath={base} game={props.game} search={props.search} sort={props.sort} />
    </Layout>
  );
}
