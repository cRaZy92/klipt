import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { setPriority } from 'node:os';

export type MediaErrorCode = 'not_a_video' | 'unsupported_codec' | 'corrupt_video';

export class MediaError extends Error {
  constructor(
    public code: MediaErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'MediaError';
  }
}

export interface VideoInfo {
  durationMs: number;
  width: number;
  height: number;
  videoCodec: string;
  audioCodec: string | null;
  /** Frames per second, when ffprobe knows it. */
  fps: number | null;
}

const ffmpegBin = () => process.env.FFMPEG_PATH || 'ffmpeg';
const ffprobeBin = () => process.env.FFPROBE_PATH || 'ffprobe';

const RUN_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * ffmpeg errors that are the server's fault, not the video's: a full or read-only disk, missing
 * permissions, no memory. These must not get an upload deleted as a corrupt video.
 */
const SERVER_FAULT =
  /No space left on device|Disk quota exceeded|Read-only file system|Permission denied|Cannot allocate memory|Too many open files/i;

interface RunOptions {
  timeoutMs?: number;
  /** Nobody waits for it: a lower CPU priority, so the website stays responsive. */
  background?: boolean;
  /** Hands over the process, so a caller can stop it. */
  onSpawn?: (child: ChildProcess) => void;
}

function lowerPriority(child: ChildProcess): void {
  try {
    if (child.pid) setPriority(child.pid, 10);
  } catch {
    // Not allowed to lower it here: run at normal priority.
  }
}

/**
 * Runs ffmpeg/ffprobe. A non-zero exit usually means the tool rejected the input, so it becomes a
 * MediaError('corrupt_video'), unless stderr shows a server-side fault (SERVER_FAULT). Anything
 * else (spawn failure such as ENOENT/ENOSPC, a timeout kill, an output overflow) is an
 * operational problem and stays a plain Error.
 */
function run(bin: string, args: string[], opts: RunOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      args,
      { maxBuffer: 16 * 1024 * 1024, timeout: opts.timeoutMs ?? RUN_TIMEOUT_MS },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const detail = `${bin} failed: ${stderr || err.message}`;
        const rejected = typeof err.code === 'number' && err.code !== 0 && !SERVER_FAULT.test(stderr);
        if (rejected) reject(new MediaError('corrupt_video', detail));
        else reject(new Error(detail, { cause: err }));
      },
    );
    if (opts.background) lowerPriority(child);
    opts.onSpawn?.(child);
  });
}

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
}

/** `60/1`, `30000/1001` → a number; `0/0` and nonsense → null. */
function parseRate(rate: string | undefined): number | null {
  const m = /^(\d+)\/(\d+)$/.exec(rate ?? '');
  if (!m || Number(m[2]) === 0) return null;
  const fps = Number(m[1]) / Number(m[2]);
  return fps > 0 && fps < 1000 ? fps : null;
}

export async function probeVideo(path: string): Promise<VideoInfo> {
  let out: string;
  try {
    out = await run(ffprobeBin(), [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      path,
    ]);
  } catch (err) {
    // ffprobe refusing the file means it isn't a video; spawn/timeout errors propagate.
    if (err instanceof MediaError) throw new MediaError('not_a_video', err.message);
    throw err;
  }
  let parsed: { streams?: ProbeStream[]; format?: { duration?: string } };
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new MediaError('not_a_video');
  }
  const streams = parsed.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video');
  if (!video || !video.width || !video.height) throw new MediaError('not_a_video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  const seconds = Number(parsed.format?.duration ?? video.duration);
  if (!Number.isFinite(seconds)) throw new MediaError('not_a_video');
  return {
    durationMs: Math.round(seconds * 1000),
    width: video.width,
    height: video.height,
    videoCodec: video.codec_name ?? 'unknown',
    audioCodec: audio ? (audio.codec_name ?? 'unknown') : null,
    fps: parseRate(video.avg_frame_rate) ?? parseRate(video.r_frame_rate),
  };
}

/** Whether browsers play it as it is: H.264 video with AAC audio (or none). */
export function isPlayable(info: VideoInfo): boolean {
  return info.videoCodec === 'h264' && (info.audioCodec === null || info.audioCodec === 'aac');
}

export function assertPlayable(info: VideoInfo): void {
  if (!isPlayable(info)) {
    throw new MediaError(
      'unsupported_codec',
      `unsupported codec: video=${info.videoCodec} audio=${info.audioCodec ?? 'none'}`,
    );
  }
}

export async function remuxFaststart(input: string, output: string): Promise<void> {
  await run(ffmpegBin(), [
    '-v', 'error', '-y',
    '-i', input,
    '-c', 'copy',
    '-movflags', '+faststart',
    '-f', 'mp4',
    output,
  ]);
}

/** Where the thumbnail is taken: the uploader's frame kept inside the video, else 1 s in (or the middle of a shorter clip). */
export function thumbnailAtMs(durationMs: number, requestedMs?: number | null): number {
  if (requestedMs == null) return Math.min(1000, durationMs / 2);
  return Math.min(Math.max(0, requestedMs), Math.max(0, durationMs - 100));
}

export async function makeThumbnail(
  input: string,
  output: string,
  durationMs: number,
  requestedMs?: number | null,
): Promise<void> {
  const atMs = thumbnailAtMs(durationMs, requestedMs);
  await run(ffmpegBin(), [
    '-v', 'error', '-y',
    '-ss', (atMs / 1000).toFixed(3),
    '-i', input,
    '-frames:v', '1',
    '-vf', 'scale=640:-2',
    '-f', 'image2',
    '-c:v', 'mjpeg',
    output,
  ]);
}

export interface ImageInfo {
  width: number;
  height: number;
}

/** A still picture (PNG, JPEG, WebP…) rather than a video: its size, or null for anything else. */
export async function probeImage(path: string): Promise<ImageInfo | null> {
  let out: string;
  try {
    out = await run(ffprobeBin(), ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path]);
  } catch (err) {
    if (err instanceof MediaError) return null;
    throw err;
  }
  let parsed: { streams?: ProbeStream[]; format?: { format_name?: string } };
  try {
    parsed = JSON.parse(out);
  } catch {
    return null;
  }
  const format = parsed.format?.format_name ?? '';
  // ffmpeg's still-image demuxers are `image2` and `<codec>_pipe` (png_pipe, jpeg_pipe, webp_pipe…).
  if (format !== 'image2' && !format.endsWith('_pipe')) return null;
  const streams = parsed.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video');
  if (!video?.width || !video.height || streams.length !== 1) return null;
  return { width: video.width, height: video.height };
}

export interface GifInfo extends ImageInfo {
  durationMs: number;
}

/** An animated (or still) GIF: its size and length, or null for anything else. */
export async function probeGif(path: string): Promise<GifInfo | null> {
  let out: string;
  try {
    out = await run(ffprobeBin(), ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path]);
  } catch (err) {
    if (err instanceof MediaError) return null;
    throw err;
  }
  let parsed: { streams?: ProbeStream[]; format?: { format_name?: string; duration?: string } };
  try {
    parsed = JSON.parse(out);
  } catch {
    return null;
  }
  if (parsed.format?.format_name !== 'gif') return null;
  const streams = parsed.streams ?? [];
  const video = streams[0];
  if (streams.length !== 1 || video?.codec_name !== 'gif' || !video.width || !video.height) return null;
  const seconds = Number(parsed.format.duration ?? 0);
  return { width: video.width, height: video.height, durationMs: Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : 0 };
}

/** A profile picture: `input`'s picture cut to its centre square and scaled to 256×256, as a JPEG. */
export async function makeAvatar(input: string, output: string): Promise<void> {
  await run(ffmpegBin(), [
    '-v', 'error', '-y', '-i', input, '-frames:v', '1',
    '-vf', 'scale=256:256:force_original_aspect_ratio=increase,crop=256:256',
    '-f', 'image2', '-c:v', 'mjpeg', '-q:v', '3', output,
  ]);
}

/** Writes `input`'s picture as a PNG. */
export async function toPng(input: string, output: string): Promise<void> {
  await run(ffmpegBin(), ['-v', 'error', '-y', '-i', input, '-frames:v', '1', '-f', 'image2', '-c:v', 'png', output]);
}

export interface TranscodeOptions {
  /** x264 quality: lower is better and bigger (23 is x264's default). */
  crf: number;
  /** x264 speed/size trade-off, e.g. `medium`. */
  preset: string;
  /** CPU threads for decoding and encoding, so compression leaves the rest of the server's cores alone. */
  threads: number;
  /** The input's length, for progress. */
  durationMs: number;
  /** Called with 0..1 as ffmpeg works through the clip. */
  onProgress?: (fraction: number) => void;
  /** Hands over the ffmpeg process, so a caller can stop it. */
  onSpawn?: (child: ChildProcess) => void;
  /** `copy` (default) keeps the sound as it is; `aac` re-encodes it, for sources browsers can't play. */
  audio?: 'copy' | 'aac';
}

/**
 * Re-encodes a clip's video to H.264 (yuv420p, plays everywhere, including older iPhones) at a
 * constant quality, copying the audio and keeping faststart. ffmpeg runs at a lower CPU priority so
 * the website stays responsive. Rejects like `run`: a MediaError when ffmpeg refuses the input,
 * a plain Error for anything else (including being killed).
 */
export function transcodeH264(input: string, output: string, opts: TranscodeOptions): Promise<void> {
  const args = [
    '-v', 'error', '-y', '-nostdin',
    '-threads', String(opts.threads),
    '-i', input,
    '-map', '0:v:0', '-map', '0:a?',
    '-c:v', 'libx264', '-preset', opts.preset, '-crf', String(opts.crf), '-threads', String(opts.threads),
    '-filter_threads', '1',
    '-pix_fmt', 'yuv420p', '-profile:v', 'high',
    ...(opts.audio === 'aac' ? ['-c:a', 'aac', '-b:a', '160k', '-ac', '2'] : ['-c:a', 'copy']),
    '-movflags', '+faststart',
    '-progress', 'pipe:1', '-nostats',
    '-f', 'mp4',
    output,
  ];
  // Generous: a slow server may encode a long 1440p clip at a fraction of real time.
  const timeoutMs = Math.max(RUN_TIMEOUT_MS, opts.durationMs * 20);
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBin(), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    lowerPriority(child);
    opts.onSpawn?.(child);
    let stderr = '';
    let pending = '';
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    child.stdout.on('data', (d: Buffer) => {
      pending += d.toString();
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const m = /^out_time_us=(\d+)/.exec(line);
        if (m && opts.durationMs > 0) opts.onProgress?.(Math.min(1, Number(m[1]) / 1000 / opts.durationMs));
      }
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`ffmpeg failed: ${err.message}`, { cause: err }));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      const detail = `ffmpeg failed: ${stderr.trim() || (signal ? `killed (${signal})` : `exit ${code}`)}`;
      if (code !== null && !SERVER_FAULT.test(stderr)) reject(new MediaError('corrupt_video', detail));
      else reject(new Error(detail));
    });
  });
}

export interface EmbedEncode {
  width: number;
  height: number;
  /** Average video bitrate (kbit/s). */
  videoKbps: number;
  audioKbps: number;
  /** Frame rate cap; null keeps the source's. */
  fps: number | null;
  threads: number;
  /** The input's length: a long clip on a slow server gets more time. */
  durationMs: number;
  background?: boolean;
  onSpawn?: (child: ChildProcess) => void;
}

/**
 * Writes the small link-embed copy of a clip: scaled, frame rate capped, at an average bitrate
 * (not a constant quality) so its size is predictable. Faststart, H.264 + AAC, plays everywhere.
 */
export async function encodeEmbed(input: string, output: string, opts: EmbedEncode): Promise<void> {
  const filters = [`scale=${opts.width}:${opts.height}`];
  if (opts.fps) filters.unshift(`fps=${opts.fps}`);
  const kbps = opts.videoKbps;
  await run(ffmpegBin(), [
    '-v', 'error', '-y', '-nostdin',
    '-threads', String(opts.threads),
    '-i', input,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', filters.join(','),
    '-c:v', 'libx264', '-preset', 'veryfast', '-threads', String(opts.threads),
    '-b:v', `${kbps}k`, '-maxrate', `${Math.round(kbps * 1.2)}k`, '-bufsize', `${kbps * 2}k`,
    '-pix_fmt', 'yuv420p', '-profile:v', 'high',
    '-c:a', 'aac', '-b:a', `${opts.audioKbps}k`, '-ac', '2',
    '-movflags', '+faststart',
    '-f', 'mp4',
    output,
  ], { timeoutMs: Math.max(RUN_TIMEOUT_MS, opts.durationMs * 5), background: opts.background, onSpawn: opts.onSpawn });
}
