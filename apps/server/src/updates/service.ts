import {
  classifyIp,
  compareStableSemver,
  isLoopbackHost,
  parseIp,
  parseStableSemver,
  updateApplyStateSchema,
  updateStatusSchema,
  updateTargetSchema,
  type UpdateApplyState,
  type UpdateChannel,
  type UpdateStatus,
  type UpdateTarget,
  IMAGE_DIGEST_RE,
} from '@bokydo/shared';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { audit } from '../audit.js';
import type { BackupService } from '../backup/backup.js';
import type { Database } from '../db/client.js';
import { instanceSettings } from '../db/schema.js';
import {
  allowlistPolicy,
  createOutbound,
  OutboundError,
  PUBLIC_ONLY,
  type OutboundFetch,
  type OutboundPolicy,
  type Resolver,
} from '../net/outbound.js';
import type { SettingsService } from '../settings/settings-service.js';
import { VERSION } from '../version.js';

export const UPDATE_STATE_KEY = 'updates.state';
const DEFAULT_GITHUB_REPO = 'BokyApps/BokyDo';
const DEFAULT_OCI_REPO = 'bokyapps/bokydo';
const CHECK_INTERVAL_MS = 6 * 3600_000;
const STARTUP_GRACE_MS = 60_000;
const UPSTREAM_TIMEOUT_MS = 10_000;
const UPDATER_TIMEOUT_MS = 30_000;
const MAX_UPSTREAM_BYTES = 512 * 1024;
const REPO_NAME_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

const DEFAULT_APPLY_STATE: UpdateApplyState = {
  state: 'idle',
  targetVersion: null,
  targetImageRef: null,
  startedAt: null,
  finishedAt: null,
  backupName: null,
  errorCode: null,
};

const persistedUpdateStateSchema = z.object({
  lastCheckedAt: z.string().nullable().default(null),
  lastCheckError: z.string().nullable().default(null),
  readyUpdate: updateTargetSchema.nullable().default(null),
  dismissedDigest: z.string().regex(IMAGE_DIGEST_RE).nullable().default(null),
  apply: updateApplyStateSchema.default(DEFAULT_APPLY_STATE),
});
type PersistedUpdateState = z.infer<typeof persistedUpdateStateSchema>;

const githubReleaseSchema = z.object({
  tag_name: z.string(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  published_at: z.string().nullable().optional(),
  html_url: z.string().nullable().optional(),
  body: z.string().nullable().optional(),
});

const ociManifestSchema = z.object({
  schemaVersion: z.number().optional(),
  mediaType: z.string().optional(),
  annotations: z.record(z.string(), z.string()).optional(),
  config: z.object({ digest: z.string() }).optional(),
  manifests: z
    .array(
      z.object({
        digest: z.string().optional(),
        mediaType: z.string().optional(),
        annotations: z.record(z.string(), z.string()).optional(),
        platform: z
          .object({
            os: z.string().optional(),
            architecture: z.string().optional(),
          })
          .optional(),
      }),
    )
    .optional(),
});

export interface UpdateConfig {
  currentVersion?: string;
  currentRevision?: string | null;
  currentImageDigest?: string | null;
  architecture?: string;
  updaterUrl?: string | null;
  updaterToken?: string | null;
  githubRepo?: string;
  ociRepo?: string;
}

export class UpdateError extends Error {
  constructor(
    readonly code:
      | 'no_ready_update'
      | 'update_target_changed'
      | 'updater_not_configured'
      | 'update_in_progress'
      | 'updater_blocked'
      | 'updater_failed',
    readonly reason?: string,
  ) {
    super(reason ? `${code}: ${reason}` : code);
    this.name = 'UpdateError';
  }
}

export function nodeArchToOci(arch: string): string | null {
  switch (arch) {
    case 'x64':
      return 'amd64';
    case 'arm64':
      return 'arm64';
    case 'arm':
      return 'arm';
    case 'ia32':
      return '386';
    case 's390x':
    case 'ppc64le':
    case 'riscv64':
      return arch;
    default:
      return null;
  }
}

function readEnvToken(): string | null {
  const inline = process.env.BOKYDO_UPDATER_TOKEN?.trim();
  if (inline) return inline;
  const file = process.env.BOKYDO_UPDATER_TOKEN_FILE?.trim();
  if (!file) return null;
  try {
    const content = readFileSync(file, 'utf8').trim();
    return content.length > 0 ? content : null;
  } catch {
    return null;
  }
}

function sanitizeReleaseUrl(raw: string | null | undefined, fallbackRepo: string): string {
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:') return parsed.toString();
    } catch {
      // fall through
    }
  }
  return `https://github.com/${fallbackRepo}/releases`;
}

function headerValue(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0].trim();
  return null;
}

export interface UpdateServiceDeps {
  db: Database;
  settings: SettingsService;
  backups: BackupService;
  log?: FastifyBaseLogger;
  resolver?: Resolver;
  /** Optional outbound transport override for unit and integration tests. */
  updateFetch?: OutboundFetch;
  config?: UpdateConfig;
  now?: () => Date;
}

/**
 * Checks upstream GitHub Releases and GHCR OCI manifests for updates that are already built,
 * published, and pullable for the host architecture, and triggers opt-in self-updates via an
 * external updater webhook/agent without weakening container isolation.
 */
export class UpdateService {
  private readonly currentVersion: string;
  private readonly currentRevision: string | null;
  private readonly currentImageDigest: string | null;
  private readonly architecture: string;
  private readonly githubRepo: string;
  private readonly ociRepo: string;
  private readonly envUpdaterUrl: string | null;
  private readonly envUpdaterToken: string | null;
  private readonly now: () => Date;
  private state: PersistedUpdateState = {
    lastCheckedAt: null,
    lastCheckError: null,
    readyUpdate: null,
    dismissedDigest: null,
    apply: { ...DEFAULT_APPLY_STATE },
  };
  private checkInFlight: Promise<UpdateStatus> | null = null;
  private applyRunning = false;

  private constructor(private readonly deps: UpdateServiceDeps) {
    const cfg = deps.config;
    this.currentVersion = cfg?.currentVersion ?? VERSION;
    const rawRev = cfg?.currentRevision ?? process.env.BOKYDO_REVISION ?? null;
    this.currentRevision = rawRev && rawRev.trim() && rawRev !== 'dev' ? rawRev.trim() : null;
    const rawDigest = cfg?.currentImageDigest ?? process.env.BOKYDO_IMAGE_DIGEST ?? null;
    this.currentImageDigest = rawDigest && IMAGE_DIGEST_RE.test(rawDigest) ? rawDigest : null;
    this.architecture = cfg?.architecture ?? process.arch;
    this.githubRepo =
      cfg?.githubRepo && REPO_NAME_RE.test(cfg.githubRepo) ? cfg.githubRepo : DEFAULT_GITHUB_REPO;
    this.ociRepo =
      cfg?.ociRepo && REPO_NAME_RE.test(cfg.ociRepo) ? cfg.ociRepo.toLowerCase() : DEFAULT_OCI_REPO;
    const envUrl =
      cfg?.updaterUrl !== undefined ? cfg.updaterUrl : (process.env.BOKYDO_UPDATER_URL ?? null);
    this.envUpdaterUrl = envUrl && envUrl.trim() ? envUrl.trim() : null;
    const envToken = cfg?.updaterToken !== undefined ? cfg.updaterToken : readEnvToken();
    this.envUpdaterToken = envToken && envToken.trim() ? envToken.trim() : null;
    this.now = deps.now ?? (() => new Date());
  }

  static async load(deps: UpdateServiceDeps): Promise<UpdateService> {
    const service = new UpdateService(deps);
    await service.reload();
    return service;
  }

  async reload(): Promise<void> {
    const rows = await this.deps.db
      .select({ value: instanceSettings.value })
      .from(instanceSettings)
      .where(eq(instanceSettings.key, UPDATE_STATE_KEY));
    const parsed = persistedUpdateStateSchema.safeParse(rows[0]?.value);
    if (parsed.success) {
      this.state = parsed.data;
    }

    // Reconcile persisted update state after a container restart onto a newer version/revision.
    if (this.hasReachedReadyTarget(this.state.readyUpdate)) {
      const reachedTarget = this.state.readyUpdate;
      this.state = {
        ...this.state,
        readyUpdate: null,
        dismissedDigest:
          this.state.dismissedDigest === reachedTarget?.digest ? null : this.state.dismissedDigest,
        apply:
          this.state.apply.state === 'applying' || this.state.apply.state === 'restarting'
            ? {
                ...this.state.apply,
                state: 'succeeded',
                finishedAt: this.now().toISOString(),
                errorCode: null,
              }
            : this.state.apply,
      };
      await this.persist();
    } else if (
      this.state.apply.state === 'applying' &&
      !this.applyRunning &&
      this.state.apply.startedAt &&
      this.now().getTime() - Date.parse(this.state.apply.startedAt) > 2 * 60_000
    ) {
      // Recover from an interrupted apply request cleanly.
      this.state = {
        ...this.state,
        apply: {
          ...this.state.apply,
          state: 'failed',
          finishedAt: this.now().toISOString(),
          errorCode: 'interrupted',
        },
      };
      await this.persist();
    }
  }

  private hasReachedReadyTarget(target: UpdateTarget | null): boolean {
    if (!target) return false;
    if (target.tag === 'main') {
      if (
        this.currentImageDigest &&
        target.digest.toLowerCase() === this.currentImageDigest.toLowerCase()
      ) {
        return true;
      }
      return false;
    }
    const cmp = compareStableSemver(target.version, this.currentVersion);
    return cmp !== null && cmp <= 0;
  }

  private async persist(userId: string | null = null): Promise<void> {
    await this.deps.db
      .insert(instanceSettings)
      .values({ key: UPDATE_STATE_KEY, value: this.state, updatedBy: userId })
      .onConflictDoUpdate({
        target: instanceSettings.key,
        set: { value: this.state, updatedBy: userId },
      });
  }

  private resolveUpdater(): {
    url: string | null;
    token: string | null;
    source: 'env' | 'settings' | 'none';
  } {
    if (this.envUpdaterUrl && this.envUpdaterToken) {
      return { url: this.envUpdaterUrl, token: this.envUpdaterToken, source: 'env' };
    }
    const settingsUrl = this.deps.settings.get('updates.updaterUrl');
    const settingsToken = this.deps.settings.getSecret('updates.updaterToken');
    if (settingsUrl && settingsToken) {
      return { url: settingsUrl, token: settingsToken, source: 'settings' };
    }
    return { url: null, token: null, source: 'none' };
  }

  private activeReadyUpdate(channel: UpdateChannel): UpdateTarget | null {
    const target = this.state.readyUpdate;
    if (!target) return null;
    if ((channel === 'edge') !== (target.tag === 'main')) return null;
    return this.hasReachedReadyTarget(target) ? null : target;
  }

  status(): UpdateStatus {
    const channel: UpdateChannel = this.deps.settings.get('updates.channel');
    const autoCheck = this.deps.settings.get('updates.autoCheck');
    const updater = this.resolveUpdater();
    const ready = this.activeReadyUpdate(channel);
    return updateStatusSchema.parse({
      currentVersion: this.currentVersion,
      currentRevision: this.currentRevision,
      architecture: nodeArchToOci(this.architecture) ?? this.architecture,
      channel,
      autoCheck,
      repository: this.githubRepo,
      canApply: Boolean(updater.url && updater.token),
      updaterSource: updater.source,
      lastCheckedAt: this.state.lastCheckedAt,
      lastCheckError: this.state.lastCheckError,
      updateAvailable: ready !== null,
      readyUpdate: ready,
      dismissedDigest: this.state.dismissedDigest,
      apply: this.state.apply,
    });
  }

  lastCheckedMs(): number {
    return this.state.lastCheckedAt ? Date.parse(this.state.lastCheckedAt) : 0;
  }

  async checkNow(): Promise<UpdateStatus> {
    if (this.checkInFlight) return this.checkInFlight;
    this.checkInFlight = this.runCheck().finally(() => {
      this.checkInFlight = null;
    });
    return this.checkInFlight;
  }

  private upstreamTransport(): OutboundFetch {
    return this.deps.updateFetch ?? createOutbound(PUBLIC_ONLY, this.deps.resolver);
  }

  private async runCheck(): Promise<UpdateStatus> {
    const checkedAt = this.now().toISOString();
    const ociArch = nodeArchToOci(this.architecture);
    if (!ociArch) {
      this.state = {
        ...this.state,
        lastCheckedAt: checkedAt,
        lastCheckError: 'unsupported_architecture',
        readyUpdate: null,
      };
      await this.persist();
      return this.status();
    }

    const channel = this.deps.settings.get('updates.channel');
    try {
      const target =
        channel === 'edge'
          ? await this.checkEdgeChannel(ociArch)
          : await this.checkStableChannel(ociArch);
      this.state = {
        ...this.state,
        lastCheckedAt: checkedAt,
        lastCheckError: null,
        readyUpdate: target,
        dismissedDigest:
          target && this.state.dismissedDigest === target.digest
            ? this.state.dismissedDigest
            : null,
      };
    } catch (err) {
      const code =
        err instanceof OutboundError
          ? err.reason
          : err instanceof Error && err.message.startsWith('upstream_')
            ? err.message
            : 'check_failed';
      this.state = {
        ...this.state,
        lastCheckedAt: checkedAt,
        lastCheckError: code,
      };
    }

    await this.persist();
    return this.status();
  }

  private async checkStableChannel(ociArch: string): Promise<UpdateTarget | null> {
    const fetch = this.upstreamTransport();
    const res = await fetch(`https://api.github.com/repos/${this.githubRepo}/releases/latest`, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': `BokyDo/${this.currentVersion}`,
      },
      timeoutMs: UPSTREAM_TIMEOUT_MS,
      maxResponseBytes: MAX_UPSTREAM_BYTES,
    });

    if (res.status === 404) {
      res.cancel();
      return null;
    }
    if (res.status !== 200) {
      res.cancel();
      throw new Error(`upstream_github_${res.status}`);
    }

    const parsed = githubReleaseSchema.safeParse(await res.json());
    if (!parsed.success) throw new Error('upstream_invalid_release');
    const release = parsed.data;
    if (release.draft || release.prerelease) return null;

    const tag = release.tag_name.trim();
    if (!parseStableSemver(tag)) return null;
    if (compareStableSemver(tag, this.currentVersion) !== 1) return null;

    const verified = await this.verifyGhcrManifest(tag, ociArch);
    if (!verified) return null;

    return {
      version: tag.replace(/^v/, ''),
      tag,
      image: `ghcr.io/${this.ociRepo}`,
      digest: verified.digest,
      imageRef: `ghcr.io/${this.ociRepo}:${tag}@${verified.digest}`,
      architecture: `linux/${ociArch}`,
      publishedAt: release.published_at ?? verified.createdAt ?? null,
      releaseUrl: sanitizeReleaseUrl(release.html_url, this.githubRepo),
      releaseNotes: release.body ? release.body.trim().slice(0, 4000) : null,
    };
  }

  private async checkEdgeChannel(ociArch: string): Promise<UpdateTarget | null> {
    const verified = await this.verifyGhcrManifest('main', ociArch);
    if (!verified) return null;

    if (this.currentImageDigest && verified.digest === this.currentImageDigest) {
      return null;
    }
    if (this.currentRevision && verified.revision && verified.revision === this.currentRevision) {
      return null;
    }

    const shortRev = verified.revision
      ? verified.revision.slice(0, 7)
      : verified.digest.slice(7, 19);
    return {
      version: `main-${shortRev}`,
      tag: 'main',
      image: `ghcr.io/${this.ociRepo}`,
      digest: verified.digest,
      imageRef: `ghcr.io/${this.ociRepo}:main@${verified.digest}`,
      architecture: `linux/${ociArch}`,
      publishedAt: verified.createdAt ?? null,
      releaseUrl: `https://github.com/${this.githubRepo}/commits/main`,
      releaseNotes: verified.revision ? `Built from commit ${verified.revision}` : null,
    };
  }

  private async verifyGhcrManifest(
    tag: string,
    ociArch: string,
  ): Promise<{ digest: string; revision: string | null; createdAt: string | null } | null> {
    const fetch = this.upstreamTransport();
    const scope = encodeURIComponent(`repository:${this.ociRepo}:pull`);
    const tokenRes = await fetch(`https://ghcr.io/token?scope=${scope}&service=ghcr.io`, {
      headers: {
        accept: 'application/json',
        'user-agent': `BokyDo/${this.currentVersion}`,
      },
      timeoutMs: UPSTREAM_TIMEOUT_MS,
      maxResponseBytes: MAX_UPSTREAM_BYTES,
    });

    if (tokenRes.status === 401 || tokenRes.status === 403 || tokenRes.status === 404) {
      tokenRes.cancel();
      return null;
    }
    if (tokenRes.status !== 200) {
      tokenRes.cancel();
      throw new Error(`upstream_ghcr_token_${tokenRes.status}`);
    }

    const tokenBody = (await tokenRes.json()) as { token?: unknown } | null;
    const token = typeof tokenBody?.token === 'string' && tokenBody.token ? tokenBody.token : null;
    if (!token) return null;

    const manifestRes = await fetch(
      `https://ghcr.io/v2/${this.ociRepo}/manifests/${encodeURIComponent(tag)}`,
      {
        headers: {
          authorization: `Bearer ${token}`,
          accept: [
            'application/vnd.oci.image.index.v1+json',
            'application/vnd.docker.distribution.manifest.list.v2+json',
            'application/vnd.oci.image.manifest.v1+json',
            'application/vnd.docker.distribution.manifest.v2+json',
          ].join(', '),
          'user-agent': `BokyDo/${this.currentVersion}`,
        },
        timeoutMs: UPSTREAM_TIMEOUT_MS,
        maxResponseBytes: MAX_UPSTREAM_BYTES,
      },
    );

    if (manifestRes.status === 401 || manifestRes.status === 403 || manifestRes.status === 404) {
      manifestRes.cancel();
      return null;
    }
    if (manifestRes.status !== 200) {
      manifestRes.cancel();
      throw new Error(`upstream_ghcr_manifest_${manifestRes.status}`);
    }

    const rawDigest = headerValue(manifestRes.headers['docker-content-digest']);
    if (!rawDigest || !IMAGE_DIGEST_RE.test(rawDigest)) {
      manifestRes.cancel();
      return null;
    }

    const parsed = ociManifestSchema.safeParse(await manifestRes.json());
    if (!parsed.success) return null;
    const doc = parsed.data;

    let matchAnnotations: Record<string, string> | undefined;
    if (Array.isArray(doc.manifests)) {
      const match = doc.manifests.find(
        (m) =>
          m.platform?.os === 'linux' &&
          m.platform.architecture === ociArch &&
          m.mediaType !== 'application/vnd.oci.empty.v1+json' &&
          m.annotations?.['vnd.docker.reference.type'] !== 'attestation-manifest',
      );
      if (!match) return null;
      matchAnnotations = match.annotations ?? doc.annotations;
    } else if (doc.schemaVersion !== 2 || !doc.config?.digest) {
      return null;
    } else {
      matchAnnotations = doc.annotations;
    }

    const revision = matchAnnotations?.['org.opencontainers.image.revision'] ?? null;
    const createdAt = matchAnnotations?.['org.opencontainers.image.created'] ?? null;
    return {
      digest: rawDigest.toLowerCase(),
      revision: revision && revision.trim() ? revision.trim() : null,
      createdAt: createdAt && createdAt.trim() ? createdAt.trim() : null,
    };
  }

  async dismiss(
    digest: string | null,
    actor: { userId: string | null; ip: string | null },
  ): Promise<UpdateStatus> {
    this.state = {
      ...this.state,
      dismissedDigest: digest,
    };
    await this.persist(actor.userId);
    return this.status();
  }

  private async verifyUpdaterUrlAllowed(
    rawUrl: string,
    policy: OutboundPolicy,
  ): Promise<{ parsedUrl: URL }> {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw new UpdateError('updater_blocked', 'invalid_url');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new UpdateError('updater_blocked', 'invalid_url');
    }
    const bareHost = parsedUrl.hostname.replace(/^\[|\]$/g, '');
    if (isLoopbackHost(bareHost)) {
      throw new UpdateError('updater_blocked', 'blocked_address');
    }
    const literal = parseIp(bareHost);
    if (literal) {
      if (classifyIp(literal) === 'blocked' || !policy.allows(literal, bareHost)) {
        throw new UpdateError('updater_blocked', 'blocked_address');
      }
    } else if (this.deps.resolver) {
      const resolved = await this.deps.resolver(bareHost).catch(() => []);
      if (
        resolved.length === 0 ||
        resolved.some((entry) => {
          const ip = parseIp(entry.address);
          return !ip || !policy.allows(ip, bareHost);
        })
      ) {
        throw new UpdateError('updater_blocked', 'blocked_address');
      }
    }
    return { parsedUrl };
  }

  async applyUpdate(opts: {
    targetDigest: string;
    createBackup?: boolean;
    actorUserId: string;
    ip: string | null;
  }): Promise<UpdateStatus> {
    if (this.applyRunning || this.state.apply.state === 'applying') {
      throw new UpdateError('update_in_progress');
    }
    const ready = this.activeReadyUpdate(this.deps.settings.get('updates.channel'));
    if (!ready) {
      throw new UpdateError('no_ready_update');
    }
    if (ready.digest !== opts.targetDigest) {
      throw new UpdateError('update_target_changed');
    }

    const updater = this.resolveUpdater();
    if (!updater.url || !updater.token) {
      throw new UpdateError('updater_not_configured');
    }

    const updaterUrlObj = new URL(updater.url);
    const bareUpdaterHost = updaterUrlObj.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const allowlist = [...this.deps.settings.get('network.privateAllowlist'), bareUpdaterHost];
    const policy = allowlistPolicy(allowlist);
    await this.verifyUpdaterUrlAllowed(updater.url, policy);

    this.applyRunning = true;
    const startedAt = this.now().toISOString();
    let backupName: string | null = null;

    this.state = {
      ...this.state,
      apply: {
        state: 'applying',
        targetVersion: ready.version,
        targetImageRef: ready.imageRef,
        startedAt,
        finishedAt: null,
        backupName: null,
        errorCode: null,
      },
    };
    await this.persist(opts.actorUserId);

    try {
      const shouldBackup =
        opts.createBackup ?? this.deps.settings.get('updates.backupBeforeUpdate');
      const passphrase = this.deps.settings.getSecret('backups.passphrase');
      if (shouldBackup && passphrase) {
        const info = await this.deps.backups.create(passphrase, 'pre-restore');
        backupName = info.name;
      }

      const fetch = this.deps.updateFetch ?? createOutbound(policy, this.deps.resolver);
      const res = await fetch(updater.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${updater.token}`,
          'content-type': 'application/json',
          'user-agent': `BokyDo/${this.currentVersion}`,
        },
        body: JSON.stringify({
          imageRef: ready.imageRef,
          version: ready.version,
          tag: ready.tag,
          digest: ready.digest,
          architecture: ready.architecture,
          currentVersion: this.currentVersion,
        }),
        timeoutMs: UPDATER_TIMEOUT_MS,
        maxResponseBytes: MAX_UPSTREAM_BYTES,
      });
      res.cancel();

      if (res.status < 200 || res.status >= 300) {
        throw new UpdateError('updater_failed', `updater_http_${res.status}`);
      }

      this.state = {
        ...this.state,
        apply: {
          state: 'restarting',
          targetVersion: ready.version,
          targetImageRef: ready.imageRef,
          startedAt,
          finishedAt: null,
          backupName,
          errorCode: null,
        },
      };
      await this.persist(opts.actorUserId);

      await audit(this.deps.db, {
        action: 'updates.apply_requested',
        actorType: 'user',
        actorUserId: opts.actorUserId,
        ip: opts.ip,
        meta: {
          fromVersion: this.currentVersion,
          toVersion: ready.version,
          digest: ready.digest,
          ...(backupName ? { backupName } : {}),
        },
      });

      return this.status();
    } catch (err) {
      const reason =
        err instanceof UpdateError
          ? (err.reason ?? err.code)
          : err instanceof OutboundError
            ? err.reason
            : 'updater_failed';
      this.state = {
        ...this.state,
        apply: {
          state: 'failed',
          targetVersion: ready.version,
          targetImageRef: ready.imageRef,
          startedAt,
          finishedAt: this.now().toISOString(),
          backupName,
          errorCode: reason,
        },
      };
      await this.persist(opts.actorUserId);
      await audit(this.deps.db, {
        action: 'updates.apply_failed',
        actorType: 'user',
        actorUserId: opts.actorUserId,
        ip: opts.ip,
        meta: { toVersion: ready.version, reason },
      }).catch(() => undefined);

      if (err instanceof UpdateError) throw err;
      if (err instanceof OutboundError && err.reason === 'blocked_address') {
        throw new UpdateError('updater_blocked', err.reason);
      }
      throw new UpdateError('updater_failed', reason);
    } finally {
      this.applyRunning = false;
    }
  }
}

/** Background update checker: waits 60s after boot, then checks every 6 hours if autoCheck is on. */
export function scheduledUpdateCheck(deps: {
  settings: SettingsService;
  updates: UpdateService;
  log: FastifyBaseLogger;
}): (now: Date) => Promise<void> {
  let bootMs: number | null = null;
  let running = false;
  return async (now) => {
    const ms = now.getTime();
    if (bootMs === null) bootMs = ms;
    if (!deps.settings.get('updates.autoCheck') || running) return;
    if (ms - bootMs < STARTUP_GRACE_MS) return;
    if (ms - deps.updates.lastCheckedMs() < CHECK_INTERVAL_MS) return;
    running = true;
    void deps.updates
      .checkNow()
      .catch((err: unknown) => deps.log.warn({ err }, 'scheduled update check failed'))
      .finally(() => {
        running = false;
      });
  };
}
