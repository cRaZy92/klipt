import { z } from 'zod';

export interface Config {
  baseUrl: string;
  databaseUrl: string;
  dataDir: string;
  port: number;
  maxUploadBytes: number;
  /** A non-admin's upload this big or bigger lands in the admin's queue; 0 turns that off. */
  bigUploadBytes: number;
  /** Free space the data disk keeps: new uploads and compressions wait while they'd go below it. */
  minFreeBytes: number;
  adminUsername?: string;
  adminPassword?: string;
  secureCookies: boolean;
  /** Number of trusted reverse-proxy hops in front of the server (X-Forwarded-For). */
  trustProxyHops: number;
  /** Server-side compression of uploaded clips (H.264, so they play everywhere). */
  transcode: { enabled: boolean; crf: number; preset: string; threads: number };
  /**
   * Who runs this server and how to reach them, for the privacy policy, the terms and reports of
   * illegal content. Unset: the pages say to contact the admin.
   */
  operator: { name: string | null; email: string | null };
}

const X264_PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow'] as const;

const emptyToUndefined = (v: unknown) => (v === '' ? undefined : v);

const envSchema = z.object({
  BASE_URL: z.string().url(),
  DATABASE_URL: z.string().min(1),
  DATA_DIR: z.preprocess(emptyToUndefined, z.string().default('/data')),
  PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(65535).default(3000)),
  MAX_UPLOAD_MB: z.preprocess(emptyToUndefined, z.coerce.number().positive().default(2048)),
  BIG_UPLOAD_MB: z.preprocess(emptyToUndefined, z.coerce.number().min(0).default(500)),
  MIN_FREE_MB: z.preprocess(emptyToUndefined, z.coerce.number().min(0).default(2048)),
  TRUST_PROXY_HOPS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(10).default(1)),
  ADMIN_USERNAME: z.preprocess(emptyToUndefined, z.string().optional()),
  ADMIN_PASSWORD: z.preprocess(emptyToUndefined, z.string().optional()),
  TRANSCODE: z.preprocess(emptyToUndefined, z.enum(['on', 'off']).default('on')),
  TRANSCODE_CRF: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(51).default(23)),
  TRANSCODE_PRESET: z.preprocess(emptyToUndefined, z.enum(X264_PRESETS).default('medium')),
  TRANSCODE_THREADS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(64).default(2)),
  OPERATOR_NAME: z.preprocess(emptyToUndefined, z.string().trim().max(200).optional()),
  CONTACT_EMAIL: z.preprocess(emptyToUndefined, z.string().trim().email().optional()),
});

export function loadConfig(env: Record<string, string | undefined>): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${details}`);
  }
  const e = parsed.data;
  const baseUrl = e.BASE_URL.replace(/\/+$/, '');
  return {
    baseUrl,
    databaseUrl: e.DATABASE_URL,
    dataDir: e.DATA_DIR,
    port: e.PORT,
    maxUploadBytes: Math.floor(e.MAX_UPLOAD_MB * 1024 * 1024),
    bigUploadBytes: Math.floor(e.BIG_UPLOAD_MB * 1024 * 1024),
    minFreeBytes: Math.floor(e.MIN_FREE_MB * 1024 * 1024),
    adminUsername: e.ADMIN_USERNAME,
    adminPassword: e.ADMIN_PASSWORD,
    trustProxyHops: e.TRUST_PROXY_HOPS,
    secureCookies: baseUrl.startsWith('https://'),
    transcode: { enabled: e.TRANSCODE === 'on', crf: e.TRANSCODE_CRF, preset: e.TRANSCODE_PRESET, threads: e.TRANSCODE_THREADS },
    operator: { name: e.OPERATOR_NAME ?? null, email: e.CONTACT_EMAIL ?? null },
  };
}
