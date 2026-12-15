import { trashRoutes } from './clips/trash.js';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from 'fastify';
import { refuseNul } from './nulChars.js';
import { safetyHeaders } from './headers.js';
import { loggedError } from './logErrors.js';
import type { HealthResponse } from '@klipt/shared';
import type { Config } from './config.js';
import type { Db } from './db/client.js';
import { registerAuth } from './auth/plugin.js';
import { effectsRoutes } from './effects/routes.js';
import { authRoutes } from './auth/routes.js';
import { adminRoutes } from './admin/routes.js';
import { feedbackRoutes } from './feedback/routes.js';
import { mountTus } from './uploads/tus.js';
import { dropRoutes } from './drops/routes.js';
import { DropConverter } from './drops/converter.js';
import { clipRoutes } from './clips/routes.js';
import { gifRoutes } from './gifs/routes.js';
import { labelRoutes } from './labels/routes.js';
import { reactionRoutes } from './clips/reactions.js';
import { albumRoutes } from './albums/routes.js';
import { userRoutes } from './users/routes.js';
import { accountRoutes } from './users/account.js';
import { friendRoutes } from './friends/routes.js';
import { registerLegacyVisibility } from './compat/legacyVisibility.js';
import { referralRoutes } from './referrals/routes.js';
import { guestRoutes } from './guests/routes.js';
import { achievementRoutes } from './achievements/routes.js';
import { webRoutes } from './web/routes.js';
import { gameRoutes } from './games/routes.js';
import { createGamesStore, type Fetch, type GamesStore } from './games/store.js';
import { join } from 'node:path';
import { Transcoder } from './clips/transcoder.js';
import { EMBED_THREADS, EmbedBackfill } from './clips/embed.js';
import { ServerErrorPage } from './web/pages/serverError.js';
import { DiskGuard } from './disk.js';
import { HiddenClips } from './safety/hidden.js';
import { safetyRoutes } from './safety/routes.js';

export interface AppDeps {
  config: Config;
  db: Db;
  /** Enables Fastify's pino logger (on in production, off in tests). */
  logger?: boolean;
  /** Where log lines go when `logger` is on (stdout by default; tests capture them). */
  logStream?: { write(line: string): void };
  /** Outgoing requests to Discord/Steam (tests stub it). */
  fetch?: Fetch;
}

/**
 * The URL as logged: the matched route pattern (`/c/:id`), never the real path. Paths carry
 * link-only share ids and invite codes, and anyone with server logs could open those.
 */
export function loggedUrl(req: Pick<FastifyRequest, 'routeOptions'>): string {
  return req.routeOptions?.url ?? '(no route)';
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: deps.logger
      ? {
          ...(deps.logStream ? { stream: deps.logStream } : {}),
          serializers: {
            req: (req: FastifyRequest) => ({ method: req.method, url: loggedUrl(req), remoteAddress: req.ip }),
            err: (err: unknown) => loggedError(err),
          },
        }
      : false,
    trustProxy: (_addr: string, hop: number) => hop < deps.config.trustProxyHops,
  });
  app.decorate('config', deps.config);
  app.decorate('db', deps.db);
  const games = createGamesStore({ dir: join(deps.config.dataDir, 'games'), fetch: deps.fetch, log: (msg) => app.log.info(msg) });
  await games.load();
  app.decorate('games', games);
  app.decorate('outgoingFetch', deps.fetch);
  const disk = new DiskGuard(deps.config.dataDir, deps.config.minFreeBytes);
  app.decorate('disk', disk);
  const hiddenClips = new HiddenClips();
  await hiddenClips.load(deps.db);
  app.decorate('hiddenClips', hiddenClips);
  const transcoder = new Transcoder({
    db: deps.db,
    clipsDir: join(deps.config.dataDir, 'clips'),
    log: app.log,
    disk,
    ...deps.config.transcode,
  });
  app.decorate('transcoder', transcoder);
  app.addHook('onReady', () => transcoder.start());
  app.addHook('onClose', () => transcoder.stop());
  // Converts dropped videos that don't play as they are; on even when compression is off.
  const dropConverter = new DropConverter({
    app,
    log: app.log,
    crf: deps.config.transcode.crf,
    preset: deps.config.transcode.preset,
    threads: deps.config.transcode.threads,
  });
  app.decorate('dropConverter', dropConverter);
  app.addHook('onReady', () => dropConverter.start());
  app.addHook('onClose', () => dropConverter.stop());
  // Background media work is off together (TRANSCODE=off), which also keeps it out of tests.
  if (deps.config.transcode.enabled) {
    const backfill = new EmbedBackfill({
      db: deps.db,
      clipsDir: join(deps.config.dataDir, 'clips'),
      // Someone may be waiting for a long clip's copy to share it.
      threads: EMBED_THREADS,
      log: app.log,
      disk,
    });
    app.decorate('embedBackfill', backfill);
    app.addHook('onReady', () => backfill.start());
    app.addHook('onClose', () => backfill.stop());
  }

  // Unexpected failures are logged and answered generically, never with err.message.
  // 4xx errors (bad JSON, body too large, rate limit, ...) go to Fastify's default handler unchanged.
  app.setErrorHandler((err: FastifyError, req, reply) => {
    if ((err.statusCode ?? 500) < 500) return reply.send(err);
    req.log.error({ err }, 'request failed');
    reply.code(500);
    if (req.url.startsWith('/api/') || req.url.startsWith('/media/')) return reply.send({ error: 'internal_error' });
    return reply
      .header('content-type', 'text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(ServerErrorPage({ user: req.user ?? null }) as string);
  });
  refuseNul(app);
  safetyHeaders(app);
  await registerAuth(app);
  registerLegacyVisibility(app);

  app.get('/api/health', async (): Promise<HealthResponse> => ({ ok: true }));

  await authRoutes(app);
  await adminRoutes(app);
  await feedbackRoutes(app);
  await safetyRoutes(app);
  await mountTus(app, { db: deps.db, config: deps.config, disk });
  await clipRoutes(app);
  await trashRoutes(app);
  await gifRoutes(app);
  await labelRoutes(app);
  await reactionRoutes(app);
  await userRoutes(app);
  await accountRoutes(app);
  await friendRoutes(app);
  await referralRoutes(app);
  await guestRoutes(app);
  await dropRoutes(app);
  await achievementRoutes(app);
  await albumRoutes(app);
  await gameRoutes(app);
  await effectsRoutes(app);
  await webRoutes(app);

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    config: Config;
    db: Db;
    transcoder: Transcoder;
    disk: DiskGuard;
    /** Clips an admin hid, whose media isn't served. */
    hiddenClips: HiddenClips;
    /** Discord's game list (refreshed by main.ts). */
    games: GamesStore;
    /** Set in tests to stub requests to Discord/Steam. */
    outgoingFetch: Fetch | undefined;
    /** Present when background media work is on. */
    embedBackfill?: EmbedBackfill;
  }
}
