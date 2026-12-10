import { esc as e } from '../escape.js';
import { Layout } from '../layout.js';
import { LINUX_INSTALL } from './getApp.js';

/** Each picture in `server/public/showcase/` is cropped to what its text is about. */
const PILLARS = [
  {
    id: 'edit',
    title: 'Edit before you share',
    body: 'Trim, cut out the middle, zoom in, blur a name, add subtitles, turn down voice chat. Or combine several clips into one.',
  },
  {
    id: 'share',
    title: 'A link that plays in Discord',
    body: 'Paste it and the clip plays in the chat. Keep it link only, show it to friends, or make it public.',
  },
  {
    id: 'friends',
    title: "Your friends' clips in one feed",
    body: "Tag who's in a clip and keep the best ones in albums. An invite link makes someone your friend when they sign up.",
  },
  {
    id: 'looks',
    title: 'Your profile',
    body: 'A picture, a banner and a frame. Achievements unlock more of them.',
  },
] as const;

/**
 * Klipt vs Medal: only rows Medal's own pages back up (checked 2026-11-27).
 * - Ads: https://medal.tv/premium lists "Ad free" for Premium ("Ads help keep Medal free").
 * - Watermark: https://medal.tv/premium, "Removable watermarks" ("Download your clips without the watermark").
 * - Upload length: https://medal.tv/premium, "Upload clips of any length instead of maxxing out at 20 minutes."
 * - Linux: https://medal.tv/ offers downloads for Windows, iOS and Android only.
 */
export const COMPARISON: { what: string; klipt: string; medal: string | null }[] = [
  { what: 'Ads', klipt: 'None', medal: 'Unless you pay' },
  { what: 'Watermark on downloads', klipt: 'None', medal: 'Unless you pay' },
  { what: 'Upload length', klipt: 'No time cap', medal: '20 minutes free' },
  { what: 'Linux app', klipt: 'Yes', medal: 'No' },
];

const VIDEO_POSTER = '/static/showcase/hero.jpg';
const VIDEO = '/static/showcase/hero.mp4';
export const HOME_TITLE = 'Game clips for you and your friends';
const HOME_DESCRIPTION = 'Klipt records your game in the background and keeps the last 30 seconds on a key. Trim it, upload it, and the link plays in Discord.';

/** What a link to the home page shows in Discord and elsewhere. */
function homeHead(baseUrl: string): string {
  const meta = (attr: string, key: string, value: string) => `<meta ${attr}="${key}" content="${e(value)}" />`;
  return [
    meta('name', 'description', HOME_DESCRIPTION),
    meta('property', 'og:site_name', 'Klipt'),
    meta('property', 'og:type', 'website'),
    meta('property', 'og:title', `Klipt: ${HOME_TITLE.toLowerCase()}`),
    meta('property', 'og:description', HOME_DESCRIPTION),
    meta('property', 'og:url', `${baseUrl}/`),
    meta('property', 'og:image', `${baseUrl}${VIDEO_POSTER}`),
    meta('property', 'og:image:width', '1280'),
    meta('property', 'og:image:height', '720'),
    meta('name', 'twitter:card', 'summary_large_image'),
    meta('name', 'theme-color', '#7c5cff'),
  ].join('\n');
}

/** The site's front page for visitors who aren't logged in. */
export function HomePage(props: { referrer: string | null; referralInvalid: boolean; baseUrl: string }): JSX.Element {
  const withMedal = COMPARISON.some((r) => r.medal !== null);
  return (
    <Layout title={HOME_TITLE} user={null} head={homeHead(props.baseUrl)}>
      <div class="home">
        {props.referrer ? (
          <p class="home-banner">
            <strong>{e(props.referrer)}</strong> invited you. <a href="/signup">Sign up</a> and you'll be friends.
          </p>
        ) : props.referralInvalid ? (
          <p class="home-banner">That invite link was already used or expired. You can still sign up.</p>
        ) : (
          ''
        )}

        <section class="home-hero">
          <div class="home-hero-text">
            <h1>{HOME_TITLE}</h1>
            <p class="home-lead">
              Klipt records your game in the background. Press <kbd>Alt</kbd>+<kbd>`</kbd> and it keeps the last 30
              seconds. Trim it, upload it, and paste the link in Discord, where it plays. Free, with no ads and no watermark.
            </p>
            <div class="home-cta">
              <a class="btn primary big pc-only" href="/get-app/windows">Download for Windows</a>
              <a class="btn big signup-cta" href="/signup">Create an account</a>
            </div>
            <p class="muted home-small pc-only">
              Windows 10 and 11, or <a href="#linux">Arch Linux</a>.
            </p>
            <p class="muted home-small phone-only">The app runs on Windows and Linux PCs. Make an account now and install it on your PC later.</p>
          </div>
          <div class="home-hero-video">
            <span class="bracket left" aria-hidden="true"></span>
            <video src={VIDEO} poster={VIDEO_POSTER} autoplay muted loop {...{ playsinline: true, preload: 'auto' }} aria-label="A site push in Counter-Strike 2"></video>
            <span class="bracket right" aria-hidden="true"></span>
          </div>
        </section>

        <section class="home-pillars" aria-label="Features">
          {PILLARS.map((p, i) => (
            <article class={`home-pillar home-pillar-${p.id}${i === 0 ? ' wide' : ''}`}>
              <img src={`/static/showcase/${p.id}.webp`} alt="" loading="lazy" />
              <div class="home-pillar-text">
                <h2>{p.title}</h2>
                <p class="muted">{p.body}</p>
              </div>
            </article>
          ))}
        </section>

        <section class="home-compare" aria-labelledby="compare-title">
          <h2 id="compare-title">{withMedal ? 'Klipt and Medal' : 'What you won’t find here'}</h2>
          <table>
            <thead>
              <tr>
                <th scope="col"></th>
                <th scope="col">Klipt</th>
                {withMedal ? <th scope="col">Medal</th> : ''}
              </tr>
            </thead>
            <tbody>
              {COMPARISON.map((r) => (
                <tr>
                  <th scope="row">{e(r.what)}</th>
                  <td class="yes">{e(r.klipt)}</td>
                  {withMedal ? <td>{e(r.medal ?? '')}</td> : ''}
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section class="home-linux" id="linux" aria-labelledby="linux-title">
          <h2 id="linux-title">On Arch Linux</h2>
          <p class="muted">This builds and installs the Klipt package, and asks for your password once:</p>
          <p class="copy-line">
            <code>{e(LINUX_INSTALL)}</code>
            <button type="button" class="btn small" data-action="copy" data-url={e(LINUX_INSTALL)}>
              Copy
            </button>
          </p>
          <p class="muted">
            Klipt is open source: <a href="https://github.com/cRaZy92/klipt">github.com/cRaZy92/klipt</a>.
          </p>
        </section>
      </div>
    </Layout>
  );
}
