# Klipt

Klipt is a small, self-hosted alternative to Medal.tv. People sign up, upload game clips from the desktop app, follow their friends' clips in a feed, and paste share links into Discord, where they show up as playable embeds. Everything runs as one Docker Compose stack (Postgres plus the Klipt server) that you host yourself.

## Deploy on Dokploy

1. In Dokploy, create a new **Compose** service and pick **GitHub** as the source: repository `cRaZy92/klipt`, branch `main`, compose file `docker-compose.yml`.
2. Open the **Environment** tab and set:

   | Variable | Meaning |
   |---|---|
   | `BASE_URL` | The public address, e.g. `https://clips.example.com`. Must be the public **https** URL, because share links and secure cookies are built from it. |
   | `ADMIN_USERNAME` | Name of the first (admin) account. |
   | `ADMIN_PASSWORD` | Password of the admin account (at least 8 characters). |
   | `POSTGRES_PASSWORD` | Any long random password for the database. Set it once: changing it after the first deploy has no effect, because the `pgdata` volume is already initialised with the old password. |
   | `MAX_UPLOAD_MB` | Optional. Largest clip allowed, default `2048`. |
   | `MIN_FREE_MB` | Optional. Free space kept on the data disk, default `2048`. Below it the server refuses new uploads (the app tries them again later) and holds compression back; below a quarter of it, uploads already running pause too. The admin page shows the free space. `0` turns this off. |
   | `BIG_UPLOAD_MB` | Optional. An upload this big (default `500`) by someone who isn't an admin lands in the admin page's queue, where the admin can delete the clip or disable the uploader. `0` turns this off. |
   | `KLIPT_PORT` | Optional. Host port the server is published on, default `3260`. Point your tunnel or proxy (e.g. Pangolin) at `<host IP>:<KLIPT_PORT>`. |
   | `TRANSCODE` | Optional. `on` (default) re-encodes uploaded clips to H.264 in the background so they take much less space and still play everywhere (older iPhones too); `off` stores uploads as they are. Progress is on the admin page. |
   | `TRANSCODE_CRF` | Optional. Compression quality, default `23`. Lower is better quality and bigger files (`20` ≈ near the original, `26` ≈ noticeably smaller). |
   | `TRANSCODE_PRESET` | Optional. x264 speed, default `medium`. `fast` uses less CPU for slightly bigger files; `slow` saves ~2% more for ~40% more CPU time. |
   | `TRANSCODE_THREADS` | Optional. CPU threads compression may use, default `2`, so it leaves the rest of the server alone (it also runs at low priority). On an i5-10600KF expect roughly 1.5 minutes of work per minute of 1080p60 clip with 2 threads. |
   | `OPERATOR_NAME` | Recommended for a public server. Your name (or your group's), shown in the privacy policy (`/privacy`) and terms (`/terms`) as who runs the server. |
   | `CONTACT_EMAIL` | Recommended for a public server. Where people write about their data, a moderation decision or illegal content. Without it the pages point to the admin. |
   | `TRUST_PROXY_HOPS` | Optional. How many reverse proxies sit in front of Klipt, default `1`. Use `1` behind Dokploy/Traefik, `0` if Klipt is exposed directly with no proxy, `2` if Cloudflare is in front of Traefik. |

3. **Without Dokploy's Traefik** (e.g. a Pangolin tunnel): skip the Domains tab and point the tunnel at `<Dokploy host IP>:<KLIPT_PORT>` with HTTPS terminated by the tunnel; keep `TRUST_PROXY_HOPS=1` (Pangolin's proxy is one hop). **With Dokploy's Traefik:** open the **Domains** tab, add your domain, and set service name `server`, port `3000`, and enable **HTTPS** (Let's Encrypt). Point the domain's DNS at your Dokploy server first.
4. Press **Deploy**. The first build takes a few minutes.

## First login

Open your `BASE_URL`, sign in with `ADMIN_USERNAME` / `ADMIN_PASSWORD`. The admin account is only created the first time, when there are no users yet. Changing these variables later does not change the password.

## Accounts and friends

Anyone can sign up at `/signup`. Clips are listed to friends (or to everyone when set to Public); every clip's share link works for whoever has it.

To bring a friend in, open Friends and make a referral link. It works once, for 14 days: whoever signs up through it (or opens it while logged in) becomes your friend. Disabling a user (admin page → Users) stops their links from working.

## Privacy and the rules

`/privacy` and `/terms` are filled in with `OPERATOR_NAME` and `CONTACT_EMAIL` and linked from every page's footer and from sign-up, where new users confirm they're 16 or older and agree to both. Users can download their data and delete their account on the Account page or in the app's Settings → Account. When an admin hides or deletes someone's clip or disables their account, that person gets a notice saying what was done and why (a disabled account sees it when logging in). Anyone, logged out too, can report a clip.

Read both pages before opening your server to strangers, and change them if what you do differs (for example where you host it or how long you keep backups): they live in `server/src/web/pages/legal.tsx`.

## Where your data lives

Two Docker volumes hold everything:

- `pgdata`: the database (accounts, clip info).
- `klipt-data`: the clip files and thumbnails.

Backup hint: back up both volumes together, for example with Dokploy's volume backups or `docker run --rm -v <project>_klipt-data:/d -v $PWD:/b alpine tar czf /b/klipt-data.tgz -C /d .` (and a `pg_dump` for the database).
