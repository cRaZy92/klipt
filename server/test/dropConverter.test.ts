import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { clips, dropLinks, dropUploads } from '../src/db/schema.js';
import { probeVideo } from '../src/clips/media.js';
import { DropConverter } from '../src/drops/converter.js';
import { dropSourcePath } from '../src/drops/finalize.js';
import { hashSender } from '../src/drops/repo.js';
import { createUser, makeFixtureVideo, makeTestApp, senderToken, sessionFor, tusDropUpload, type TestApp } from './helpers.js';

let t: TestApp;
let alice: Record<string, string>;
let fixtureDir: string;

beforeEach(async () => {
  t = await makeTestApp();
  alice = (await sessionFor(t.db, (await createUser(t.db, { username: 'alice' })).id)).headers;
  fixtureDir = await mkdtemp(join(tmpdir(), 'klipt-fx-'));
});
afterEach(() => t.close());

const link = async () => (await t.app.inject({ method: 'POST', url: '/api/drops', headers: alice, payload: { kind: 'multi', maxClips: 3 } })).json() as { id: string; code: string };
const status = (code: string, uploadId: string) =>
  t.app.inject({ method: 'GET', url: `/api/drops/${code}/uploads/${uploadId}`, headers: { 'x-klipt-drop-sender': senderToken() } });

/** A row left `converting` by a server that stopped, with its waiting file. */
async function leftConverting(linkId: string, uploadId: string, source: string) {
  await mkdir(join(t.dataDir, 'drops'), { recursive: true });
  await copyFile(source, dropSourcePath(t.dataDir, uploadId));
  await t.db.insert(dropUploads).values({ uploadId, dropLinkId: linkId, senderHash: hashSender(senderToken()), state: 'converting', title: 'Old' });
}

describe('converting dropped videos', () => {
  it('a video that needs it is converted to H.264, even with compression off', async () => {
    const { code } = await link();
    const up = await tusDropUpload(t.app, code, senderToken(), await readFile(await makeFixtureVideo(fixtureDir, { codec: 'mpeg4' })));
    await t.app.inject({ method: 'POST', url: `/api/drops/${code}/clips`, headers: { 'x-klipt-drop-sender': senderToken() }, payload: { uploadId: up.uploadId, title: 'Mpeg' } });
    await t.app.dropConverter!.idle();
    const s = (await status(code, up.uploadId)).json();
    expect(s).toMatchObject({ state: 'ready' });
    const [clip] = await t.db.select().from(clips).where(eq(clips.id, s.clipId));
    expect(clip).toMatchObject({ visitor: true, transcodeState: null, title: 'Mpeg' });
    const info = await probeVideo(join(t.dataDir, 'clips', `${s.clipId}.mp4`));
    expect(info.videoCodec).toBe('h264');
    expect(info.audioCodec).toBe('aac');
    expect(existsSync(dropSourcePath(t.dataDir, up.uploadId))).toBe(false);
  });

  it('a conversion cut off by a restart runs again', async () => {
    const { id, code } = await link();
    await leftConverting(id, 'leftover-upload-1', await makeFixtureVideo(fixtureDir, { codec: 'mpeg4' }));
    const converter = new DropConverter({ app: t.app, log: t.app.log, crf: 30, preset: 'ultrafast', threads: 1 });
    await converter.start();
    await converter.idle();
    expect((await status(code, 'leftover-upload-1')).json()).toMatchObject({ state: 'ready' });
    await converter.stop();
  });

  it("a file that can't be converted fails and frees its slot", async () => {
    const { id, code } = await link();
    const bad = join(fixtureDir, 'bad.src');
    await writeFile(bad, Buffer.alloc(20_000, 3));
    await leftConverting(id, 'leftover-upload-2', bad);
    const converter = new DropConverter({ app: t.app, log: t.app.log, crf: 30, preset: 'ultrafast', threads: 1 });
    await converter.start();
    await converter.idle();
    expect((await status(code, 'leftover-upload-2')).json()).toMatchObject({
      state: 'failed',
      message: "Klipt couldn't read this video. Try another file or export it as MP4.",
    });
    expect(existsSync(dropSourcePath(t.dataDir, 'leftover-upload-2'))).toBe(false);
    const [l] = await t.db.select().from(dropLinks).where(eq(dropLinks.id, id));
    expect(l!.clipsReceived).toBe(0);
    await converter.stop();
  });

  it('an upload left preparing without its file fails on start', async () => {
    const { id, code } = await link();
    await t.db.insert(dropUploads).values({ uploadId: 'lost-upload-3', dropLinkId: id, senderHash: hashSender(senderToken()), state: 'preparing' });
    const converter = new DropConverter({ app: t.app, log: t.app.log, crf: 30, preset: 'ultrafast', threads: 1 });
    await converter.start();
    await converter.idle();
    expect((await status(code, 'lost-upload-3')).json()).toMatchObject({ state: 'failed' });
    await converter.stop();
  });
});
