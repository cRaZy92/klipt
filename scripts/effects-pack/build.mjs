#!/usr/bin/env node
// Builds the meme effects pack (effects-pack.zip) from the owner's source files.
//
//   node scripts/effects-pack/build.mjs [sourceDir] [out.zip]
//
// sourceDir defaults to ./effects-src, out.zip to ./effects-pack.zip. Both are git-ignored: the
// effects are copyrighted and live only on the owner's server. Never commit them.
//
// sourceDir holds the source clips and effects.config.json (see example.config.json next to this
// script). For each effect the script trims the source, keys out the green screen into a VP9 WebM
// with alpha (the overlay), evens out the loudness of the sound, makes the replacement video
// (H.264 + AAC, always with a sound track) and a small thumbnail, then writes effects.json and the
// zip. Needs ffmpeg and ffprobe (with libvpx and libwebp) on the PATH.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const src = resolve(process.argv[2] ?? "effects-src");
const out = resolve(process.argv[3] ?? "effects-pack.zip");
const config = JSON.parse(readFileSync(join(src, "effects.config.json"), "utf8"));
const loudness = config.loudness ?? -16;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

function ffmpeg(...args) {
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "inherit" });
}

function durationMs(file) {
  const s = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" });
  return Math.round(parseFloat(s) * 1000);
}

function hasAudio(file) {
  const s = execFileSync("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", file], { encoding: "utf8" });
  return s.trim().length > 0;
}

function hasVideo(file) {
  const s = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "stream=codec_name", "-of", "csv=p=0", file], { encoding: "utf8" });
  return s.trim().length > 0 && !/^(mjpeg|png)$/m.test(s.trim()); // cover art isn't a picture to show
}

/** -ss/-to for the source, from the effect's optional start/end (seconds). */
function trim(e) {
  return [...(e.start != null ? ["-ss", String(e.start)] : []), ...(e.end != null ? ["-to", String(e.end)] : [])];
}

const work = mkdtempSync(join(tmpdir(), "klipt-effects-"));
const manifest = { version: 1, effects: [] };
try {
  const seen = new Set();
  for (const e of config.effects) {
    if (!ID.test(e.id) || seen.has(e.id)) throw new Error(`bad or repeated id: ${e.id}`);
    if (!["play", "freeze", "replace"].includes(e.clip)) throw new Error(`${e.id}: clip must be play, freeze or replace`);
    if (e.tint && e.clip !== "freeze") throw new Error(`${e.id}: only a freeze effect has a tint`);
    seen.add(e.id);
    const input = join(src, e.source);
    const dir = join(work, e.id);
    mkdirSync(dir);
    const entry = { id: e.id, name: e.name, clip: e.clip, durationMs: 0 };
    const width = e.width ?? 1280;
    const loud = `loudnorm=I=${loudness}:TP=-1.5:LRA=11,aresample=48000`;

    if (e.clip === "replace") {
      // The replacement: H.264 + AAC, with silence when the source has no sound.
      const sound = hasAudio(input)
        ? ["-map", "0:v:0", "-map", "0:a:0", "-af", loud]
        : ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-map", "0:v:0", "-map", "1:a:0", "-shortest"];
      ffmpeg(...trim(e), "-i", input, ...sound,
        "-vf", `scale=${width}:-2,fps=30`, "-c:v", "libx264", "-preset", "slow", "-crf", "20", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", join(dir, "video.mp4"));
      entry.video = "video.mp4";
    } else {
      if (e.overlay) {
        // Green screen to alpha. overlay: true keys pure green; an object tunes it.
        const o = e.overlay === true ? {} : e.overlay;
        const key = o.key === false ? "" : `chromakey=${o.color ?? "0x00ff00"}:${o.similarity ?? 0.3}:${o.blend ?? 0.08},`;
        ffmpeg(...trim(e), "-i", input, "-an", "-vf", `${key}scale=${width}:-2,fps=30,format=yuva420p`,
          "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-b:v", "0", "-crf", "32", "-row-mt", "1", "-auto-alt-ref", "0",
          join(dir, "overlay.webm"));
        entry.overlay = "overlay.webm";
      }
      if (e.sound !== false && hasAudio(e.soundSource ? join(src, e.soundSource) : input)) {
        const s = e.soundSource ? join(src, e.soundSource) : input;
        ffmpeg(...(e.soundSource ? [] : trim(e)), "-i", s, "-vn", "-af", loud, "-c:a", "aac", "-b:a", "160k", join(dir, "sound.m4a"));
        entry.sound = "sound.m4a";
      }
      if (e.tint) entry.tint = e.tint;
    }

    // Length: the effect's own files, or a set length for a freeze with nothing to time it.
    const timed = [entry.video, entry.overlay, entry.sound].filter(Boolean).map((f) => durationMs(join(dir, f)));
    entry.durationMs = e.durationMs ?? Math.max(0, ...timed);
    if (entry.durationMs < 100 || entry.durationMs > 60_000) throw new Error(`${e.id}: length must be 0.1–60 s (got ${entry.durationMs} ms)`);

    // Thumbnail for the picker: an image named in the config, a frame of the source, or for a
    // sound alone its waveform.
    const thumb = join(dir, "thumb.webp");
    const webp = ["-frames:v", "1", "-c:v", "libwebp", "-quality", "80", thumb];
    if (e.thumb) ffmpeg("-i", join(src, e.thumb), "-vf", "scale=240:-2", ...webp);
    else if (hasVideo(input)) {
      const thumbAt = e.thumbAt ?? (e.start ?? 0) + Math.min(entry.durationMs / 2000, 1);
      ffmpeg("-ss", String(thumbAt), "-i", input, "-vf", "scale=240:-2", ...webp);
    } else ffmpeg(...trim(e), "-i", input, "-filter_complex", "showwavespic=s=240x135:colors=0xf5a623,pad=240:135:0:0:0x1b1b1f", ...webp);
    entry.thumb = "thumb.webp";

    if (entry.clip === "play" && !entry.overlay && !entry.sound) throw new Error(`${e.id}: a play effect needs an overlay or a sound`);
    manifest.effects.push(entry);
    console.log(`${e.id}: ${entry.clip}, ${(entry.durationMs / 1000).toFixed(1)} s`);
  }
  writeFileSync(join(work, "effects.json"), JSON.stringify(manifest, null, 2));
  writeZip(work, out);
  console.log(`${out}: ${manifest.effects.length} effects, ${(statSync(out).size / 1e6).toFixed(1)} MB`);
} finally {
  rmSync(work, { recursive: true, force: true });
}

// A zip with every file stored (the media is compressed already).
function writeZip(root, file) {
  const files = [];
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path, `${prefix}${name}/`);
      else files.push([`${prefix}${name}`, readFileSync(path)]);
    }
  };
  walk(root, "");
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of files) {
    const n = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0x21, 12); // 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    parts.push(local, n, data);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(0x21, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(data.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(n.length, 28);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, n);
    offset += 30 + n.length + data.length;
  }
  if (offset > 0xffffffff) throw new Error("the pack is over 4 GB");
  const size = central.reduce((s, b) => s + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  writeFileSync(file, Buffer.concat([...parts, ...central, end]));
}

function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
