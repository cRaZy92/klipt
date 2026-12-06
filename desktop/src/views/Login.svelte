<script lang="ts">
  import { t } from "../lib/i18n.svelte";
  import { api, errorMessage, type Account } from "../lib/api";
  import { toast } from "../lib/toasts.svelte";
  import Icon from "../components/Icon.svelte";
  import RecoveryCodesDialog from "../components/RecoveryCodesDialog.svelte";

  let {
    initialServer = null,
    notice = null,
    onlogin,
  }: {
    /** A server already checked (from Settings): skips straight to the login form. */
    initialServer?: string | null;
    /** Shown above the form, e.g. "Your session has expired…". */
    notice?: string | null;
    onlogin: (account: Account) => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  let server = $state<string | null>(initialServer);
  let username = $state("");
  let password = $state("");
  let busy = $state(false);
  let error = $state<string | null>(null);
  /** Log in, make an account, or set a new password with a recovery code. */
  let mode = $state<"login" | "signup" | "forgot">("login");
  let again = $state("");
  let invite = $state("");
  /** Agreed to the server's terms and privacy policy (and the minimum age). */
  let agree = $state(false);
  let code = $state("");
  /** A new account's recovery codes, shown before the app opens. */
  let made = $state<{ account: Account; codes: string[] } | null>(null);

  function switchTo(next: typeof mode) {
    mode = next;
    error = null;
    password = "";
    again = "";
  }

  // There's one Klipt server: no address to type. A login saved for another one keeps it.
  $effect(() => {
    if (!server) {
      api
        .getDefaultServer()
        .then((s) => (server = s))
        .catch((e) => (error = errorMessage(e)));
    }
  });

  async function signUp(e: SubmitEvent) {
    e.preventDefault();
    if (!server) return;
    if (!/^[A-Za-z0-9_]{3,24}$/.test(username.trim())) {
      error = t("login.badUsername");
      return;
    }
    if (password.length < 8) {
      error = t("login.shortPassword");
      return;
    }
    if (password !== again) {
      error = t("login.passwordMismatch");
      return;
    }
    if (!agree) {
      error = t("login.mustAgree");
      return;
    }
    busy = true;
    error = null;
    try {
      const result = await api.signUp(server, username, password, invite, agree);
      password = again = "";
      if (result.inviteFailed) toast(t("login.inviteFailed"), "info");
      made = { account: result.account, codes: result.recoveryCodes };
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }

  async function openLegal(at: string, page: "privacy" | "terms") {
    try {
      await api.openLegal(at, page);
    } catch (err) {
      toast(errorMessage(err), "error");
    }
  }

  async function recover(e: SubmitEvent) {
    e.preventDefault();
    if (!server) return;
    if (!username.trim() || !code.trim()) {
      error = t("login.needCode");
      return;
    }
    if (password.length < 8) {
      error = t("login.shortPassword");
      return;
    }
    if (password !== again) {
      error = t("login.passwordMismatch");
      return;
    }
    busy = true;
    error = null;
    try {
      const result = await api.recoverPassword(server, username, code, password);
      password = again = code = "";
      if (result.codesLeft <= 2) {
        toast(
          result.codesLeft === 0
            ? t("login.lastCode")
            : t("login.codesLeft", { count: result.codesLeft }),
          "info",
        );
      } else {
        toast(t("login.passwordSet"), "success");
      }
      onlogin(result.account);
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }

  async function logIn(e: SubmitEvent) {
    e.preventDefault();
    if (!server) return;
    if (!username.trim() || !password) {
      error = t("login.needBoth");
      return;
    }
    busy = true;
    error = null;
    try {
      const account = await api.login(server, username, password);
      password = "";
      onlogin(account);
    } catch (err) {
      error = errorMessage(err);
    } finally {
      busy = false;
    }
  }

</script>

<div class="screen">
  <aside class="hero">
    <div class="hero-inner">
      <div class="brand">
        <div class="logo"><Icon name="logo" size={34} /></div>
        <span class="wordmark">Klipt</span>
      </div>
      <h1>{t("login.hero")}</h1>
      <ul class="features">
        <li>
          <span class="f-icon rec"><span class="rec-dot"></span></span>
          <div><strong>{t("login.feature1")}</strong><small>{t("login.feature1Text")}</small></div>
        </li>
        <li>
          <span class="f-icon"><Icon name="scissors" size={18} /></span>
          <div><strong>{t("login.feature2")}</strong><small>{t("login.feature2Text")}</small></div>
        </li>
        <li>
          <span class="f-icon"><Icon name="users" size={18} /></span>
          <div><strong>{t("login.feature3")}</strong><small>{t("login.feature3Text")}</small></div>
        </li>
      </ul>
    </div>
  </aside>

  <div class="panel">
    <div class="form-card">
      <div class="head">
        {#if mode === "signup"}
          <h2>{t("login.join")}</h2>
          <p class="muted">{t("login.haveAccount")} <button class="link-button" type="button" onclick={() => switchTo("login")}>{t("login.logIn")}</button></p>
        {:else if mode === "forgot"}
          <h2>{t("login.forgot")}</h2>
          <p class="muted">{t("login.forgotIntro")}</p>
        {:else}
          <h2>{t("login.logIn")}</h2>
          <p class="muted">
            {t("login.noAccount")} <button class="link-button" type="button" onclick={() => switchTo("signup")} disabled={!server}>{t("login.createOne")}</button>
          </p>
        {/if}
      </div>

      {#if notice && mode === "login"}
        <p class="notice">{notice}</p>
      {/if}

      {#if mode === "signup"}
      <form onsubmit={signUp}>
        <label class="field">
          <span>{t("settings.account.username")}</span>
          <!-- svelte-ignore a11y_autofocus -->
          <input class="input" bind:value={username} autocomplete="username" spellcheck="false" maxlength="24" autofocus />
          <small class="muted">{t("login.usernameHelp")}</small>
        </label>
        <label class="field">
          <span>{t("settings.password.title")}</span>
          <input class="input" type="password" bind:value={password} autocomplete="new-password" />
        </label>
        <label class="field">
          <span>{t("login.passwordAgain")}</span>
          <input class="input" type="password" bind:value={again} autocomplete="new-password" />
        </label>
        <label class="field">
          <span>{t("friends.inviteAria")} <span class="muted">({t("login.optional")})</span></span>
          <input class="input" bind:value={invite} spellcheck="false" placeholder="https://…/r/…" />
          <small class="muted">{t("login.inviteHelp")}</small>
        </label>
        <label class="agree">
          <input type="checkbox" bind:checked={agree} />
          <span>
            {t("login.agreeBefore")}
            <button class="link-button" type="button" onclick={() => server && openLegal(server, "terms")}>{t("login.terms")}</button>
            {t("login.agreeAnd")}
            <button class="link-button" type="button" onclick={() => server && openLegal(server, "privacy")}>{t("login.privacy")}</button>{t("login.agreeAfter")}
          </span>
        </label>
        {#if error}<p class="form-error" role="alert">{error}</p>{/if}
        <button class="btn btn-primary btn-block btn-lg" type="submit" disabled={busy || !server}>
          {#if busy}<span class="spinner"></span> {t("login.making")}{:else}{t("login.create")}{/if}
        </button>
      </form>
      {:else if mode === "forgot"}
      <form onsubmit={recover}>
        <label class="field">
          <span>{t("settings.account.username")}</span>
          <!-- svelte-ignore a11y_autofocus -->
          <input class="input" bind:value={username} autocomplete="username" spellcheck="false" autofocus />
        </label>
        <label class="field">
          <span>{t("login.recoveryCode")}</span>
          <input class="input" bind:value={code} spellcheck="false" placeholder="abcde-fghjk" autocomplete="one-time-code" />
        </label>
        <label class="field">
          <span>{t("settings.password.new")}</span>
          <input class="input" type="password" bind:value={password} autocomplete="new-password" />
        </label>
        <label class="field">
          <span>{t("settings.password.again")}</span>
          <input class="input" type="password" bind:value={again} autocomplete="new-password" />
        </label>
        {#if error}<p class="form-error" role="alert">{error}</p>{/if}
        <button class="btn btn-primary btn-block btn-lg" type="submit" disabled={busy || !server}>
          {#if busy}<span class="spinner"></span> {t("login.setting")}{:else}{t("login.setAndLogIn")}{/if}
        </button>
        <p class="muted small">
          {t("login.noCodes")} · <button class="link-button" type="button" onclick={() => switchTo("login")}>{t("login.backToLogIn")}</button>
        </p>
      </form>
      {:else}
      <form onsubmit={logIn}>
        <label class="field">
          <span>{t("settings.account.username")}</span>
          <!-- svelte-ignore a11y_autofocus -->
          <input class="input" bind:value={username} autocomplete="username" spellcheck="false" autofocus />
        </label>
        <label class="field">
          <span>{t("settings.password.title")}</span>
          <input class="input" type="password" bind:value={password} autocomplete="current-password" />
        </label>
        {#if error}<p class="form-error" role="alert">{error}</p>{/if}
        <button class="btn btn-primary btn-block btn-lg" type="submit" disabled={busy || !server}>
          {#if busy}<span class="spinner"></span> {t("login.loggingIn")}{:else}{t("login.logIn")}{/if}
        </button>
        <p class="muted small"><button class="link-button" type="button" onclick={() => switchTo("forgot")}>{t("login.forgot")}</button></p>
      </form>
      {/if}
    </div>
  </div>
</div>

{#if made}
  {@const done = made}
  <RecoveryCodesDialog
    codes={done.codes}
    onclose={() => {
      made = null;
      onlogin(done.account);
    }}
  />
{/if}

<style>
  .small {
    margin: 0.75rem 0 0;
    font-size: 0.88rem;
    text-align: center;
  }

  .screen {
    display: grid;
    grid-template-columns: minmax(20rem, 42%) 1fr;
    min-height: 100%;
  }

  .hero {
    position: relative;
    display: flex;
    align-items: center;
    overflow: hidden;
    padding: 3rem 3rem 3rem 3.25rem;
    border-right: 1px solid var(--border);
    background:
      radial-gradient(36rem 28rem at -10% -10%, color-mix(in srgb, var(--accent) 42%, transparent), transparent 65%),
      radial-gradient(28rem 24rem at 110% 115%, rgba(255, 77, 109, 0.2), transparent 65%),
      var(--bg-2);
  }

  /* A faint dot grid, fading out towards the bottom. */
  .hero::before {
    content: "";
    position: absolute;
    inset: 0;
    background-image: radial-gradient(rgba(255, 255, 255, 0.07) 1px, transparent 1px);
    background-size: 22px 22px;
    mask-image: linear-gradient(180deg, #000, transparent 85%);
    pointer-events: none;
  }

  .hero-inner {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 1.75rem;
    max-width: 26rem;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 0.75rem;
  }

  .logo {
    display: grid;
    place-items: center;
    width: 3rem;
    height: 3rem;
    border-radius: 14px;
    background: linear-gradient(145deg, var(--accent-hover), color-mix(in srgb, var(--accent) 88%, #000));
    box-shadow:
      0 10px 28px -8px var(--accent-glow),
      inset 0 1px 0 rgba(255, 255, 255, 0.22);
    color: #fff;
  }

  .wordmark {
    font-family: var(--font-display);
    font-size: 1.6rem;
    font-weight: 750;
    letter-spacing: -0.02em;
  }

  h1 {
    font-size: 2.3rem;
    font-weight: 750;
    line-height: 1.08;
  }

  .features {
    display: flex;
    flex-direction: column;
    gap: 1.1rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .features li {
    display: flex;
    align-items: flex-start;
    gap: 0.85rem;
  }

  .features div {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }

  .features small {
    color: var(--text-muted);
    font-size: 0.88rem;
    line-height: 1.4;
  }

  .f-icon {
    display: grid;
    place-items: center;
    flex: none;
    width: 2.25rem;
    height: 2.25rem;
    border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
    border-radius: 11px;
    background: var(--accent-soft);
    color: var(--accent-text);
  }

  .f-icon.rec {
    border-color: rgba(255, 77, 109, 0.3);
    background: var(--rec-soft);
  }

  .panel {
    display: grid;
    place-items: center;
    padding: 2rem;
  }

  .form-card {
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
    width: 22rem;
    max-width: 100%;
  }

  .head {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  h2 {
    font-size: 1.6rem;
    font-weight: 750;
  }

  .head p {
    font-size: 0.92rem;
  }

  form {
    display: flex;
    flex-direction: column;
    gap: 0.95rem;
  }

  .input {
    height: 2.85rem;
  }

  .btn-lg {
    height: 2.85rem;
    margin-top: 0.25rem;
    font-size: 1rem;
  }

  .notice {
    padding: 0.7rem 0.85rem;
    border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
    border-radius: var(--radius-sm);
    background: var(--accent-soft);
    font-size: 0.9rem;
  }

  .link-button {
    padding: 0;
    border: 0;
    background: none;
    color: var(--accent-text);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }

  .link-button:hover:not(:disabled) {
    text-decoration: underline;
  }

  .agree {
    display: flex;
    gap: 0.6rem;
    align-items: flex-start;
    font-size: 0.88rem;
    color: var(--text-muted);
  }

  .agree input {
    margin-top: 0.2rem;
    flex: none;
  }

  @media (max-width: 760px) {
    .screen {
      grid-template-columns: 1fr;
    }

    .hero {
      display: none;
    }
  }
</style>
