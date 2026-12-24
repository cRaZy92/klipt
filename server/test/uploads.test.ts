import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { count, eq } from 'drizzle-orm';
import { MAX_ALBUM_CLIPS } from '@klipt/shared';
import { albumClips, clips, uploads } from '../src/db/schema.js';
import { cleanupStaleUploads } from '../src/uploads/tus.js';
import { createUser, makeCorruptVideo, makeFixtureVideo, listenOrigin, makeTestApp, sessionFor, tusUpload, type TestApp, befriendAll } from './helpers.js';

let t: TestApp;
let token: string;
let headers: Record<string, string>;
let fixture: Buffer;

beforeEach(async () => {
  t = await makeTestApp();
  const user = await createUser(t.db, { username: 'alice' });
  const s = await sessionFor(t.db, user.id, 'desktop');
  token = s.token;
  headers = s.headers;
  const dir = await mkdtemp(join(tmpdir(), 'klipt-fx-'));
  fixture = await readFile(await makeFixtureVideo(dir));
});
afterEach(() => t.close());

const finalize = (uploadId: string, extra: Record<string, unknown> = {}, h = headers) =>
  t.app.inject({ method: 'POST', url: '/api/clips', headers: h, payload: { uploadId, title: 'Nice', ...extra } });
const tusFiles = () => readdir(join(t.dataDir, 'tus')).catch(() => [] as string[]);

describe('uploads and finalize', () => {
  it('uploads fully then finalizes into a clip', async () => {
    const { uploadId, location } = await tusUpload(t.app, token, fixture, { chunkSize: 10_000 });
    expect(location).toBe(`http://localhost/api/uploads/${uploadId}`);
    const res = await finalize(uploadId, { gameName: 'Doom', steamAppId: 42 });
    expect(res.statusCode).toBe(201);
    const clip = res.json();
    expect(clip.shareUrl).toMatch(/^http:\/\/localhost\/c\/[A-Za-z0-9_-]{12}$/);
    // A desktop token without x-klipt-api: an older app, which only knows feed/link.
    expect(clip).toMatchObject({ title: 'Nice', gameName: 'Doom', steamAppId: 42, visibility: 'feed', owner: { username: 'alice' } });
    expect(clip.videoUrl).toBe(`http://localhost/media/${clip.id}.mp4`);
    expect(existsSync(join(t.dataDir, 'clips', `${clip.id}.mp4`))).toBe(true);
    expect(existsSync(join(t.dataDir, 'clips', `${clip.id}.jpg`))).toBe(true);
    // Only the sidecar stays (with the tombstone): it holds the size a resumed HEAD answers with.
    expect(await tusFiles()).toEqual([`${uploadId}.json`]);
    expect(await t.db.select({ id: uploads.id, clipId: uploads.clipId }).from(uploads)).toEqual([{ id: uploadId, clipId: clip.id }]);
  });

  it('finalize tags friends; an unknown name is refused before the upload is used', async () => {
    await createUser(t.db, { username: 'bob' });
    await befriendAll(t.db);
    const { uploadId } = await tusUpload(t.app, token, fixture);
    const bad = await finalize(uploadId, { tagged: ['ghost'] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: 'unknown_user' });
    expect((await finalize(uploadId, { guests: [''] })).json()).toMatchObject({ error: 'invalid_guest_name' });
    const res = await finalize(uploadId, { tagged: ['Bob'], guests: ['Erik'] });
    expect(res.statusCode).toBe(201);
    expect(res.json().tagged).toEqual(['bob']);
    expect(res.json().taggedGuests).toEqual(['Erik']);
  });

  it("finalize puts the clip in your albums; someone else's, a full or a missing one is skipped", async () => {
    const other = await createUser(t.db, { username: 'bob' });
    const bobHeaders = (await sessionFor(t.db, other.id)).headers;
    const make = async (h: Record<string, string>, title: string) =>
      (await t.app.inject({ method: 'POST', url: '/api/albums', headers: h, payload: { title } })).json().id as string;
    const mine = await make(headers, 'Mine');
    const full = await make(headers, 'Full');
    const bobs = await make(bobHeaders, 'Bob');
    await t.db.insert(clips).values(
      Array.from({ length: MAX_ALBUM_CLIPS }, (_, i) => ({
        id: `filler${String(i).padStart(6, '0')}`,
        userId: other.id,
        title: 'x',
        durationMs: 1,
        width: 1,
        height: 1,
        sizeBytes: 1,
      })),
    );
    await t.db
      .insert(albumClips)
      .values(Array.from({ length: MAX_ALBUM_CLIPS }, (_, i) => ({ albumId: full, clipId: `filler${String(i).padStart(6, '0')}`, position: i })));

    const { uploadId } = await tusUpload(t.app, token, fixture);
    const res = await finalize(uploadId, { albums: [mine, full, bobs, 'gone00000000'] });
    expect(res.statusCode).toBe(201);
    const id = res.json().id;
    const inAlbum = async (album: string) =>
      (await t.db.select().from(albumClips).where(eq(albumClips.albumId, album))).some((r) => r.clipId === id);
    expect(await inAlbum(mine)).toBe(true);
    expect(await inAlbum(full)).toBe(false);
    expect(await inAlbum(bobs)).toBe(false);

    // A lost-response retry answers with the clip and leaves it in the album once.
    expect((await finalize(uploadId, { albums: [mine] })).statusCode).toBe(200);
    expect((await t.db.select().from(albumClips).where(eq(albumClips.albumId, mine))).length).toBe(1);
  });

  it('finalizes a PNG as a screenshot: stored as PNG with a thumbnail, served as an image', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'klipt-png-'));
    const png = join(dir, 'shot.png');
    await new Promise<void>((resolve, reject) =>
      execFile(process.env.FFMPEG_PATH ?? 'ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360', '-frames:v', '1', png], (e) => (e ? reject(e) : resolve())),
    );
    const { uploadId } = await tusUpload(t.app, token, await readFile(png));
    const res = await finalize(uploadId, { title: 'Look' });
    expect(res.statusCode).toBe(201);
    const clip = res.json();
    expect(clip).toMatchObject({ kind: 'screenshot', width: 640, height: 360, durationMs: 0 });
    expect(clip.videoUrl).toBe(`http://localhost/media/${clip.id}.png`);
    expect(existsSync(join(t.dataDir, 'clips', `${clip.id}.png`))).toBe(true);
    expect(existsSync(join(t.dataDir, 'clips', `${clip.id}.jpg`))).toBe(true);
    const media = await t.app.inject({ url: `/media/${clip.id}.png` });
    expect(media.statusCode).toBe(200);
    expect(media.headers['content-type']).toBe('image/png');
    const shots = await t.app.inject({ url: '/api/clips?kind=screenshot', headers });
    expect((shots.json() as { items: { id: string }[] }).items.map((c) => c.id)).toEqual([clip.id]);
    const vids = await t.app.inject({ url: '/api/clips?kind=clip', headers });
    expect((vids.json() as { items: unknown[] }).items).toEqual([]);
    const share = await t.app.inject({ url: `/c/${clip.id}` });
    expect(share.body).toContain(`<img class="shot" src="http://localhost/media/${clip.id}.png"`);
    expect(share.body).not.toContain('og:video');
    expect(share.body).toContain('<meta name="twitter:card" content="summary_large_image" />');
    const del = await t.app.inject({ method: 'DELETE', url: `/api/clips/${clip.id}`, headers });
    expect(del.statusCode).toBe(204);
    // In the trash it keeps its picture; deleting it forever removes it.
    expect(existsSync(join(t.dataDir, 'clips', `${clip.id}.png`))).toBe(true);
    await t.app.inject({ method: 'DELETE', url: `/api/clips/${clip.id}?forever=1`, headers });
    expect(existsSync(join(t.dataDir, 'clips', `${clip.id}.png`))).toBe(false);
  });

  it('a repeated finalize after success returns the same clip with 200 (lost-response retry)', async () => {
    const { uploadId } = await tusUpload(t.app, token, fixture);
    const first = await finalize(uploadId, { gameName: 'Doom' });
    expect(first.statusCode).toBe(201);
    const again = await finalize(uploadId, { title: 'Different title' });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    const [{ n }] = await t.db.select({ n: count() }).from(clips);
    expect(n).toBe(1);
    const bob = await createUser(t.db, { username: 'bob' });
    const b = await sessionFor(t.db, bob.id, 'desktop');
    expect((await finalize(uploadId, {}, b.headers)).statusCode).toBe(404);
    const del = await t.app.inject({ method: 'DELETE', url: `/api/clips/${first.json().id}`, headers });
    expect(del.statusCode).toBe(204);
    // In the trash: a retried finalize doesn't bring it back.
    expect((await finalize(uploadId)).statusCode).toBe(404);
    await t.app.inject({ method: 'DELETE', url: `/api/clips/${first.json().id}?forever=1`, headers });
    expect(await t.db.select().from(uploads)).toHaveLength(0);
    expect((await finalize(uploadId)).statusCode).toBe(404);
  });

  it('removes finalized tombstones (and their sidecars) after 30 days', async () => {
    const { uploadId } = await tusUpload(t.app, token, fixture);
    expect((await finalize(uploadId)).statusCode).toBe(201);
    const now = Date.now();
    const days = (n: number) => new Date(now + n * 24 * 3600_000);
    expect(await cleanupStaleUploads(t.db, t.dataDir, days(29))).toBe(0);
    expect(await t.db.select().from(uploads)).toHaveLength(1);
    expect((await finalize(uploadId)).statusCode).toBe(200);
    expect(await cleanupStaleUploads(t.db, t.dataDir, days(31))).toBe(1);
    expect(await t.db.select().from(uploads)).toHaveLength(0);
    expect(await tusFiles()).toEqual([]);
    expect((await finalize(uploadId)).statusCode).toBe(404);
  });

  it('HEAD on a finalized upload says it is complete, so a resuming app finalizes instead of uploading again', async () => {
    // The app finalized, then was closed before it saved the clip; on its next start it resumes.
    const { uploadId, location } = await tusUpload(t.app, token, fixture);
    const first = await finalize(uploadId);
    expect(first.statusCode).toBe(201);
    const url = `${await listenOrigin(t.app)}${new URL(location).pathname}`;
    const head = (bearer: string) =>
      fetch(url, { method: 'HEAD', headers: { authorization: `Bearer ${bearer}`, 'tus-resumable': '1.0.0' } });
    const res = await head(token);
    expect(res.status).toBe(200);
    expect(res.headers.get('upload-offset')).toBe(String(fixture.length));
    expect(res.headers.get('upload-length')).toBe(String(fixture.length));
    expect(res.headers.get('tus-resumable')).toBe('1.0.0');
    // …and its finalize gets the clip the upload already became: no second clip.
    const again = await finalize(uploadId);
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(first.json().id);
    const [{ n }] = await t.db.select({ n: count() }).from(clips);
    expect(n).toBe(1);
    // Still hidden from everyone else, and a PATCH can't add to it.
    const bob = await createUser(t.db, { username: 'bob' });
    const b = await sessionFor(t.db, bob.id, 'desktop');
    expect((await head(b.token)).status).toBe(404);
    const patch = await fetch(url, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${token}`,
        'tus-resumable': '1.0.0',
        'content-type': 'application/offset+octet-stream',
        'upload-offset': String(fixture.length),
      },
      body: new Uint8Array([1]),
    });
    expect(patch.status).toBe(404);
  });

  it('HEAD on a finalized upload whose clip was deleted is 404; the cleanup takes its sidecar later', async () => {
    const { uploadId, location } = await tusUpload(t.app, token, fixture);
    const first = await finalize(uploadId);
    await t.app.inject({ method: 'DELETE', url: `/api/clips/${first.json().id}`, headers });
    await t.app.inject({ method: 'DELETE', url: `/api/clips/${first.json().id}?forever=1`, headers });
    const res = await fetch(`${await listenOrigin(t.app)}${new URL(location).pathname}`, {
      method: 'HEAD',
      headers: { authorization: `Bearer ${token}`, 'tus-resumable': '1.0.0' },
    });
    expect(res.status).toBe(404);
    // The orphaned sidecar goes once it's older than the max age; an unfinished upload's files
    // (it has a row) stay.
    const { uploadId: open } = await tusUpload(t.app, token, fixture, { chunkSize: 1000, stopAfterChunks: 1 });
    expect(await cleanupStaleUploads(t.db, t.dataDir, new Date())).toBe(0);
    expect(await tusFiles()).toContain(`${uploadId}.json`);
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600_000);
    await utimes(join(t.dataDir, 'tus', `${uploadId}.json`), twoDaysAgo, twoDaysAgo);
    expect(await cleanupStaleUploads(t.db, t.dataDir, new Date())).toBe(0);
    expect((await tusFiles()).sort()).toEqual([open, `${open}.json`].sort());
  });

  it('rejects unauthenticated uploads with 401', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { 'tus-resumable': '1.0.0', 'upload-length': '10' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('resumes: HEAD reports the offset, remaining chunks complete the upload', async () => {
    const chunkSize = Math.ceil(fixture.length / 4);
    const { uploadId, location } = await tusUpload(t.app, token, fixture, { chunkSize, stopAfterChunks: 2 });
    const url = `${await listenOrigin(t.app)}${new URL(location).pathname}`;
    const head = await fetch(url, {
      method: 'HEAD',
      headers: { authorization: `Bearer ${token}`, 'tus-resumable': '1.0.0' },
    });
    expect(head.status).toBe(200);
    expect(head.headers.get('upload-offset')).toBe(String(2 * chunkSize));

    expect((await finalize(uploadId)).statusCode).toBe(409);

    const rest = fixture.subarray(2 * chunkSize);
    const patch = await fetch(url, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${token}`,
        'tus-resumable': '1.0.0',
        'content-type': 'application/offset+octet-stream',
        'upload-offset': String(2 * chunkSize),
      },
      body: new Uint8Array(rest),
    });
    expect(patch.status).toBe(204);
    expect((await finalize(uploadId)).statusCode).toBe(201);
  });

  it('answers 409 upload_incomplete for partial uploads', async () => {
    const { uploadId } = await tusUpload(t.app, token, fixture, { chunkSize: 1000, stopAfterChunks: 1 });
    const res = await finalize(uploadId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('upload_incomplete');
  });

  it("answers 404 when finalizing another user's upload, and hides it from HEAD", async () => {
    const { uploadId, location } = await tusUpload(t.app, token, fixture);
    const bob = await createUser(t.db, { username: 'bob' });
    const b = await sessionFor(t.db, bob.id, 'desktop');
    expect((await finalize(uploadId, {}, b.headers)).statusCode).toBe(404);
    const head = await fetch(`${await listenOrigin(t.app)}${new URL(location).pathname}`, {
      method: 'HEAD',
      headers: { authorization: `Bearer ${b.token}`, 'tus-resumable': '1.0.0' },
    });
    expect(head.status).toBe(404);
  });

  it('answers 404 to tus requests for ids without an owned upload row (no store fall-through)', async () => {
    const { uploadId } = await tusUpload(t.app, token, fixture, { chunkSize: 1000, stopAfterChunks: 1 });
    const bob = await createUser(t.db, { username: 'bob' });
    const b = await sessionFor(t.db, bob.id, 'desktop');
    const origin = await listenOrigin(t.app);
    const sidecar = join(t.dataDir, 'tus', `${uploadId}.json`);
    const del = await fetch(`${origin}/api/uploads/${uploadId}.json`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${b.token}`, 'tus-resumable': '1.0.0' },
    });
    expect(del.status).toBe(404);
    expect(existsSync(sidecar)).toBe(true);
    const own = await fetch(`${origin}/api/uploads/${uploadId}.json`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}`, 'tus-resumable': '1.0.0' },
    });
    expect(own.status).toBe(404);
    expect(existsSync(sidecar)).toBe(true);
  });

  it('rejects a non-video with 422 and cleans up', async () => {
    const { uploadId } = await tusUpload(t.app, token, Buffer.from('hello, I am not a video '.repeat(50)));
    const res = await finalize(uploadId);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: 'not_a_video', message: "That file isn't a video Klipt can play." });
    expect(await tusFiles()).toEqual([]);
    const [{ n }] = await t.db.select({ n: count() }).from(clips);
    expect(n).toBe(0);
    expect(await t.db.select().from(uploads)).toHaveLength(0);
    expect(await readdir(join(t.dataDir, 'clips'))).toEqual([]);
  });

  it('rejects a damaged (truncated) video with 422 corrupt_video and cleans up', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'klipt-fx-'));
    const { uploadId } = await tusUpload(t.app, token, await readFile(await makeCorruptVideo(dir)));
    const res = await finalize(uploadId);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toEqual({ error: 'corrupt_video', message: "That video file is damaged and can't be played." });
    const [{ n }] = await t.db.select({ n: count() }).from(clips);
    expect(n).toBe(0);
    expect(await t.db.select().from(uploads)).toHaveLength(0);
    expect(await tusFiles()).toEqual([]);
    expect(await readdir(join(t.dataDir, 'clips'))).toEqual([]);
  });

  it('answers 500 and keeps the upload when ffprobe is missing', async () => {
    const { uploadId } = await tusUpload(t.app, token, fixture);
    const saved = process.env.FFPROBE_PATH;
    process.env.FFPROBE_PATH = '/nonexistent';
    try {
      const res = await finalize(uploadId);
      expect(res.statusCode).toBe(500);
    } finally {
      if (saved === undefined) delete process.env.FFPROBE_PATH;
      else process.env.FFPROBE_PATH = saved;
    }
    const [row] = await t.db.select().from(uploads).where(eq(uploads.id, uploadId));
    expect(row).toMatchObject({ id: uploadId, finalizingAt: null });
    expect(existsSync(join(t.dataDir, 'tus', uploadId))).toBe(true);
    expect((await finalize(uploadId)).statusCode).toBe(201);
  });

  it('rejects uploads larger than the max size with 413', async () => {
    await t.close();
    t = await makeTestApp({ maxUploadMb: 1 });
    const user = await createUser(t.db, { username: 'alice' });
    const s = await sessionFor(t.db, user.id, 'desktop');
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { authorization: `Bearer ${s.token}`, 'tus-resumable': '1.0.0', 'upload-length': String(2 * 1024 * 1024) },
    });
    expect(res.statusCode).toBe(413);
  });

  it('cleans up stale uploads only after the max age', async () => {
    const { uploadId } = await tusUpload(t.app, token, fixture, { chunkSize: 1000, stopAfterChunks: 1 });
    const [row] = await t.db.select().from(uploads).where(eq(uploads.id, uploadId));
    const h = (n: number) => new Date(row!.createdAt.getTime() + n * 3600_000);
    expect(await cleanupStaleUploads(t.db, t.dataDir, h(1))).toBe(0);
    expect(existsSync(join(t.dataDir, 'tus', uploadId))).toBe(true);
    expect(await cleanupStaleUploads(t.db, t.dataDir, h(25))).toBe(1);
    expect(await tusFiles()).toEqual([]);
    expect(await t.db.select().from(uploads)).toHaveLength(0);
  });

  it('leaves an old upload alone while it is being finalized', async () => {
    const { uploadId } = await tusUpload(t.app, token, fixture);
    const [row] = await t.db.select().from(uploads).where(eq(uploads.id, uploadId));
    const at = (hours: number) => new Date(row!.createdAt.getTime() + hours * 3600_000);
    await t.db.update(uploads).set({ finalizingAt: at(25) }).where(eq(uploads.id, uploadId));
    expect(await cleanupStaleUploads(t.db, t.dataDir, at(25.1))).toBe(0);
    expect(existsSync(join(t.dataDir, 'tus', uploadId))).toBe(true);
    // The finalize died with the server: the upload is as stale as any other.
    expect(await cleanupStaleUploads(t.db, t.dataDir, at(26))).toBe(1);
  });

  it('validates the title', async () => {
    const { uploadId } = await tusUpload(t.app, token, fixture);
    expect((await finalize(uploadId, { title: '   ' })).statusCode).toBe(400);
    expect((await finalize(uploadId, { title: 'x'.repeat(101) })).statusCode).toBe(400);
  });

  it('is race-safe: concurrent finalizes of one upload yield one clip, never a 422', async () => {
    const { uploadId } = await tusUpload(t.app, token, fixture);
    const results = await Promise.all([finalize(uploadId), finalize(uploadId), finalize(uploadId)]);
    const created = results.filter((r) => r.statusCode === 201);
    expect(created).toHaveLength(1);
    const clipId = created[0]!.json().id;
    for (const r of results.filter((r) => r.statusCode !== 201)) {
      expect([200, 409]).toContain(r.statusCode);
      if (r.statusCode === 200) expect(r.json().id).toBe(clipId);
      else expect(r.json().error).toBe('upload_finalizing');
    }
    const [{ n }] = await t.db.select({ n: count() }).from(clips);
    expect(n).toBe(1);
    const retry = await finalize(uploadId);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().id).toBe(clipId);
  });
});

describe('replacing a clip with a new upload', () => {
  const clipFile = (name: string) => existsSync(join(t.dataDir, 'clips', name));

  it('keeps the link, views, stars and tags; serves the new video under a new name', async () => {
    const bob = await createUser(t.db, { username: 'bob' });
    await befriendAll(t.db);
    const b = await sessionFor(t.db, bob.id, 'web');
    const first = await tusUpload(t.app, token, fixture);
    const original = (await finalize(first.uploadId, { tagged: ['bob'], guests: ['Erik'], visibility: 'link' })).json();
    await t.app.inject({ method: 'POST', url: `/api/clips/${original.id}/view`, headers: b.headers });
    await t.app.inject({ method: 'PUT', url: `/api/clips/${original.id}/favorite`, headers });

    const second = await tusUpload(t.app, token, fixture);
    const res = await finalize(second.uploadId, { title: 'Better cut', replaces: original.id });
    expect(res.statusCode).toBe(200);
    const replaced = res.json();
    expect(replaced).toMatchObject({
      id: original.id,
      shareUrl: original.shareUrl,
      title: 'Better cut',
      visibility: 'link',
      views: 1,
      favorite: true,
      tagged: ['bob'],
      taggedGuests: ['Erik'],
      createdAt: original.createdAt,
    });
    expect(replaced.videoUrl).toBe(`http://localhost/media/${original.id}.v2.mp4`);
    expect(replaced.thumbnailUrl).toBe(`http://localhost/media/${original.id}.jpg?v=2`);
    expect(clipFile(`${original.id}.v2.mp4`)).toBe(true);
    // The old file stays a while for viewers mid-play.
    expect(clipFile(`${original.id}.mp4`)).toBe(true);
    const [{ n }] = await t.db.select({ n: count() }).from(clips);
    expect(n).toBe(1);
    // A retry of the same finalize answers with the clip again.
    expect((await finalize(second.uploadId, { replaces: original.id })).json()).toMatchObject({ id: original.id });
  });

  it('stores the recording date sent; a replacement keeps it unless it sends one', async () => {
    const original = (await finalize((await tusUpload(t.app, token, fixture)).uploadId, { recordedAt: '2023-03-12T18:30:00.000Z' })).json();
    expect(original.recordedAt).toBe('2023-03-12T18:30:00.000Z');
    const kept = await finalize((await tusUpload(t.app, token, fixture)).uploadId, { replaces: original.id });
    expect(kept.json().recordedAt).toBe('2023-03-12T18:30:00.000Z');
    const changed = await finalize((await tusUpload(t.app, token, fixture)).uploadId, { replaces: original.id, recordedAt: '2022-01-01T00:00:00Z' });
    expect(changed.json().recordedAt).toBe('2022-01-01T00:00:00.000Z');
    // None sent: unknown (an older app).
    expect((await finalize((await tusUpload(t.app, token, fixture)).uploadId)).json().recordedAt).toBeNull();
    // A broken clock: refused, and the upload can be finalized again.
    const bad = await tusUpload(t.app, token, fixture);
    expect((await finalize(bad.uploadId, { recordedAt: '1970-01-01T00:00:00Z' })).statusCode).toBe(400);
    expect((await finalize(bad.uploadId)).statusCode).toBe(201);
  });

  it('replaces the tags when they are sent', async () => {
    await createUser(t.db, { username: 'bob' });
    const original = (await finalize((await tusUpload(t.app, token, fixture)).uploadId, { tagged: ['bob'] })).json();
    const res = await finalize((await tusUpload(t.app, token, fixture)).uploadId, { replaces: original.id, tagged: [] });
    expect(res.json().tagged).toEqual([]);
  });

  it("answers replace_missing for a deleted or someone else's clip; the upload then finalizes as a new clip", async () => {
    const bob = await createUser(t.db, { username: 'bob' });
    const b = await sessionFor(t.db, bob.id, 'desktop');
    const bobs = (await finalize((await tusUpload(t.app, b.token, fixture)).uploadId, {}, b.headers)).json();
    // One of your own clips that's in your trash counts as gone too.
    const mine = (await finalize((await tusUpload(t.app, token, fixture)).uploadId)).json();
    await t.app.inject({ method: 'DELETE', url: `/api/clips/${mine.id}`, headers });
    const { uploadId } = await tusUpload(t.app, token, fixture);
    for (const replaces of [bobs.id, 'AAAAAAAAAAAA', mine.id]) {
      const res = await finalize(uploadId, { replaces });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ error: 'replace_missing' });
    }
    const res = await finalize(uploadId);
    expect(res.statusCode).toBe(201);
    expect(res.json().id).not.toBe(bobs.id);
  });
});
