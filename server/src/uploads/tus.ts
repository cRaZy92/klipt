import type { IncomingMessage } from 'node:http';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { FileStore } from '@tus/file-store';
import { Server } from '@tus/server';
import { and, eq, isNotNull, isNull, lt, or } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.js';
import type { Db } from '../db/client.js';
import { uploads } from '../db/schema.js';
import type { AuthUser } from '../auth/sessions.js';
import type { DiskGuard } from '../disk.js';
import {
  dropLinkState,
  findDropLink,
  hashSender,
  liveDropUpload,
  reserveDropSlot,
  SENDER_TOKEN,
  touchDropUpload,
  type DropLinkRow,
} from '../drops/repo.js';

const UPLOAD_PATH = '/api/uploads';
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * How long a finalized upload's tombstone is kept. An app that finalized but was closed before it
 * saved the clip (a long clip waits up to 30 min for its share link first) resumes the upload on
 * its next start, maybe days later: the tombstone must still be there, or it uploads a duplicate.
 */
const TOMBSTONE_MAX_AGE_MS = 30 * DAY_MS;
const DISK_FULL = { status_code: 507, body: 'The server is low on disk space\n' };

const tusDir = (dataDir: string) => join(dataDir, 'tus');
export const tusFilePath = (dataDir: string, id: string) => join(tusDir(dataDir), id);

/** An upload through a drop link (someone without an account): whose link, and the sender's token hash. */
interface DropContext {
  link: DropLinkRow;
  makerId: string;
  makerDisabled: boolean;
  senderHash: string;
}

type RawWithUser = IncomingMessage & { klipUser?: AuthUser | null; klipDrop?: DropContext };

/** Uploads one address may start through drop links per window. */
const DROP_STARTS_PER_WINDOW = 10;
const DROP_START_WINDOW_MS = 10 * 60 * 1000;

/**
 * How long one finalize keeps an upload to itself (`uploads.finalizing_at`). After that it's taken
 * to have died with the server, and the upload may be finalized again.
 */
const CLAIM_TTL_MS = 30 * 60 * 1000;

/** Uploads nobody is finalizing at `now`. */
export const unclaimed = (now: Date) => or(isNull(uploads.finalizingAt), lt(uploads.finalizingAt, new Date(now.getTime() - CLAIM_TTL_MS)));

/** Deletes the tus data file and its `.json` sidecar (missing files are fine). */
export async function removeTusFiles(dataDir: string, id: string): Promise<void> {
  const base = tusFilePath(dataDir, id);
  await Promise.all([rm(base, { force: true }), rm(`${base}.json`, { force: true })]);
}

/**
 * Deletes a finalized upload's data file but keeps its small `.json` sidecar, which holds the
 * upload's size: a HEAD on the tombstone answers with it (see [`finishedUploadSize`]).
 */
export async function removeTusData(dataDir: string, id: string): Promise<void> {
  await rm(tusFilePath(dataDir, id), { force: true });
}

/** The size declared at creation, from the upload's sidecar (null when it's gone or unreadable). */
async function declaredSize(dataDir: string, id: string): Promise<number | null> {
  try {
    const meta = JSON.parse(await readFile(`${tusFilePath(dataDir, id)}.json`, 'utf8')) as { size?: number | null };
    return typeof meta.size === 'number' ? meta.size : null;
  } catch {
    return null;
  }
}

/** Whether every byte declared at creation has been received. */
export async function isUploadComplete(dataDir: string, id: string): Promise<boolean> {
  try {
    const base = tusFilePath(dataDir, id);
    const meta = JSON.parse(await readFile(`${base}.json`, 'utf8')) as { size?: number | null };
    if (typeof meta.size !== 'number') return false;
    return (await stat(base)).size === meta.size;
  } catch {
    return false;
  }
}

export async function removeUpload(db: Db, dataDir: string, id: string): Promise<void> {
  await removeTusFiles(dataDir, id);
  await db.delete(uploads).where(eq(uploads.id, id));
}

export async function cleanupStaleUploads(
  db: Db,
  dataDir: string,
  now: Date,
  maxAgeMs = DAY_MS,
  tombstoneMaxAgeMs = TOMBSTONE_MAX_AGE_MS,
): Promise<number> {
  const cutoff = new Date(now.getTime() - maxAgeMs);
  const tombstoneCutoff = new Date(now.getTime() - tombstoneMaxAgeMs);
  // Unfinished uploads age from creation (one being finalized right now keeps its file until
  // that's done); finalized tombstones age from when they were finalized.
  const stale = await db
    .select({ id: uploads.id })
    .from(uploads)
    .where(
      or(
        and(isNull(uploads.clipId), lt(uploads.createdAt, cutoff), unclaimed(now)),
        and(isNotNull(uploads.clipId), lt(uploads.finalizingAt, tombstoneCutoff)),
      ),
    );
  for (const { id } of stale) await removeUpload(db, dataDir, id);
  await removeOrphanFiles(db, dataDir, cutoff);
  return stale.length;
}

/**
 * Deletes tus files (data or sidecar) older than `cutoff` whose upload has no row: a deleted clip
 * or account takes its tombstone row with it, but not the sidecar the tombstone kept.
 */
async function removeOrphanFiles(db: Db, dataDir: string, cutoff: Date): Promise<void> {
  const names = await readdir(tusDir(dataDir)).catch(() => [] as string[]);
  if (names.length === 0) return;
  const known = new Set((await db.select({ id: uploads.id }).from(uploads)).map((r) => r.id));
  for (const name of names) {
    const id = name.endsWith('.json') ? name.slice(0, -'.json'.length) : name;
    if (known.has(id)) continue;
    const path = join(tusDir(dataDir), name);
    const modified = await stat(path).then((s) => s.mtime, () => null);
    if (modified && modified < cutoff) await rm(path, { force: true });
  }
}

export async function mountTus(
  app: FastifyInstance,
  { db, config, disk }: { db: Db; config: Pick<Config, 'dataDir' | 'maxUploadBytes' | 'baseUrl'>; disk: DiskGuard },
): Promise<void> {
  const directory = tusDir(config.dataDir);
  await mkdir(directory, { recursive: true });

  const userOf = (req: { runtime?: { node?: { req?: unknown } } }) =>
    (req.runtime?.node?.req as RawWithUser | undefined)?.klipUser ?? null;
  const dropOf = (req: { runtime?: { node?: { req?: unknown } } }) =>
    (req.runtime?.node?.req as RawWithUser | undefined)?.klipDrop ?? null;
  const GONE = { status_code: 410, body: "This drop link doesn't take clips anymore\n" };

  const tus = new Server({
    path: UPLOAD_PATH,
    datastore: new FileStore({ directory }),
    maxSize: config.maxUploadBytes,
    generateUrl: (_req, { id }) => `${config.baseUrl}${UPLOAD_PATH}/${id}`,
    async onIncomingRequest(req, uploadId) {
      const user = userOf(req);
      const drop = user ? null : dropOf(req);
      if (!user && !drop) throw { status_code: 401, body: 'Unauthorized\n' };
      // 507 is a 5xx, so the desktop app keeps the upload and tries it again later.
      if (req.method === 'POST') {
        const length = Number(req.headers.get('upload-length') ?? 0);
        if (!(await disk.roomFor(Number.isFinite(length) ? length : 0))) throw DISK_FULL;
      } else if (req.method === 'PATCH' && (await disk.belowFloor())) {
        throw DISK_FULL;
      }
      // POST creates a new upload (its fresh id has no row yet). Every other method must target an
      // unfinished upload the caller owns; anything else (unknown ids, other users' uploads,
      // finalized tombstones, sidecar names like `<id>.json`) never reaches the file store.
      if (drop) {
        if (req.method === 'POST') {
          if (dropLinkState(drop.link, new Date(), drop.makerDisabled) !== 'open') throw GONE;
          return;
        }
        // Only the sender, only while it's still going (an upload idle for an hour lost its slot).
        const live = uploadId ? await liveDropUpload(db, drop.link.id, uploadId, drop.senderHash) : null;
        if (!live) throw { status_code: 404, body: 'Not found\n' };
        if (req.method === 'PATCH') await touchDropUpload(db, live.uploadId);
        return;
      }
      if (req.method !== 'POST') {
        const [row] = uploadId ? await db.select().from(uploads).where(eq(uploads.id, uploadId)) : [];
        if (!row || row.userId !== user!.id || row.clipId) throw { status_code: 404, body: 'Not found\n' };
      }
    },
    async onUploadCreate(req, upload) {
      const user = userOf(req);
      const drop = user ? null : dropOf(req);
      if (drop) {
        // The upload belongs to the link's maker; the slot is taken before any byte is stored.
        if (!(await reserveDropSlot(db, drop.link.id, upload.id, drop.senderHash))) throw GONE;
        await db.insert(uploads).values({ id: upload.id, userId: drop.makerId });
        return {};
      }
      if (!user) throw { status_code: 401, body: 'Unauthorized\n' };
      await db.insert(uploads).values({ id: upload.id, userId: user.id });
      return {};
    },
  });

  // tus reads the raw stream itself, so Fastify must leave this body untouched.
  app.addContentTypeParser('application/offset+octet-stream', (_req, _payload, done) => done(null));

  /**
   * A HEAD on the caller's own finalized upload: it's all there. An app resuming an upload it
   * finished (but never heard the clip back from, e.g. it was closed meanwhile) then goes on to
   * finalize it, and finalize answers with the clip the upload became. A 404 here would make it
   * upload the whole file again as a second clip.
   */
  const finishedUploadSize = async (userId: string, uploadId: string): Promise<number | null> => {
    const [row] = await db.select().from(uploads).where(eq(uploads.id, uploadId));
    if (!row || row.userId !== userId || !row.clipId) return null;
    return declaredSize(config.dataDir, uploadId);
  };

  /** Upload starts through drop links per address, in the current window. */
  const dropStarts = new Map<string, number[]>();
  const allowDropStart = (ip: string): boolean => {
    const now = Date.now();
    const recent = (dropStarts.get(ip) ?? []).filter((at) => at > now - DROP_START_WINDOW_MS);
    if (recent.length >= DROP_STARTS_PER_WINDOW) return false;
    recent.push(now);
    dropStarts.set(ip, recent);
    if (dropStarts.size > 10_000) dropStarts.clear();
    return true;
  };

  const handler = async (
    req: import('fastify').FastifyRequest,
    reply: import('fastify').FastifyReply,
  ) => {
    const uploadId = (req.params as { '*'?: string })['*'];
    const dropCode = req.headers['x-klipt-drop'];
    const isDrop = typeof dropCode === 'string';
    if (req.method === 'HEAD' && req.user && uploadId && !isDrop) {
      const size = await finishedUploadSize(req.user.id, uploadId);
      if (size !== null) {
        return reply
          .code(200)
          .headers({
            'tus-resumable': '1.0.0',
            'upload-offset': String(size),
            'upload-length': String(size),
            'cache-control': 'no-store',
          })
          .send();
      }
    }
    // A drop upload is the sender's even when they're also logged in to Klipt in that browser.
    (req.raw as RawWithUser).klipUser = isDrop ? null : req.user;
    if (isDrop) {
      const token = req.headers['x-klipt-drop-sender'];
      if (typeof token !== 'string' || !SENDER_TOKEN.test(token)) return reply.code(400).send('A drop upload needs its sender token\n');
      const found = await findDropLink(db, dropCode);
      if (!found) return reply.code(404).send('Not found\n');
      if (req.method === 'POST' && !allowDropStart(req.ip)) return reply.code(429).send('Too many uploads, try again in a few minutes\n');
      (req.raw as RawWithUser).klipDrop = { link: found.link, makerId: found.maker.id, makerDisabled: found.maker.disabled, senderHash: hashSender(token) };
    }
    reply.hijack();
    await tus.handle(req.raw, reply.raw);
  };
  const methods = ['POST', 'HEAD', 'PATCH', 'OPTIONS', 'DELETE'] as const;
  const opts = { bodyLimit: config.maxUploadBytes + 1024 * 1024 };
  app.route({ method: [...methods], url: UPLOAD_PATH, ...opts, handler });
  app.route({ method: [...methods], url: `${UPLOAD_PATH}/*`, ...opts, handler });
}
