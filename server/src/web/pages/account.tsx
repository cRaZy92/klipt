import type { MyStorage, SessionInfo, UserNotice } from '@klipt/shared';
import { noticeText } from '../../users/notices.js';
import type { UserRefRow } from '../../users/ref.js';
import type { AuthUser } from '../../auth/sessions.js';
import { formatSize, relativeDate } from '../components.js';
import { esc as e } from '../escape.js';
import { ACCENTS, ACHIEVEMENTS, BANNERS, FRAMES, THEMES, type CosmeticId } from '@klipt/shared';
import { avatarUrl } from '../../users/ref.js';
import { Avatar, AvatarOf, Layout } from '../layout.js';

/** Why a cosmetic is locked: the achievement that unlocks it (a hidden one stays a secret). */
function unlocksWith(id: CosmeticId): string {
  const a = ACHIEVEMENTS.find((x) => x.reward === id);
  if (!a) return 'Locked';
  return a.hidden ? 'Unlocks with a hidden achievement' : `Unlocks with ${a.name}`;
}

/** One choice in the looks form: a radio, disabled (with what unlocks it) while locked. */
function Choice(props: { kind: 'accent' | 'theme' | 'frame' | 'banner'; id: string | null; name: string; checked: boolean; unlocked: Set<string>; children?: JSX.Element }): JSX.Element {
  const cid = `${props.kind}:${props.id}` as CosmeticId;
  const locked = props.id !== null && !props.unlocked.has(cid);
  return (
    <label class={`look-choice look-${props.kind}${locked ? ' locked' : ''}`} title={e(locked ? `${props.name}: ${unlocksWith(cid)}` : props.name)}>
      <input type="radio" name={props.kind} value={props.id ?? ''} checked={props.checked} disabled={locked} />
      {props.children ?? ''}
      <span class="look-name">{e(props.name)}</span>
      {locked ? <span class="look-lock" aria-label={e(unlocksWith(cid))}>🔒</span> : ''}
    </label>
  );
}

/** The device a session reported (desktop app version and OS), if it did. */
export interface AccountSession extends SessionInfo {
  appVersion: string | null;
  os: string | null;
}

/** "12 clips and screenshots, 3 GIFs" */
function uploadsLabel(s: MyStorage): string {
  const parts = [];
  if (s.clips) parts.push(s.clips === 1 ? '1 clip or screenshot' : `${s.clips} clips and screenshots`);
  if (s.gifs) parts.push(s.gifs === 1 ? '1 GIF' : `${s.gifs} GIFs`);
  return parts.join(', ');
}

/** Your name, password, signed-in devices, and a way to send a problem or an idea to the admin. */
export function AccountPage(props: {
  user: AuthUser;
  sessions: AccountSession[];
  unlocked: CosmeticId[];
  /** Unused recovery codes left. */
  codesLeft: number;
  blocked: UserRefRow[];
  /** What admins did about your clips or account (newest first). */
  notices: UserNotice[];
  /** Whether you're the only admin (who can't delete their account). */
  lastAdmin: boolean;
  /** What you uploaded: the size of "Download all my clips". */
  storage: MyStorage;
}): JSX.Element {
  const { user } = props;
  const unlocked = new Set<string>(props.unlocked);
  const picture = avatarUrl({ id: user.id, avatarVersion: user.avatarVersion }, '');
  const looks = user.looks;
  const tabs: { id: string; name: string; dot?: string }[] = [
    { id: 'profile', name: 'Profile' },
    { id: 'looks', name: 'Looks' },
    { id: 'privacy', name: 'Privacy' },
    { id: 'security', name: 'Password & devices', dot: props.codesLeft === 0 ? 'No recovery codes left' : undefined },
    { id: 'data', name: 'Your data' },
    { id: 'feedback', name: 'Feedback' },
  ];
  return (
    <Layout title="Account" user={user} nav="account">
      <div class="account-page">
        <header class={`account-head${looks.banner ? ` has-banner banner-${looks.banner}` : ''}`}>
          <Avatar name={user.displayName} url={picture} frame={looks.frame} size="lg" />
          <div class="account-who">
            <h1>{e(user.displayName)}</h1>
            <p class="muted">
              @{e(user.username)}
              {user.isAdmin ? <span class="badge">admin</span> : ''}
            </p>
          </div>
          <a class="btn" href={`/u/${encodeURIComponent(user.username)}`}>View my profile</a>
        </header>

        {props.notices.length > 0 ? (
          <section class="panel notices" id="notices">
            <h2>Notices from the admin</h2>
            <ul class="rows plain">
              {props.notices.map((n) => (
                <li class={`row notice${n.isNew ? ' new' : ''}`}>
                  <div class="row-main">
                    {n.isNew ? <span class="badge accent">new</span> : ''}{' '}
                    {n.kind === 'clip_hidden' && n.clipId ? (
                      <a href={`/c/${encodeURIComponent(n.clipId)}`}>{e(noticeText(n))}</a>
                    ) : (
                      e(noticeText(n))
                    )}
                    <div class="meta">
                      <span>{relativeDate(new Date(n.createdAt))}</span>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
            <p class="muted">
              The <a href="/terms#rules">terms</a> list the rules. If you think a decision is wrong, tell the admin
              (<a href="#feedback">Feedback</a>) and it will be looked at again.
            </p>
          </section>
        ) : (
          ''
        )}

        <div class="account-layout">
          <nav class="account-nav" aria-label="Account sections">
            {tabs.map((t) => (
              <a href={`#${t.id}`} data-tab-link={t.id}>
                {e(t.name)}
                {t.dot ? <span class="account-dot" title={e(t.dot)} aria-label={e(t.dot)}></span> : ''}
              </a>
            ))}
          </nav>

          <div class="account-sections">
            <section class="account-section" id="profile" data-tab="profile">
              <h2>Profile</h2>
              <div class="panel">
                <h3>Picture</h3>
                <form class="form avatar-form" data-form="avatar">
                  <Avatar name={user.displayName} url={picture} frame={looks.frame} size="lg" />
                  <input type="file" name="picture" accept="image/jpeg,image/png,image/webp" hidden />
                  <div>
                    <p class="muted">Shown on your clips, albums and profile. JPEG, PNG or WebP.</p>
                    <div class="avatar-actions">
                      <button class="btn primary" type="button" data-action="choose-avatar">{picture ? 'Change picture' : 'Choose picture'}</button>
                      {picture ? <button class="btn ghost" type="button" data-action="remove-avatar">Remove</button> : ''}
                    </div>
                  </div>
                  <p class="error" role="alert" hidden></p>
                </form>
              </div>
              <div class="panel">
                <h3>Display name</h3>
                <p class="muted">
                  Friends see this name on your clips. You still log in as <strong>{e(user.username)}</strong>.
                </p>
                <form class="form inline-form" data-form="profile">
                  <label>
                    <span class="visually-hidden">Display name</span>
                    <input name="displayName" value={e(user.customName ?? '')} placeholder={e(user.username)} maxlength="32" autocomplete="nickname" />
                  </label>
                  <button class="btn primary" type="submit">Save name</button>
                  <p class="error" role="alert" hidden></p>
                </form>
              </div>
            </section>

            <section class="account-section" id="looks" data-tab="looks">
              <h2>Looks</h2>
              <p class="section-note">
                Colours and themes change what you see. Frames and banners are what friends see on you. Achievements
                unlock more of them. Changes save as soon as you pick one.
              </p>
              <form class="form looks-form" data-form="looks">
                <fieldset class="panel">
                  <legend>Accent colour</legend>
                  <div class="look-row">
                    {ACCENTS.map((a) => (
                      <Choice kind="accent" id={a.id} name={a.name} checked={looks.accent === a.id} unlocked={unlocked}>
                        <span class="swatch" style={`--c:${a.color}`}></span>
                      </Choice>
                    ))}
                  </div>
                </fieldset>
                <fieldset class="panel">
                  <legend>Theme</legend>
                  <div class="look-row">
                    {THEMES.map((t) => (
                      <Choice kind="theme" id={t.id} name={t.name} checked={looks.theme === t.id} unlocked={unlocked}>
                        <span class="theme-chip" style={`--b:${t.tokens['--bg']};--s:${t.tokens['--surface-3']};--t:${t.tokens['--text']}`}></span>
                      </Choice>
                    ))}
                  </div>
                </fieldset>
                <fieldset class="panel">
                  <legend>Avatar frame</legend>
                  <div class="look-row">
                    <Choice kind="frame" id={null} name="None" checked={looks.frame === null} unlocked={unlocked}>
                      <Avatar name={user.displayName} url={picture} size="md" />
                    </Choice>
                    {FRAMES.map((f) => (
                      <Choice kind="frame" id={f.id} name={f.name} checked={looks.frame === f.id} unlocked={unlocked}>
                        <Avatar name={user.displayName} url={picture} frame={f.id} size="md" />
                      </Choice>
                    ))}
                  </div>
                </fieldset>
                <fieldset class="panel">
                  <legend>Profile banner</legend>
                  <div class="look-row">
                    <Choice kind="banner" id={null} name="None" checked={looks.banner === null} unlocked={unlocked}>
                      <span class="banner-chip banner-none"></span>
                    </Choice>
                    {BANNERS.map((b) => (
                      <Choice kind="banner" id={b.id} name={b.name} checked={looks.banner === b.id} unlocked={unlocked}>
                        <span class={`banner-chip banner-${b.id}`}></span>
                      </Choice>
                    ))}
                  </div>
                </fieldset>
                <p class="error" role="alert" hidden></p>
              </form>
            </section>

            <section class="account-section" id="privacy" data-tab="privacy">
              <h2>Privacy</h2>
              <div class="panel">
                <h3>Who sees your profile</h3>
                <p class="muted">Also the default for new uploads. You can still pick per clip, and older clips stay as they are.</p>
                <form class="form option-list" data-form="profile-visibility">
                  <label class="option">
                    <input type="radio" name="profileVisibility" value="friends" checked={user.profileVisibility === 'friends'} />
                    <span>
                      <strong>Friends</strong>
                      <span class="muted">Others see only your name, picture and public clips.</span>
                    </span>
                  </label>
                  <label class="option">
                    <input type="radio" name="profileVisibility" value="public" checked={user.profileVisibility === 'public'} />
                    <span>
                      <strong>Public</strong>
                      <span class="muted">Anyone with the link sees your profile and public clips.</span>
                    </span>
                  </label>
                  <p class="error" role="alert" hidden></p>
                </form>
              </div>
              <div class="panel">
                <form class="form option-list" data-form="show-favorites">
                  <label class="option switch-row">
                    <span>
                      <strong>Show my favorites</strong>
                      <span class="muted">A Favorites album on your profile with the clips you starred. Visitors only see the ones they could see anyway.</span>
                    </span>
                    <input type="checkbox" class="switch" name="showFavorites" checked={user.showFavorites} />
                  </label>
                  <p class="error" role="alert" hidden></p>
                </form>
              </div>
              <div class="panel">
                <h3>Blocked</h3>
                {props.blocked.length === 0 ? (
                  <p class="muted">Nobody. Block someone from the ••• menu on their profile.</p>
                ) : (
                  <ul class="rows plain">
                    {props.blocked.map((b) => (
                      <li class="row">
                        <AvatarOf who={b} size="md" />
                        <div class="row-main">
                          <a href={`/u/${encodeURIComponent(b.username)}`}><strong>{e(b.displayName)}</strong></a>
                          {b.displayName !== b.username ? <span class="muted"> @{e(b.username)}</span> : ''}
                        </div>
                        <button type="button" class="btn small" data-action="unblock" data-username={e(b.username)}>Unblock</button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>

            <section class="account-section" id="security" data-tab="security">
              <h2>Password &amp; devices</h2>
              <div class="panel">
                <h3>Signed in on</h3>
                <p class="muted">Sign out anywhere you don't recognise.</p>
                <ul class="rows plain">
                  {props.sessions.map((s) => (
                    <li class="row session" data-session-id={s.id}>
                      <div class="row-main">
                        <strong>{e(s.label ?? (s.kind === 'web' ? 'Web' : 'Desktop'))}</strong>
                        <span class="badge">{s.kind === 'web' ? 'website' : 'app'}</span>
                        {s.current ? <span class="badge accent">this device</span> : ''}
                        <div class="meta">
                          <span>Last used {relativeDate(new Date(s.lastUsedAt))}</span>
                          {s.appVersion ? <span>Klipt {e(s.appVersion)}</span> : ''}
                          {s.os ? <span>{e(s.os)}</span> : ''}
                        </div>
                      </div>
                      {s.current ? '' : <button type="button" class="btn small danger" data-action="revoke-session">Sign out</button>}
                    </li>
                  ))}
                </ul>
              </div>
              <div class="panel">
                <h3>Change password</h3>
                <p class="muted">Signs you out everywhere else, including the app on your other PCs.</p>
                <form class="form narrow" data-form="password">
                  <input type="text" name="username" value={e(user.username)} autocomplete="username" hidden />
                  <label>Current password<input name="currentPassword" type="password" autocomplete="current-password" required maxlength="1024" /></label>
                  <label>New password<input name="newPassword" type="password" autocomplete="new-password" required minlength="8" maxlength="1024" /></label>
                  <label>New password again<input name="confirmPassword" type="password" autocomplete="new-password" required minlength="8" maxlength="1024" /></label>
                  <p class="error" role="alert" hidden></p>
                  <button class="btn primary" type="submit">Change password</button>
                </form>
              </div>
              <div class={`panel${props.codesLeft === 0 ? ' warn' : ''}`} id="recovery">
                <h3>Recovery codes</h3>
                <p class="muted">
                  {props.codesLeft > 0
                    ? `You have ${props.codesLeft} unused ${props.codesLeft === 1 ? 'code' : 'codes'}. Each one sets a new password once, without the admin.`
                    : "You have no recovery codes. Make some, so a forgotten password doesn't need the admin."}{' '}
                  Making new ones stops the old ones working.
                </p>
                <form class="form narrow" data-form="recovery-codes">
                  <input type="text" name="username" value={e(user.username)} autocomplete="username" hidden />
                  <label>Your password<input name="password" type="password" autocomplete="current-password" required maxlength="1024" /></label>
                  <p class="error" role="alert" hidden></p>
                  <button class="btn primary" type="submit">Make new codes</button>
                </form>
              </div>
            </section>

            <section class="account-section" id="data" data-tab="data">
              <h2>Your data</h2>
              <div class="panel setting" id="your-data">
                <div>
                  <h3>Download your data</h3>
                  <p class="muted">
                    A file with everything this server stores about your account: profile, clips (with links to their
                    files), friends, albums, devices and more. See the <a href="/privacy">privacy policy</a>.
                  </p>
                </div>
                <a class="btn" href="/api/me/export" download="">Download my data</a>
              </div>
              <div class="panel setting" id="all-clips">
                <div>
                  <h3>Download all my clips</h3>
                  <p class="muted">
                    {props.storage.clips || props.storage.gifs
                      ? `Everything you uploaded as one zip file: ${uploadsLabel(props.storage)}, ${formatSize(props.storage.bytes)}. Clips, screenshots and GIFs get their own folders.`
                      : "You haven't uploaded any clips yet."}
                  </p>
                </div>
                {props.storage.clips || props.storage.gifs ? (
                  <a class="btn" href="/api/me/clips.zip" download="">Download zip</a>
                ) : (
                  ''
                )}
              </div>
              <div class="panel danger-zone" id="delete-account">
                <h3>Delete account</h3>
                {props.lastAdmin ? (
                  <p class="muted">You're the only admin of this server. Make someone else an admin before you delete your account.</p>
                ) : (
                  <>
                    <p class="muted">
                      Deletes your account for good, with all your clips and screenshots, albums, favourites, friends and
                      devices. It can't be undone. Download your data first if you want to keep anything.
                    </p>
                    <form class="form narrow" data-form="delete-account">
                      <input type="text" name="username" value={e(user.username)} autocomplete="username" hidden />
                      <label>Your password<input name="password" type="password" autocomplete="current-password" required maxlength="1024" /></label>
                      <label class="check-line">
                        <input type="checkbox" name="sure" required />
                        <span>I understand my clips and account will be gone for good.</span>
                      </label>
                      <p class="error" role="alert" hidden></p>
                      <button class="btn danger" type="submit">Delete my account</button>
                    </form>
                  </>
                )}
              </div>
            </section>

            <section class="account-section" id="feedback" data-tab="feedback">
              <h2>Feedback</h2>
              <div class="panel">
                <h3>Report a problem or suggest something</h3>
                <p class="muted">
                  Goes to the admin. For a problem with the app, use <strong>Report a problem</strong> in the app's
                  Settings instead: it sends the app's log too.
                </p>
                <form class="form" data-form="feedback">
                  <div class="choice" role="radiogroup" aria-label="Kind">
                    <label><input type="radio" name="kind" value="bug" checked /> Problem</label>
                    <label><input type="radio" name="kind" value="idea" /> Idea</label>
                  </div>
                  <label>
                    What happened, or what would you like?
                    <textarea name="message" rows="5" required maxlength="10000"></textarea>
                  </label>
                  <p class="error" role="alert" hidden></p>
                  <button class="btn primary" type="submit">Send</button>
                </form>
              </div>
            </section>
          </div>
        </div>
      </div>
    </Layout>
  );
}
