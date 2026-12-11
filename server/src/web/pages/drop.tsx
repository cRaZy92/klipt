import type { AuthUser } from '../../auth/sessions.js';
import { esc as e } from '../escape.js';
import { Layout, LogoMark } from '../layout.js';

/**
 * `/d/<code>`: someone without an account sends a video to the link's maker. The page works with
 * drop.js (tus upload from the browser); without an open link it only lists what this browser sent.
 */
export function DropPage(props: {
  user: AuthUser | null;
  code: string | null;
  makerName: string | null;
  open: boolean;
  remaining: number;
  maxUploadBytes: number;
}): JSX.Element {
  const { makerName, open } = props;
  return (
    <Layout title={makerName && open ? `Send ${makerName} a clip` : 'Drop link'} user={props.user}>
      <div
        class="center-card drop-page"
        data-code={props.code ? e(props.code) : ''}
        data-open={String(open)}
        data-remaining={String(props.remaining)}
        data-max-bytes={String(props.maxUploadBytes)}
      >
        <LogoMark size={44} />
        {open && makerName ? (
          <>
            {/* Every slot is taken by uploads still going: only a sender resuming theirs gets the form (drop.js). */}
            <div data-role="closed" hidden={props.remaining > 0}>
              <h1>This drop link doesn't take clips anymore.</h1>
              <p class="muted">Ask {e(makerName)} for a new one.</p>
            </div>
            <h1 data-role="ask" hidden={props.remaining === 0}>
              <strong>{e(makerName)}</strong> wants to see your clip
            </h1>
            <p class="muted" data-role="ask-note" hidden={props.remaining === 0}>No account needed. You get a link to share once it's uploaded.</p>
            <form class="drop-form" data-role="form" hidden={props.remaining === 0}>
              <label class="drop-zone" data-role="zone">
                <input type="file" accept="video/*,.mkv,.mov,.webm,.mp4" data-role="file" hidden />
                <span data-role="zone-text">Drag a video here or pick a file</span>
              </label>
              <label class="field">
                <span>Title</span>
                <input type="text" maxlength="100" data-role="title" placeholder="What happened?" />
              </label>
              <button type="submit" class="btn primary" data-role="send" disabled>
                Upload
              </button>
            </form>
          </>
        ) : (
          <>
            <h1>This drop link doesn't take clips anymore.</h1>
            {makerName ? <p class="muted">Ask {e(makerName)} for a new one.</p> : ''}
          </>
        )}
        <div class="drop-progress" data-role="progress" hidden>
          <div class="bar">
            <span data-role="bar"></span>
          </div>
          <p class="muted" data-role="progress-text"></p>
        </div>
        <div class="drop-done" data-role="done" hidden>
          <h2 data-role="done-title">Done. Here's your link</h2>
          <p class="drop-link" data-role="link"></p>
          <p class="muted" data-role="done-note"></p>
          <div class="home-cta">
            <button type="button" class="btn primary" data-role="copy" disabled>
              Copy link
            </button>
            <a class="btn" data-role="open" target="_blank" rel="noopener" hidden>
              Open
            </a>
            <button type="button" class="btn" data-role="again" hidden>
              Send another
            </button>
          </div>
        </div>
        <p class="error" role="alert" data-role="error" hidden></p>
        <section class="drop-sent" data-role="sent" hidden>
          <h2>Clips you sent</h2>
          <ul class="plain" data-role="sent-list"></ul>
        </section>
      </div>
      <script src="/static/drop.js" defer></script>
    </Layout>
  );
}
