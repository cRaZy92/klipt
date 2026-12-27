import { loadConfig } from './config.js';
import { createDb, runMigrations } from './db/client.js';
import { ensureAdmin } from './admin/bootstrap.js';
import { buildApp } from './app.js';
import { cleanupStaleUploads } from './uploads/tus.js';
import { cleanupExpired } from './cleanup.js';
import { purgeTrash } from './clips/trash.js';
import { cleanupIdleDropUploads } from './drops/repo.js';
import { evaluateAll } from './achievements/engine.js';

const HOUR_MS = 60 * 60 * 1000;

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }

  const db = await createDb(config.databaseUrl);
  await runMigrations(db);
  await ensureAdmin(db, config);
  const app = await buildApp({ config, db, logger: true });
  // Achievements for what was already there (first deploy, or definitions added since): awarded quietly.
  try {
    const n = await evaluateAll(db);
    if (n > 0) app.log.info(`awarded ${n} achievements for past activity`);
  } catch (err) {
    app.log.error({ err }, 'checking achievements for past activity failed');
  }

  const cleanup = async () => {
    try {
      const n = await cleanupStaleUploads(db, config.dataDir, new Date());
      if (n > 0) app.log.info(`removed ${n} stale uploads`);
    } catch (err) {
      app.log.error({ err }, 'stale upload cleanup failed');
    }
    try {
      const n = await cleanupIdleDropUploads(db, config.dataDir, new Date());
      if (n > 0) app.log.info(`gave back ${n} drop link slots of idle uploads`);
    } catch (err) {
      app.log.error({ err }, 'idle drop upload cleanup failed');
    }
    try {
      const n = await purgeTrash(app, new Date());
      if (n > 0) app.log.info(`removed ${n} clips that were in the trash for 30 days`);
    } catch (err) {
      app.log.error({ err }, 'trash purge failed');
    }
    try {
      const n = await cleanupExpired(db, new Date());
      if (n.sessions + n.passwordResets + n.invites > 0) app.log.info(n, 'removed expired logins, password links and invites');
    } catch (err) {
      app.log.error({ err }, 'expired record cleanup failed');
    }
  };
  const timer = setInterval(cleanup, HOUR_MS);
  // Discord's game list for the desktop app's game detection: now, then every 6 h.
  void app.games.refresh();
  const gamesTimer = setInterval(() => void app.games.refresh(), 6 * HOUR_MS);

  const shutdown = (signal: string) => {
    console.log(`${signal} received, shutting down`);
    clearInterval(timer);
    clearInterval(gamesTimer);
    // Someone watching a video or uploading keeps their connection busy for minutes; closing would
    // wait for all of them until Docker kills the server. Players and uploads carry on by themselves.
    setTimeout(() => app.server.closeAllConnections(), 5_000).unref();
    app.close().then(
      () => process.exit(0),
      (err) => {
        console.error(err);
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  await app.listen({ host: '0.0.0.0', port: config.port });
  // Only now: removing files can take a while, and nobody can reach the server until it listens.
  void cleanup();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
