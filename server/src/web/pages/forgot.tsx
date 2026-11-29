import { Layout, LogoMark } from '../layout.js';

/** Sets a new password with one of the recovery codes shown at sign-up. */
export function ForgotPage(): JSX.Element {
  return (
    <Layout title="Forgot password" user={null}>
      <div class="center-card">
        <LogoMark size={44} />
        <h1>Forgot your password?</h1>
        <p class="muted lead">Use one of the recovery codes you got when you signed up. Each code works once.</p>
        <form data-form="recover" data-next="/" class="form">
          <label>Username<input name="username" autocomplete="username" required maxlength="100" autofocus /></label>
          <label>Recovery code<input name="code" required maxlength="100" placeholder="abcde-fghjk" autocomplete="one-time-code" spellcheck="false" /></label>
          <label>New password<input name="newPassword" type="password" autocomplete="new-password" required minlength="8" maxlength="1024" /></label>
          <label>New password again<input name="confirmPassword" type="password" autocomplete="new-password" required minlength="8" maxlength="1024" /></label>
          <p class="error" role="alert" hidden></p>
          <button class="btn primary" type="submit">Set password</button>
        </form>
        <p class="muted">No codes left? Ask the admin for a password link.</p>
      </div>
    </Layout>
  );
}
