import { REACTION_EMOJIS, type Clip, type ClipReactor } from '@klipt/shared';
import type { AuthUser } from '../../auth/sessions.js';
import { esc as e } from '../escape.js';
import { Avatar, Layout, LogoMark } from '../layout.js';
import { olderRecording, ReportDialog, skDate, viewsLabel } from '../components.js';
import { AlbumPicker } from './albums.js';
import { VISIBILITY_LABEL } from './me.js';

function meta(attr: 'property' | 'name', key: string, value: string | number): string {
  return `<meta ${attr}="${key}" content="${e(String(value))}" />`;
}

/**
 * The video link embeds play: the small copy (see clips/embed.ts), or the full video when that is
 * small itself. Null means no video in the embed, only the thumbnail as a large image, because
 * Discord drops the whole embed, title card included, when its og:video takes too long to fetch.
 */
export interface ShareEmbed {
  url: string;
  width: number;
  height: number;
}

export function shareHead(clip: Clip, embed: ShareEmbed | null = null): string {
  if (clip.kind === 'screenshot') {
    return [
      '<meta name="robots" content="noindex" />',
      meta('property', 'og:site_name', 'Klipt'),
      meta('property', 'og:type', 'website'),
      meta('property', 'og:title', clip.title),
      meta('property', 'og:description', clip.gameName ? `${clip.gameName} · screenshot by ${clip.owner.displayName}` : clip.owner.displayName),
      meta('property', 'og:url', clip.shareUrl),
      meta('property', 'og:image', clip.videoUrl),
      meta('property', 'og:image:width', clip.width),
      meta('property', 'og:image:height', clip.height),
      meta('name', 'twitter:card', 'summary_large_image'),
      meta('name', 'theme-color', '#7c5cff'),
    ].join('\n');
  }
  const description = clip.gameName ? `${clip.gameName} · clipped by ${clip.owner.displayName}` : clip.owner.displayName;
  const common = [
    '<meta name="robots" content="noindex" />',
    meta('property', 'og:site_name', 'Klipt'),
    meta('property', 'og:title', clip.title),
    meta('property', 'og:description', description),
    meta('property', 'og:url', clip.shareUrl),
    meta('property', 'og:image', clip.thumbnailUrl),
  ];
  if (!embed) {
    return [
      ...common,
      meta('property', 'og:type', 'website'),
      meta('property', 'og:image:width', clip.width),
      meta('property', 'og:image:height', clip.height),
      meta('name', 'twitter:card', 'summary_large_image'),
      meta('name', 'theme-color', '#7c5cff'),
    ].join('\n');
  }
  return [
    ...common,
    meta('property', 'og:type', 'video.other'),
    // Discord shows no og:description under a playing video, only an oEmbed author line.
    `<link rel="alternate" type="application/json+oembed" href="${e(`${clip.shareUrl}/oembed`)}" title="${e(clip.title)}" />`,
    meta('property', 'og:video', embed.url),
    meta('property', 'og:video:secure_url', embed.url),
    meta('property', 'og:video:type', 'video/mp4'),
    meta('property', 'og:video:width', embed.width),
    meta('property', 'og:video:height', embed.height),
    meta('name', 'twitter:card', 'player'),
    meta('name', 'theme-color', '#7c5cff'),
  ].join('\n');
}

/**
 * The oEmbed document a share page links to. Discord puts its author_name above the title of a
 * video embed, which is where who took the clip (and the game) goes.
 */
export function shareOembed(clip: Clip, baseUrl: string): Record<string, string> {
  return {
    version: '1.0',
    type: 'link',
    title: clip.title,
    author_name: clip.gameName ? `${clip.gameName} · clipped by ${clip.owner.displayName}` : `Clipped by ${clip.owner.displayName}`,
    author_url: `${baseUrl}/u/${encodeURIComponent(clip.owner.username)}`,
    provider_name: 'Klipt',
    provider_url: baseUrl,
  };
}

/** A small line icon for a button (24×24 stroke paths). */
function Icon(props: { d: string }): JSX.Element {
  return (
    <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d={props.d} />
    </svg>
  );
}

/** "My honest reaction": one emoji per person; the owner sees who reacted instead of picking. */
function Reactions(props: { clip: Clip; reactors?: ClipReactor[] }): JSX.Element {
  const { clip, reactors } = props;
  const reactions = clip.reactions;
  if (!reactions) return '';
  const owner = !!reactors;
  const who = (r: ClipReactor) =>
    [r.users.map((u) => e(u.displayName)).join(', '), r.visitors > 0 ? `${r.visitors} ${r.visitors === 1 ? 'visitor' : 'visitors'}` : '']
      .filter(Boolean)
      .join(' · ');
  return (
    <section class="reactions" aria-label="My honest reaction">
      <h2>My honest reaction</h2>
      <div class="rx-row">
        {REACTION_EMOJIS.map((emoji) => {
          const on = reactions.mine === emoji;
          const n = reactions.counts[emoji] ?? 0;
          return (
            <button type="button" class={on ? 'rx on' : 'rx'} data-action="react" data-emoji={emoji} aria-pressed={String(on)} {...(owner ? { disabled: true } : {})}>
              <span class="e">{emoji}</span>
              <span class="n">{n > 0 ? String(n) : ''}</span>
            </button>
          );
        }).join('')}
      </div>
      {reactors && reactors.length > 0 ? <ul class="reactors">{reactors.map((r) => `<li>${r.emoji} ${who(r)}</li>`).join('')}</ul> : ''}
    </section>
  );
}

/** Who's in the clip, and for the owner who watched it, with tagging right where the names are. */
function People(props: { clip: Clip; viewers?: string[] }): JSX.Element {
  const { clip, viewers } = props;
  // A visitor clip (drop link) takes no tags: its owner only sees who watched.
  const owner = !!viewers && !clip.visitor;
  const guests = clip.taggedGuests ?? [];
  const tag = (label: string) => (
    <button type="button" class="link-btn" data-action="tag" data-tagged={e([...clip.tagged, ...guests].join(', '))}>
      {label}
    </button>
  );
  const people = [
    ...clip.tagged.map((name, i) => `<a href="/u/${encodeURIComponent(name)}">${e(clip.taggedNames[i] ?? name)}</a>`),
    // Not on Klipt (yet): just the name.
    ...guests.map((name) => `<span class="guest" title="Not on Klipt yet">${e(name)}</span>`),
  ];
  if (people.length === 0 && !owner && !viewers) return '';
  return (
    <div class="share-people">
      {people.length > 0 ? (
        <p class="meta">
          <span data-role="tagged">
            With {people.join(', ')}
          </span>
          {owner ? tag('Edit') : ''}
        </p>
      ) : owner ? (
        <p class="meta">{tag("Tag who's in this clip")}</p>
      ) : (
        ''
      )}
      {viewers ? (
        <p class="meta seen-by" data-role="seen-by">
          {viewers.length > 0 ? `Seen by ${viewers.map((v) => e(v)).join(', ')}` : 'No friends have watched it yet.'}
        </p>
      ) : (
        ''
      )}
    </div>
  );
}

/** "Recorded 12. 3. 2023" for an old clip uploaded later (its upload date on hover), else the upload date. */
function ShareWhen(props: { clip: Clip }): JSX.Element {
  const recorded = olderRecording(props.clip);
  if (!recorded) return <span>{skDate(props.clip.createdAt)}</span>;
  return <span title={`Uploaded ${skDate(props.clip.createdAt)}`}>Recorded {skDate(recorded)}</span>;
}

/**
 * Over the video once it ends: the uploader's next clip to watch (the first of `clips` this tab
 * hasn't played, picked by app.js), or this one again. Once they're all watched, an invitation to
 * make your own clips takes its place: sign up when logged out, get the app when logged in.
 */
function UpNext(props: { current: Clip; clips: Clip[]; loggedOut: boolean }): JSX.Element {
  const { current, clips, loggedOut } = props;
  const here = `/c/${encodeURIComponent(current.id)}`;
  const replay = (
    <button type="button" class="btn ghost" data-action="replay">
      <Icon d="M3 12a9 9 0 0 1 15.5-6.2L21 8M21 3v5h-5M21 12a9 9 0 0 1-15.5 6.2L3 16M3 21v-5h5" />
      Replay
    </button>
  );
  return (
    <div class="up-next" data-current={e(current.id)} hidden>
      <div class="up-next-pick" role="group" aria-label="Up next" hidden>
        <span class="up-next-label">Up next</span>
        {clips
          .map((clip) => (
            <a class="next-card" href={`/c/${encodeURIComponent(clip.id)}`} data-clip-id={e(clip.id)} hidden>
              <img src={e(clip.thumbnailUrl)} alt="" loading="lazy" />
              <span class="next-text">
                <span class="next-title">{e(clip.title)}</span>
                <span class="next-meta">{e(clip.owner.displayName)}{clip.gameName ? ` · ${e(clip.gameName)}` : ''}</span>
              </span>
            </a>
          ))
          .join('')}
        <div class="up-next-actions">
          <a class="btn primary" data-action="play-next">
            <svg class="icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15l12-7.5z" /></svg>
            Play next
          </a>
          {replay}
        </div>
      </div>
      <div class="up-next-end" role="group" aria-label="Make your own clips" hidden>
        <LogoMark size={40} />
        <h2>Clip your own best moments</h2>
        <p>Klipt records your games in the background. Save a clip with one key and share it with friends.</p>
        <div class="up-next-actions">
          {loggedOut ? (
            <>
              <a class="btn primary" href={e(`/signup?next=${encodeURIComponent(here)}`)}>Create an account</a>
              <a class="btn" href="/get-app">Get the app</a>
            </>
          ) : (
            <a class="btn primary" href="/get-app">Get the app</a>
          )}
        </div>
        {replay}
      </div>
    </div>
  );
}

export function SharePage(props: {
  user: AuthUser | null;
  clip: Clip;
  /** The video link embeds play, or null for a thumbnail-only embed (see ShareEmbed). */
  embed?: ShareEmbed | null;
  canDelete: boolean;
  /** Friends who watched it; only given to the owner. */
  viewers?: string[];
  /** Offered when the video ends: other Public clips of the same uploader (see listUpNext). */
  upNext?: Clip[];
  /** Who reacted; only given to the owner. */
  reactors?: ClipReactor[];
}): JSX.Element {
  const { clip } = props;
  const isOwner = !!props.user && props.user.username === clip.owner.username;
  // Logged out too: anyone may report illegal content.
  const canReport = !isOwner;
  return (
    <Layout title={clip.title} user={props.user} head={shareHead(clip, props.embed ?? null)}>
      <div class="share" style={`--ar:${clip.width > 0 && clip.height > 0 ? `${clip.width}/${clip.height}` : '16/9'}`}>
        {clip.kind === 'screenshot' ? (
          <img class="shot" src={e(clip.videoUrl)} alt={e(clip.title)} data-view-url={`/api/clips/${e(clip.id)}/view`} />
        ) : (
          <div class="share-player">
            <video
              controls
              {...{ playsinline: true, preload: "metadata" }}
              poster={e(clip.thumbnailUrl)}
              src={e(clip.videoUrl)}
              data-view-url={`/api/clips/${e(clip.id)}/view`}
            ></video>
            <UpNext current={clip} clips={props.upNext ?? []} loggedOut={!props.user} />
          </div>
        )}
        <aside class="share-info" data-clip-id={e(clip.id)}>
          {clip.hidden ? (
            <p class="notice hidden-notice">
              {isOwner ? 'An admin hid this clip after a report. Only you and admins can see it.' : 'Hidden by an admin: only its owner and admins see it.'}
            </p>
          ) : (
            ''
          )}
          {clip.gameName ? <p class="share-game">{e(clip.gameName)}</p> : ''}
          <h1 data-role="title">{e(clip.title)}</h1>
          {clip.visitor ? (
            // Sent through a drop link by someone without an account: the maker didn't make it.
            <p class="share-visitor">
              <span>
                Sent to <strong>{e(clip.owner.displayName)}</strong> via drop link
              </span>
              <span class="meta">
                <ShareWhen clip={clip} />
                <span data-role="views">{viewsLabel(clip.views)}</span>
              </span>
            </p>
          ) : (
            <a class="share-owner" href={`/u/${encodeURIComponent(clip.owner.username)}`}>
              <Avatar name={clip.owner.displayName} url={clip.owner.avatarUrl} frame={clip.owner.frame} size="md" />
              <span>
                <strong>{e(clip.owner.displayName)}</strong>
                <span class="meta">
                  <ShareWhen clip={clip} />
                  <span data-role="views">{viewsLabel(clip.views)}</span>
                </span>
              </span>
            </a>
          )}
          <People clip={clip} viewers={props.viewers} />
          <Reactions clip={clip} reactors={props.reactors} />
          <div class="share-main">
            <button type="button" class="btn primary" data-action="copy" data-url={e(clip.shareUrl)}>
              <Icon d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1" />
              Copy link
            </button>
            {props.user && !clip.visitor ? (
              <button type="button" class={`btn fav${clip.favorite ? ' on' : ''}`} data-action="favorite" aria-pressed={String(clip.favorite)}>
                {clip.favorite ? '★ Favorite' : '☆ Favorite'}
              </button>
            ) : (
              ''
            )}
            {props.user ? (
              <button type="button" class="btn" data-action="album-pick" title="Put this clip in one of your albums">
                <Icon d="M4 6h16M4 12h10M4 18h7M18 14v6M15 17h6" />
                Add to album
              </button>
            ) : (
              ''
            )}
          </div>
          {isOwner ? (
            <div class="share-owner-tools">
              <button type="button" class="btn small" data-action="rename" data-title={e(clip.title)}>Rename</button>
              {clip.visitor ? '' : <select class="select small" data-action-change="visibility" aria-label="Who finds this clip" title="The link works for anyone in all three; this decides where the clip is listed">
                {(['link', 'friends', 'public'] as const).map((v) => (
                  <option value={v} selected={clip.visibility === v}>{VISIBILITY_LABEL[v]}</option>
                ))}
              </select>}
            </div>
          ) : (
            ''
          )}
          <div class="share-more">
            <a class="btn ghost small" href={e(`${clip.videoUrl}?download=1`)} download="">
              <Icon d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 20h14" />
              Download
            </a>
            {props.canDelete ? (
              <button
                type="button"
                class="btn ghost small danger"
                data-action="delete"
                data-redirect="/"
                data-own={props.user?.username === props.clip.owner.username ? '1' : '0'}
              >
                <Icon d="M5 7h14M10 7V5h4v2M7 7l1 13h8l1-13" />
                Delete
              </button>
            ) : (
              ''
            )}
            {props.user?.isAdmin && !isOwner ? (
              <button type="button" class="btn ghost small" data-action="admin-hide" data-hidden={String(!!clip.hidden)}>
                {clip.hidden ? 'Unhide' : 'Hide'}
              </button>
            ) : (
              ''
            )}
            {canReport ? (
              <button type="button" class="btn ghost small" data-action="report-open">
                <Icon d="M5 21V4m0 0h11l-2 4 2 4H5" />
                Report
              </button>
            ) : (
              ''
            )}
          </div>
        </aside>
        {props.user ? <AlbumPicker clipId={clip.id} /> : ''}
        {canReport ? <ReportDialog clipId={clip.id} loggedOut={!props.user} /> : ''}
      </div>
    </Layout>
  );
}
