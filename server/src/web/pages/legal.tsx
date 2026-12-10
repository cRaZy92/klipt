import type { AuthUser } from '../../auth/sessions.js';
import type { Config } from '../../config.js';
import { esc as e } from '../escape.js';
import { Layout } from '../layout.js';

/** The day the privacy policy and terms last changed in a way users should know about. */
export const LEGAL_UPDATED = '6 December 2026';

/** The minimum age for an account. */
export const MIN_AGE = 16;

type Operator = Config['operator'];

/** Who runs this server, as a sentence part: "Jane Doe (jane@example.com)". */
function Who(props: { operator: Operator }): JSX.Element {
  const { name, email } = props.operator;
  if (!name && !email) return <>the person who runs this Klipt server (its admin)</>;
  return (
    <>
      {name ? <strong>{e(name)}</strong> : 'the admin of this Klipt server'}
      {email ? (
        <>
          {' '}
          (<a href={`mailto:${e(email)}`}>{e(email)}</a>)
        </>
      ) : (
        ''
      )}
    </>
  );
}

/** How to reach the operator: the address, or "the admin" when none is set. */
export function Contact(props: { operator: Operator }): JSX.Element {
  const { email } = props.operator;
  return email ? <a href={`mailto:${e(email)}`}>{e(email)}</a> : <>the admin of this server (use “Report a problem” on your Account page)</>;
}

export function PrivacyPage(props: { user: AuthUser | null; operator: Operator; host: string }): JSX.Element {
  const { operator } = props;
  return (
    <Layout title="Privacy policy" user={props.user}>
      <article class="legal">
        <h1>Privacy policy</h1>
        <p class="muted">Last changed {LEGAL_UPDATED}. Applies to {e(props.host)} and the Klipt desktop app when it's signed in here.</p>

        <h2>Who is responsible</h2>
        <p>
          This Klipt server is run by <Who operator={operator} />, who is the controller of your personal data under the
          EU General Data Protection Regulation (GDPR). Klipt is open-source software; its authors don't run this
          server and don't receive your data.
        </p>

        <h2>What we store, and why</h2>
        <table class="legal-table">
          <thead>
            <tr>
              <th>Data</th>
              <th>Why</th>
              <th>Legal basis</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Your username, display name, password (stored only as a one-way hash), recovery codes (hashed), profile picture, looks and settings</td>
              <td>To give you an account</td>
              <td>Contract (Art. 6(1)(b))</td>
            </tr>
            <tr>
              <td>Clips, screenshots and GIFs you upload, with title, game, length, size, visibility and when they were recorded and uploaded</td>
              <td>To store, compress and show them to the people you choose</td>
              <td>Contract</td>
            </tr>
            <tr>
              <td>Friends and friend requests, referral links, albums, favourites, friends tagged in clips, names of people not on Klipt you tagged in your clips, who watched a clip, blocks, achievements</td>
              <td>The social features you use</td>
              <td>Contract</td>
            </tr>
            <tr>
              <td>Signed-in devices: a device name, when you last used it, and for the app its version, operating system and graphics card</td>
              <td>So you can see and sign out your devices, and so the admin can help with problems on a given app version or PC</td>
              <td>Contract; legitimate interest in support (Art. 6(1)(f))</td>
            </tr>
            <tr>
              <td>Counts the app reports for achievements (for example how many clips you saved)</td>
              <td>Achievements</td>
              <td>Contract</td>
            </tr>
            <tr>
              <td>Problem reports and ideas you send; from the app also its recent log and system details (version, OS, CPU, GPU, recorder). Logs can contain file paths with your computer's user name.</td>
              <td>To fix the problem you reported</td>
              <td>Legitimate interest in running a working service</td>
            </tr>
            <tr>
              <td>Reports you make about clips or profiles, reports others make about you, and what the admin decided; for a report sent without an account, the contact you give</td>
              <td>To handle reports and deal with illegal or harmful content</td>
              <td>Legal obligation (EU Digital Services Act, Art. 6(1)(c)); legitimate interest in a safe service</td>
            </tr>
            <tr>
              <td>Reactions: which clip you reacted to, with which emoji and when; without an account, a random id in place of your name</td>
              <td>To count reactions and keep them to one per person; the clip's owner sees who reacted</td>
              <td>Legitimate interest</td>
            </tr>
            <tr>
              <td>Server logs: your IP address, the page or API address requested and the time</td>
              <td>Security (for example limiting password guessing) and fixing faults</td>
              <td>Legitimate interest</td>
            </tr>
          </tbody>
        </table>
        <p>
          The audio in your clips can include your microphone and the voices of other people, such as friends in a voice
          call. Only upload clips the people in them are fine with.
        </p>
        <p>
          There are no ads, no analytics and no tracking. The site sets three cookies, all needed for it to work: your
          login (<code>klipt_session</code>, 30 days); when you open a friend's referral link, which link it was
          (<code>klipt_ref</code>, 14 days); and when you react to a clip without an account, a random id that keeps it
          to one reaction per browser (<code>klipt_rx</code>, 1 year). None is used for anything else, so there's no
          cookie banner.
        </p>

        <h2>Who else sees it</h2>
        <ul>
          <li>
            <strong>Other users</strong> see what you share with them: your name, picture and frame everywhere; your
            clips as their visibility says (friends, anyone with the link, or everyone); your profile as you set it.
          </li>
          <li>
            <strong>The admin</strong> of this server can see accounts, clip details, devices, feedback and reports, so
            they can run the server and handle problems.
          </li>
          <li>
            <strong>Valve (Steam) and Discord</strong>: game icons on the site and in the app load from their image
            servers, which see your IP address when your browser or app fetches an icon.
          </li>
          <li>
            <strong>GitHub</strong> hosts the app's installers and updates: downloading or updating the app connects to
            GitHub, which sees your IP address.
          </li>
          <li>
            <strong>Discord and other chat apps</strong> fetch a clip's preview when you paste its share link there.
          </li>
          <li>
            Any <strong>hosting company</strong> the server runs on processes data only on the operator's behalf. Data
            isn't sold or shared with anyone else, except when the law requires it.
          </li>
        </ul>

        <h2>How long we keep it</h2>
        <ul>
          <li>Your account and everything in it: until you delete it (or the admin does).</li>
          <li>A clip: until you or an admin delete it. A deleted clip's files are removed at once.</li>
          <li>Website logins end after 30 days; app logins when you sign out or remove the device.</li>
          <li>An unfinished upload: removed after a day.</li>
          <li>Server logs: rotated automatically and overwritten within a few weeks.</li>
          <li>Backups the operator keeps may hold deleted data until they're replaced.</li>
        </ul>

        <h2>Your rights</h2>
        <p>Under the GDPR you can:</p>
        <ul>
          <li>
            <strong>Get a copy of your data</strong> and take it elsewhere: <em>Download my data</em> on your{' '}
            <a href="/account#your-data">Account page</a> or in the app's Settings → Account.
          </li>
          <li>
            <strong>Delete your account</strong> with everything in it: <em>Delete account</em> in the same places.
          </li>
          <li>
            <strong>Correct</strong> your name, picture and settings yourself, or ask for anything else to be fixed.
          </li>
          <li>
            <strong>Object</strong> to processing based on legitimate interest, and ask to <strong>restrict</strong>{' '}
            processing.
          </li>
          <li>
            <strong>Complain</strong> to a data protection authority: in Slovakia the Úrad na ochranu osobných údajov
            Slovenskej republiky (<a href="https://dataprotection.gov.sk">dataprotection.gov.sk</a>), or the one where
            you live.
          </li>
        </ul>
        <p>
          For anything else, contact <Contact operator={operator} />.
        </p>

        <h2>Age</h2>
        <p>Klipt is for people aged {MIN_AGE} or older.</p>

        <h2>Changes</h2>
        <p>If this policy changes in a way that matters, the date above changes and you'll be told on the site.</p>
        <p>
          See also the <a href="/terms">terms of use</a>.
        </p>
      </article>
    </Layout>
  );
}

export function TermsPage(props: { user: AuthUser | null; operator: Operator; host: string }): JSX.Element {
  const { operator } = props;
  return (
    <Layout title="Terms of use" user={props.user}>
      <article class="legal">
        <h1>Terms of use</h1>
        <p class="muted">Last changed {LEGAL_UPDATED}.</p>

        <h2>The service</h2>
        <p>
          {e(props.host)} is a Klipt server run by <Who operator={operator} />. It stores game clips and lets you
          share them with friends. It's free, run on a best-effort basis, and can change or end at any time. Keep your
          own copies of clips you care about.
        </p>

        <h2>Your account</h2>
        <ul>
          <li>You must be {MIN_AGE} or older to make an account.</li>
          <li>One person per account. Keep your password and recovery codes to yourself; you're responsible for what's done with your account.</li>
          <li>You can delete your account at any time on your Account page or in the app.</li>
        </ul>

        <h2>Your clips</h2>
        <p>
          What you upload stays yours. You let this server store, compress, copy and show it to the people your
          visibility setting allows (and to whoever has a clip's share link) for as long as you keep it here. That
          permission ends when you delete it.
        </p>
        <p>Only upload what you have the right to share. Don't upload clips that:</p>
        <ol class="rules" id="rules">
          <li>are illegal, including anything sexual involving a minor, terrorist content, or threats;</li>
          <li>are sexual or pornographic;</li>
          <li>are violent or graphic beyond normal gameplay;</li>
          <li>attack, harass or show hate against people or groups;</li>
          <li>are spam, scams or advertising;</li>
          <li>infringe someone else's rights, for example long stretches of copyrighted music or film;</li>
          <li>record people's voices or images where they didn't agree and the law requires that they do.</li>
        </ol>
        <p>Don't attack the server, guess other people's passwords, or use it to store files that aren't clips.</p>

        <h2>Reports and moderation</h2>
        <p>
          Anyone can report a clip with the <strong>Report</strong> button on it, or by writing to{' '}
          <Contact operator={operator} />. Logged-in users can report profiles too. The admin looks at reports and
          may hide or delete clips and disable accounts that break these rules or the law.
        </p>
        <p>
          When that happens to your clip or account, you get a notice saying what was done and why, on the site and in
          the app (a disabled account sees it when logging in). If you think it's a mistake, write to{' '}
          <Contact operator={operator} /> and it will be looked at again. You can also turn to a court or an
          out-of-court dispute settlement body under the EU Digital Services Act.
        </p>

        <h2>No warranty</h2>
        <p>
          The service is provided as it is, without any guarantee that it's available or that clips are kept. As far as
          the law allows, the operator isn't liable for lost clips or for what other users upload.
        </p>

        <h2>Privacy</h2>
        <p>
          How your data is handled is in the <a href="/privacy">privacy policy</a>.
        </p>

        <h2>Changes</h2>
        <p>
          If these terms change in a way that matters, the date above changes and you'll be told on the site. Using
          Klipt afterwards means you accept the new terms; if you don't, you can delete your account.
        </p>
      </article>
    </Layout>
  );
}
