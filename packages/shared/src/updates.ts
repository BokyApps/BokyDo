import { z } from 'zod';

export const updateChannelSchema = z.enum(['stable', 'edge']);
export type UpdateChannel = z.infer<typeof updateChannelSchema>;

export const IMAGE_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
export const SEMVER_STABLE_RE = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;

/** Parse a stable `X.Y.Z` (or `vX.Y.Z`) semver tag; prereleases and build metadata return `null`. */
export function parseStableSemver(input: string): readonly [number, number, number] | null {
  const match = SEMVER_STABLE_RE.exec(input.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  return [major, minor, patch];
}

/** Compare two stable semver strings (`-1` if `a < b`, `0` if equal, `1` if `a > b`, `null` if invalid). */
export function compareStableSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseStableSemver(a);
  const pb = parseStableSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da < db) return -1;
    if (da > db) return 1;
  }
  return 0;
}

/** Strict http(s) URL for an external self-update webhook/agent (never embeds credentials). */
export const updaterUrlSchema = z
  .string()
  .trim()
  .min(1, 'Enter the updater endpoint URL')
  .max(500)
  .superRefine((raw, ctx) => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Must be a valid http(s) URL' });
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      ctx.addIssue({ code: 'custom', message: 'Only http:// and https:// URLs are supported' });
      return;
    }
    if (url.username || url.password) {
      ctx.addIssue({
        code: 'custom',
        message: 'Do not put credentials in the URL; use the updater token field',
      });
    }
  })
  .nullable();

export const updateTargetSchema = z.object({
  version: z.string().min(1).max(64),
  tag: z.string().min(1).max(128),
  image: z.string().min(1).max(256),
  digest: z.string().regex(IMAGE_DIGEST_RE),
  imageRef: z.string().min(1).max(400),
  architecture: z.string().min(1).max(32),
  publishedAt: z.string().nullable(),
  releaseUrl: z.string().nullable(),
  releaseNotes: z.string().max(4000).nullable(),
});
export type UpdateTarget = z.infer<typeof updateTargetSchema>;

export const updateApplyPhaseSchema = z.enum([
  'idle',
  'pulling',
  'applying',
  'restarting',
  'succeeded',
  'failed',
]);
export type UpdateApplyPhase = z.infer<typeof updateApplyPhaseSchema>;

export const updateApplyStateSchema = z.object({
  state: updateApplyPhaseSchema,
  targetVersion: z.string().nullable(),
  targetImageRef: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  backupName: z.string().nullable(),
  errorCode: z.string().nullable(),
});
export type UpdateApplyState = z.infer<typeof updateApplyStateSchema>;

export const updateStatusSchema = z.object({
  currentVersion: z.string(),
  currentRevision: z.string().nullable(),
  architecture: z.string(),
  channel: updateChannelSchema,
  autoCheck: z.boolean(),
  repository: z.string(),
  canApply: z.boolean(),
  updaterSource: z.enum(['env', 'settings', 'none']),
  lastCheckedAt: z.string().nullable(),
  lastCheckError: z.string().nullable(),
  updateAvailable: z.boolean(),
  readyUpdate: updateTargetSchema.nullable(),
  dismissedDigest: z.string().regex(IMAGE_DIGEST_RE).nullable(),
  apply: updateApplyStateSchema,
});
export type UpdateStatus = z.infer<typeof updateStatusSchema>;

export const updateApplyRequestSchema = z
  .object({
    targetDigest: z.string().regex(IMAGE_DIGEST_RE),
    createBackup: z.boolean().optional(),
  })
  .strict();
export type UpdateApplyRequest = z.infer<typeof updateApplyRequestSchema>;

export const updateDismissRequestSchema = z
  .object({
    digest: z.string().regex(IMAGE_DIGEST_RE).nullable(),
  })
  .strict();
export type UpdateDismissRequest = z.infer<typeof updateDismissRequestSchema>;
