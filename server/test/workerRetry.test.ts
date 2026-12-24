import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/db/client.js';
import { clips, dropUploads } from '../src/db/schema.js';
import { EmbedBackfill } from '../src/clips/embed.js';
import { Transcoder } from '../src/clips/transcoder.js';
import { DropConverter } from '../src/drops/converter.js';
import { createUser, makeFixtureVideo, makeTestApp, senderToken, sessionFor, tusDropUpload, tusUpload, type TestApp } from './helpers.js';

let t: TestApp;
let dir: string;
let headers: Record<string, string>;
let token: string;

beforeEach(async () => {
  t = await makeTestApp();
  dir = await mkdtemp(join(tmpdir(), 'klipt-retry-'));
  const alice = await createUser(t.db, { username: 'alice' });
  token = (await sessionFor(t.db, alice.id, 'desktop')).token;
  headers = { authorization: `Bearer ${token}` };
});
afterEach(async () => {
  await t.close();
  await rm(dir, { recursive: true, force: true });
});

/** The database, away for the given calls of `method` (counted from 1). */
function flaky(db: Db, method: 'select' | 'update', away: number[]): Db {
  let calls = 0;
  return new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== 'function') return value;
      if (key !== method) return value.bind(target);
      return (...args: unknown[]) => {
        if (away.includes(++calls)) throw new Error('connection terminated');
        return value.apply(target, args);
      };
    },
  });
}

async function uploadClip(): Promise<string> {
  const { uploadId } = await tusUpload(t.app, token, await readFile(await makeFixtureVideo(dir)));
  const res = await t.app.inject({ method: 'POST', url: '/api/clips', headers, payload: { uploadId, title: 'Ace' } });
  expect(res.statusCode).toBe(201);
  return res.json().id;
}
const row = async (id: string) => (await t.db.select().from(clips).where(eq(clips.id, id)))[0]!;

describe('background workers when the database is away for a moment', () => {
  it('a compression whose result could not be saved is done again', async () => {
    const id = await uploadClip();
    await t.db.update(clips).set({ transcodeState: 'queued' }).where(eq(clips.id, id));
    // The claim works; saving the result fails, and so does saving that it failed.
    const transcoder = new Transcoder({ db: flaky(t.db, 'update', [2, 3]), clipsDir: join(t.dataDir, 'clips'), log: t.app.log, enabled: true, crf: 30, preset: 'ultrafast', threads: 1, crashRetryMs: 300 });
    transcoder.kick();
    await transcoder.idle();
    expect((await row(id)).transcodeState).toBe('running');
    await vi.waitFor(async () => expect(['done', 'skipped']).toContain((await row(id)).transcodeState), 10_000);
    await transcoder.stop();
  });

  it('a clip waiting for its embed copy gets it', async () => {
    const id = await uploadClip();
    await t.db.update(clips).set({ embedPending: true, embedVersion: 0 }).where(eq(clips.id, id));
    const backfill = new EmbedBackfill({ db: flaky(t.db, 'select', [1]), clipsDir: join(t.dataDir, 'clips'), threads: 1, log: t.app.log, crashRetryMs: 300 });
    backfill.start();
    await backfill.idle();
    expect((await row(id)).embedPending).toBe(true);
    await vi.waitFor(async () => expect((await row(id)).embedPending).toBe(false), 10_000);
    await backfill.stop();
  });

  it('a dropped video is converted after all', async () => {
    const drop = (await t.app.inject({ method: 'POST', url: '/api/drops', headers, payload: { kind: 'multi', maxClips: 3 } })).json();
    await t.app.dropConverter!.stop();
    const up = await tusDropUpload(t.app, drop.code, senderToken(), await readFile(await makeFixtureVideo(dir, { codec: 'mpeg4' })));
    await t.app.inject({ method: 'POST', url: `/api/drops/${drop.code}/clips`, headers: { 'x-klipt-drop-sender': senderToken() }, payload: { uploadId: up.uploadId, title: 'Mpeg' } });
    const state = async () => (await t.db.select().from(dropUploads).where(eq(dropUploads.uploadId, up.uploadId)))[0]!.state;
    expect(await state()).toBe('preparing');
    // Looking for the next job fails.
    const db = flaky(t.db, 'select', [1]);
    const app = new Proxy(t.app, { get: (target, key) => (key === 'db' ? db : Reflect.get(target, key)) });
    const converter = new DropConverter({ app, log: t.app.log, crf: 30, preset: 'ultrafast', threads: 1, crashRetryMs: 300 });
    converter.kick();
    await converter.idle();
    expect(await state()).toBe('preparing');
    await vi.waitFor(async () => expect(await state()).toBe('ready'), 10_000);
    await converter.stop();
  });
});
