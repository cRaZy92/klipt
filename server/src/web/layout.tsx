import Html from '@kitajs/html';
import type { AuthUser } from '../auth/sessions.js';
import { isFrame, looksTokens } from '@klipt/shared';
import { avatarUrl, type UserRefRow } from '../users/ref.js';

import { esc as e } from './escape.js';

/** The top bar's sections; the page passes its own so the bar can mark it. */
export type NavSection = 'feed' | 'me' | 'albums' | 'friends' | 'get-app' | 'admin' | 'account';

/** The app icon: a play triangle between two clip brackets (desktop/src-tauri/icons/source.svg). */
export function LogoMark(props: { size?: number }): JSX.Element {
  const size = String(props.size ?? 28);
  return (
    <svg class="logo-mark" width={size} height={size} viewBox="64 64 896 896" aria-hidden="true">
      <rect x="64" y="64" width="896" height="896" rx="200" fill="#7c5cff" />
      <path
        d="M300 300h-60v424h60M724 300h60v424h-60"
        fill="none"
        stroke="#fff"
        stroke-width="64"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
      <path d="M440 380v264l220-132z" fill="#fff" />
    </svg>
  );
}

/**
 * A friend's picture, or their initial on a colour picked from their name (each person keeps the
 * same one). The initial stays underneath: a picture that can't load is removed (app.js) and it shows.
 * `frame`: the ring they wear.
 */
export function Avatar(props: { name: string; url?: string | null; frame?: string | null; size?: 'sm' | 'md' | 'lg' }): JSX.Element {
  let hash = 0;
  for (const ch of props.name.toLowerCase()) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  const initial = [...props.name][0]?.toUpperCase() ?? '?';
  const frame = isFrame(props.frame) ? ` frame frame-${props.frame}` : '';
  return (
    <span class={`avatar ${props.size ?? 'sm'}${frame}`} style={`--h:${hash % 360}`} aria-hidden="true">
      {e(initial)}
      {props.url ? <img class="avatar-img" src={e(props.url)} alt="" loading="lazy" /> : ''}
    </span>
  );
}

/** The Avatar of a user row (`userRefColumns`). */
export function AvatarOf(props: { who: UserRefRow; size?: 'sm' | 'md' | 'lg' }): JSX.Element {
  return <Avatar name={props.who.displayName} url={avatarUrl(props.who, '')} frame={props.who.frame} size={props.size} />;
}

/** The logged-in user's accent and theme, over the stylesheet's defaults. */
function looksStyle(user: AuthUser): string {
  const vars = Object.entries(looksTokens(user.looks)).map(([k, v]) => `${k}:${v}`).join(';');
  return `<style>:root{${e(vars)}}</style>`;
}

export function Layout(props: {
  title: string;
  user: AuthUser | null;
  head?: string;
  nav?: NavSection;
  children?: Html.Children;
}): JSX.Element {
  const { title, user } = props;
  const link = (section: NavSection, href: string, label: string) => (
    <a href={href} aria-current={props.nav === section ? 'page' : undefined}>
      {label}
    </a>
  );
  const current = (section: NavSection) => (props.nav === section ? 'page' : undefined);
  /** Small screens: the main sections as a tab bar along the bottom, like an app. */
  const tab = (section: NavSection, href: string, label: string, icon: string, count = 0) => (
    <a href={href} aria-current={current(section)}>
      <span class="tab-icon">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          {icon}
        </svg>
        {count > 0 ? <span class="tab-count">{count > 99 ? '99+' : count}</span> : ''}
      </span>
      <span>{label}</span>
    </a>
  );
  return (
    '<!doctype html>' +
    (
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
          <meta name="color-scheme" content="dark" />
          <meta name="theme-color" content="#0b0a10" />
          <title>{e(title)} · Klipt</title>
          <link rel="preload" href="/static/fonts/bricolage-grotesque-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin="" />
          <link rel="icon" href="/favicon.ico" sizes="32x32" />
          <link rel="icon" href="/static/favicon.svg" type="image/svg+xml" />
          <link rel="apple-touch-icon" href="/static/icon-512.png" />
          <link rel="stylesheet" href="/static/app.css" />
          {user ? looksStyle(user) : ''}
          {props.head ?? ''}
        </head>
        <body class={user ? 'has-tabbar' : undefined}>
          <header class="topbar">
            <a class="brand" href="/" aria-label={user ? 'Klipt, go to the feed' : 'Klipt, go to the home page'}>
              <LogoMark />
              <span>Klipt</span>
            </a>
            {user ? (
              <>
                <nav class="nav" aria-label="Main">
                  {link('feed', '/', 'Feed')}
                  {link('me', '/me', 'My clips')}
                  {link('albums', '/albums', 'Albums')}
                  <a href="/friends" aria-current={props.nav === 'friends' ? 'page' : undefined}>Friends{user.friendRequests > 0 ? <span class="badge accent nav-count">{user.friendRequests}</span> : ''}</a>
                  {link('get-app', '/get-app', 'Get the app')}
                  {user.isAdmin ? (
                    <a href="/admin" aria-current={props.nav === 'admin' ? 'page' : undefined}>Admin{user.openQueue > 0 ? <span class="badge accent nav-count" title="Waiting in the queue">{user.openQueue}</span> : ''}</a>
                  ) : ''}
                </nav>
                <div class="account signed-in">
                  <a class="who" href={`/u/${encodeURIComponent(user.username)}`} title="Your profile">
                    <Avatar name={user.displayName} url={avatarUrl({ id: user.id, avatarVersion: user.avatarVersion }, '')} frame={user.looks.frame} />
                    <span>{e(user.displayName)}</span>
                    {user.newAchievements > 0 ? <span class="new-dot" title="New achievement"></span> : ''}
                  </a>
                  <a
                    class="btn ghost small"
                    href="/account"
                    aria-current={props.nav === 'account' ? 'page' : undefined}
                    title="Name, password, devices and feedback"
                  >
                    Account
                  </a>
                  <button type="button" class="btn ghost small" data-action="logout">Log out</button>
                  <details class="me-menu">
                    <summary aria-label="Your menu">
                      <Avatar name={user.displayName} url={avatarUrl({ id: user.id, avatarVersion: user.avatarVersion }, '')} frame={user.looks.frame} />
                      {user.newAchievements > 0 || (user.isAdmin && user.openQueue > 0) ? <span class="new-dot"></span> : ''}
                    </summary>
                    <div class="me-sheet">
                      <a class="me-head" href={`/u/${encodeURIComponent(user.username)}`}>
                        <Avatar name={user.displayName} url={avatarUrl({ id: user.id, avatarVersion: user.avatarVersion }, '')} frame={user.looks.frame} size="md" />
                        <span>
                          <strong>{e(user.displayName)}</strong>
                          <small>Your profile{user.newAchievements > 0 ? ' · new achievement' : ''}</small>
                        </span>
                      </a>
                      <a href="/account" aria-current={current('account')}>Account</a>
                      <a href="/get-app" aria-current={current('get-app')}>Get the app</a>
                      {user.isAdmin ? (
                        <a href="/admin" aria-current={current('admin')}>Admin{user.openQueue > 0 ? <span class="badge accent nav-count">{user.openQueue}</span> : ''}</a>
                      ) : ''}
                      <button type="button" data-action="logout">Log out</button>
                    </div>
                  </details>
                </div>
              </>
            ) : (
              <div class="account">
                <a class="btn ghost small" href="/login">Log in</a>
                <a class="btn primary small" href="/signup">Sign up</a>
              </div>
            )}
          </header>
          {user ? (
            <nav class="tabbar" aria-label="Main">
              {tab('feed', '/', 'Feed', '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9v11h14V9"/><path d="M10 20v-6h4v6"/>')}
              {tab('me', '/me', 'My clips', '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="m10 9 5 3-5 3z"/>')}
              {tab('albums', '/albums', 'Albums', '<rect x="3" y="7" width="18" height="13" rx="2.5"/><path d="M6 4h12"/>')}
              {tab('friends', '/friends', 'Friends', '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.6-3.6 3.3-6 6.5-6s5.9 2.4 6.5 6"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8"/><path d="M18 14.3c2 .8 3.2 2.9 3.5 5.7"/>', user.friendRequests)}
            </nav>
          ) : (
            ''
          )}
          {user && user.notices > 0 && props.nav !== 'account' ? (
            <a class="notice-banner" href="/account#notices">
              An admin took action on your clips or account. <strong>See what and why</strong>
            </a>
          ) : (
            ''
          )}
          <main class="container">{props.children}</main>
          <footer class="site-footer">
            <a href="/privacy">Privacy</a>
            <a href="/terms">Terms</a>
            <a href="/get-app">Get the app</a>
          </footer>
          <div id="toast" class="toast" role="status" hidden></div>
          <script src="/static/app.js" defer></script>
        </body>
      </html>
    )
  );
}
