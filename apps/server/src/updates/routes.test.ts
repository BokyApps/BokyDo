import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { auditLog, sessions } from '../db/schema.js';
import type { OutboundFetch, OutboundRequest, OutboundResponse } from '../net/outbound.js';
import { Client, createUser, testApp, type TestApp } from '../test/app.js';
import { TEST_DATABASE_URL } from '../test/db.js';
import { scheduledUpdateCheck, UpdateService } from './service.js';

const PASSWORD = 'violin-pancake-orbit-meadow';
const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;

function mockOutboundResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): OutboundResponse {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    headers,
    body: (async function* () {
      yield Buffer.from(raw, 'utf8');
    })(),
    text: async () => raw,
    json: async () => (raw ? JSON.parse(raw) : null),
    cancel: () => undefined,
  };
}

let t: TestApp | null = null;

afterEach(async () => {
  await t?.close();
  t = null;
});

async function setupAdminApp(opts: Parameters<typeof testApp>[0] = {}) {
  t = await testApp(opts);
  await t.app.services.settings.update(
    { 'instance.publicUrl': 'http://bokydo.test' },
    { userId: null, ip: null },
  );
  await t.app.services.settings.markSetupComplete({ userId: null, ip: null });
  const adminId = await createUser(t.db, { username: 'root', password: PASSWORD, isAdmin: true });
  const admin = new Client(t.app);
  await admin.login('root', PASSWORD);
  return { app: t, admin, adminId };
}

describe.skipIf(!TEST_DATABASE_URL)('admin updates API', () => {
  it('ignores draft, prerelease, equal versions, missing GHCR manifests, and missing architecture', async () => {
    let scenario: 'draft' | 'prerelease' | 'equal' | 'ghcr404' | 'wrong_arch' = 'draft';
    const updateFetch: OutboundFetch = async (url) => {
      if (url.startsWith('https://api.github.com/')) {
        if (scenario === 'draft') {
          return mockOutboundResponse(200, { tag_name: 'v0.2.0', draft: true, prerelease: false });
        }
        if (scenario === 'prerelease') {
          return mockOutboundResponse(200, { tag_name: 'v0.2.0', draft: false, prerelease: true });
        }
        if (scenario === 'equal') {
          return mockOutboundResponse(200, { tag_name: 'v0.1.0', draft: false, prerelease: false });
        }
        return mockOutboundResponse(200, {
          tag_name: 'v0.2.0',
          draft: false,
          prerelease: false,
          html_url: 'https://github.com/BokyApps/BokyDo/releases/tag/v0.2.0',
          body: 'Release notes',
        });
      }
      if (url.startsWith('https://ghcr.io/token')) {
        return mockOutboundResponse(200, { token: 'pull-tok' });
      }
      if (scenario === 'ghcr404') {
        return mockOutboundResponse(404, { errors: [{ code: 'MANIFEST_UNKNOWN' }] });
      }
      return mockOutboundResponse(
        200,
        {
          schemaVersion: 2,
          manifests: [
            {
              digest: DIGEST_A,
              mediaType: 'application/vnd.oci.image.manifest.v1+json',
              platform: { os: 'linux', architecture: 'arm64' },
            },
          ],
        },
        { 'docker-content-digest': DIGEST_A },
      );
    };

    const { admin } = await setupAdminApp({
      updateFetch,
      updateConfig: { currentVersion: '0.1.0', architecture: 'x64' },
    });

    for (const s of ['draft', 'prerelease', 'equal', 'ghcr404', 'wrong_arch'] as const) {
      scenario = s;
      const res = await admin.post('/api/v1/admin/updates/check');
      expect(res.statusCode, s).toBe(200);
      const data = res.json();
      expect(data.updateAvailable, s).toBe(false);
      expect(data.readyUpdate, s).toBeNull();
      expect(data.lastCheckError, s).toBeNull();
    }
  });

  it('notifies only when both release and matching-arch GHCR manifest exist, supports dismiss, and supports edge channel', async () => {
    const updateFetch: OutboundFetch = async (url) => {
      if (url.startsWith('https://api.github.com/')) {
        return mockOutboundResponse(200, {
          tag_name: 'v0.2.0',
          draft: false,
          prerelease: false,
          published_at: '2026-12-05T12:00:00Z',
          html_url: 'https://github.com/BokyApps/BokyDo/releases/tag/v0.2.0',
          body: 'Changelog line 1',
        });
      }
      if (url.startsWith('https://ghcr.io/token')) {
        return mockOutboundResponse(200, { token: 'pull-tok' });
      }
      if (url.endsWith('/manifests/v0.2.0')) {
        return mockOutboundResponse(
          200,
          {
            schemaVersion: 2,
            manifests: [
              {
                digest: DIGEST_B,
                mediaType: 'application/vnd.oci.image.manifest.v1+json',
                platform: { os: 'linux', architecture: 'amd64' },
              },
            ],
          },
          { 'docker-content-digest': DIGEST_A },
        );
      }
      if (url.endsWith('/manifests/main')) {
        return mockOutboundResponse(
          200,
          {
            schemaVersion: 2,
            manifests: [
              {
                digest: DIGEST_B,
                mediaType: 'application/vnd.oci.image.manifest.v1+json',
                annotations: { 'org.opencontainers.image.revision': 'deadbeef1234' },
                platform: { os: 'linux', architecture: 'amd64' },
              },
            ],
          },
          { 'docker-content-digest': DIGEST_B },
        );
      }
      return mockOutboundResponse(404, {});
    };

    const { admin } = await setupAdminApp({
      updateFetch,
      updateConfig: {
        currentVersion: '0.1.0',
        currentRevision: 'oldrev000000',
        architecture: 'x64',
      },
    });

    const stableRes = await admin.post('/api/v1/admin/updates/check');
    expect(stableRes.statusCode).toBe(200);
    const stable = stableRes.json();
    expect(stable.updateAvailable).toBe(true);
    expect(stable.readyUpdate).toMatchObject({
      version: '0.2.0',
      tag: 'v0.2.0',
      digest: DIGEST_A,
      imageRef: `ghcr.io/bokyapps/bokydo:v0.2.0@${DIGEST_A}`,
      architecture: 'linux/amd64',
    });

    const dismissRes = await admin.post('/api/v1/admin/updates/dismiss', { digest: DIGEST_A });
    expect(dismissRes.statusCode).toBe(200);
    expect(dismissRes.json().dismissedDigest).toBe(DIGEST_A);

    // Switch channel to edge without needing sudo mode.
    const patchRes = await admin.patch('/api/v1/admin/settings', { 'updates.channel': 'edge' });
    expect(patchRes.statusCode).toBe(200);

    const edgeRes = await admin.post('/api/v1/admin/updates/check');
    expect(edgeRes.statusCode).toBe(200);
    expect(edgeRes.json().readyUpdate).toMatchObject({
      version: 'main-deadbee',
      tag: 'main',
      digest: DIGEST_B,
      imageRef: `ghcr.io/bokyapps/bokydo:main@${DIGEST_B}`,
    });
  });

  it('enforces sudo auth, SSRF blocks, digest match, creates pre-update backup, dispatches updater, and reconciles after reboot', async () => {
    const updaterCalls: { url: string; init: OutboundRequest }[] = [];
    const updateFetch: OutboundFetch = async (url, init = {}) => {
      if (url.startsWith('https://api.github.com/')) {
        return mockOutboundResponse(200, {
          tag_name: 'v0.2.0',
          draft: false,
          prerelease: false,
          html_url: 'https://github.com/BokyApps/BokyDo/releases/tag/v0.2.0',
        });
      }
      if (url.startsWith('https://ghcr.io/token')) {
        return mockOutboundResponse(200, { token: 'pull-tok' });
      }
      if (url.endsWith('/manifests/v0.2.0')) {
        return mockOutboundResponse(
          200,
          {
            schemaVersion: 2,
            manifests: [
              {
                digest: DIGEST_A,
                mediaType: 'application/vnd.oci.image.manifest.v1+json',
                platform: { os: 'linux', architecture: 'amd64' },
              },
            ],
          },
          { 'docker-content-digest': DIGEST_A },
        );
      }
      updaterCalls.push({ url, init });
      return mockOutboundResponse(202, { ok: true });
    };

    const { app, admin } = await setupAdminApp({
      updateFetch,
      updateConfig: { currentVersion: '0.1.0', architecture: 'x64' },
    });

    await admin.post('/api/v1/admin/updates/check');

    // No updater configured -> 409 updater_not_configured.
    const unconf = await admin.post('/api/v1/admin/updates/apply', { targetDigest: DIGEST_A });
    expect(unconf.statusCode).toBe(409);
    expect(unconf.json().message).toBe('updater_not_configured');

    // Expire reauth timestamp -> configuring updaterUrl/token and apply both require sudo mode.
    await app.db.db.update(sessions).set({ reauthenticatedAt: new Date(Date.now() - 20 * 60_000) });

    const stalePatch = await admin.patch('/api/v1/admin/settings', {
      'updates.updaterUrl': 'http://updater:9090/v1/update',
    });
    expect(stalePatch.statusCode).toBe(403);
    expect(stalePatch.json().error).toBe('reauth_required');

    const staleApply = await admin.post('/api/v1/admin/updates/apply', { targetDigest: DIGEST_A });
    expect(staleApply.statusCode).toBe(403);

    // Re-authenticate cleanly.
    expect((await admin.post('/api/v1/auth/reauth', { password: PASSWORD })).statusCode).toBe(204);

    // Save backup passphrase + SSRF loopback URL -> apply must reject loopback/metadata!
    await admin.patch('/api/v1/admin/settings', {
      'backups.passphrase': 'correct-horse-battery-staple-99',
      'updates.updaterUrl': 'http://127.0.0.1:9090/v1/update',
      'updates.updaterToken': 'super-secret-updater-token-value',
    });
    const ssrfRes = await admin.post('/api/v1/admin/updates/apply', { targetDigest: DIGEST_A });
    expect(ssrfRes.statusCode).toBe(400);
    expect(ssrfRes.json().error).toBe('updater_blocked');
    expect(updaterCalls).toHaveLength(0);

    await admin.patch('/api/v1/admin/settings', {
      'updates.updaterUrl': 'http://[::ffff:169.254.169.254]/v1/update',
    });
    const metaSsrfRes = await admin.post('/api/v1/admin/updates/apply', { targetDigest: DIGEST_A });
    expect(metaSsrfRes.statusCode).toBe(400);
    expect(updaterCalls).toHaveLength(0);

    // Configure private service hostname updater.
    const cfgRes = await admin.patch('/api/v1/admin/settings', {
      'updates.updaterUrl': 'http://updater:9090/v1/update',
    });
    expect(cfgRes.statusCode).toBe(200);
    expect(cfgRes.json().settings['updates.updaterToken']).toEqual({ isSet: true });

    // Digest mismatch -> 409.
    const mismatchRes = await admin.post('/api/v1/admin/updates/apply', {
      targetDigest: DIGEST_B,
    });
    expect(mismatchRes.statusCode).toBe(409);
    expect(mismatchRes.json().message).toBe('update_target_changed');

    // Happy path: creates pre-restore backup, calls updater POST with Bearer auth + imageRef, audits.
    const applyRes = await admin.post('/api/v1/admin/updates/apply', { targetDigest: DIGEST_A });
    expect(applyRes.statusCode).toBe(202);
    const applyJson = applyRes.json();
    expect(applyJson.apply.state).toBe('restarting');
    expect(applyJson.apply.backupName).toMatch(/^pre-restore-/);
    expect(updaterCalls).toHaveLength(1);
    expect(updaterCalls[0]?.url).toBe('http://updater:9090/v1/update');
    expect(updaterCalls[0]?.init.headers?.authorization).toBe(
      'Bearer super-secret-updater-token-value',
    );
    expect(JSON.parse(String(updaterCalls[0]?.init.body))).toMatchObject({
      imageRef: `ghcr.io/bokyapps/bokydo:v0.2.0@${DIGEST_A}`,
      version: '0.2.0',
      tag: 'v0.2.0',
      digest: DIGEST_A,
    });

    const auditRows = await app.db.db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.action, 'updates.apply_requested'));
    expect(auditRows).toHaveLength(1);

    // Simulate container restart on the new version: UpdateService.load reconciles apply -> succeeded.
    const rebooted = await UpdateService.load({
      db: app.db.db,
      settings: app.app.services.settings,
      backups: app.app.services.backups,
      config: { currentVersion: '0.2.0', architecture: 'x64' },
    });
    const postBoot = rebooted.status();
    expect(postBoot.updateAvailable).toBe(false);
    expect(postBoot.readyUpdate).toBeNull();
    expect(postBoot.apply.state).toBe('succeeded');
  });

  it('respects 60s startup grace period and updates.autoCheck flag in background job', async () => {
    const checkCalls: string[] = [];
    const updateFetch: OutboundFetch = async (url) => {
      checkCalls.push(url);
      return mockOutboundResponse(404, {});
    };
    const { app } = await setupAdminApp({ updateFetch });
    const step = scheduledUpdateCheck({
      settings: app.app.services.settings,
      updates: app.app.services.updates,
      log: app.app.log,
    });

    const t0 = Date.parse('2026-12-06T00:00:00Z');
    await step(new Date(t0));
    await step(new Date(t0 + 30_000));
    expect(checkCalls).toHaveLength(0);

    await app.app.services.settings.update(
      { 'updates.autoCheck': false },
      { userId: null, ip: null },
    );
    await step(new Date(t0 + 120_000));
    await vi.waitFor(() => expect(checkCalls).toHaveLength(0));

    await app.app.services.settings.update(
      { 'updates.autoCheck': true },
      { userId: null, ip: null },
    );
    await step(new Date(t0 + 120_000));
    await vi.waitFor(() => expect(checkCalls).toHaveLength(1));
  });

  it('rate-limits repeated update apply requests with 429 and Retry-After', async () => {
    const updateFetch: OutboundFetch = async (url) => {
      if (url.startsWith('https://api.github.com/')) {
        return mockOutboundResponse(200, {
          tag_name: 'v0.2.0',
          draft: false,
          prerelease: false,
          html_url: 'https://github.com/BokyApps/BokyDo/releases/tag/v0.2.0',
        });
      }
      if (url.startsWith('https://ghcr.io/token')) {
        return mockOutboundResponse(200, { token: 'pull-tok' });
      }
      return mockOutboundResponse(
        200,
        {
          schemaVersion: 2,
          manifests: [
            {
              digest: DIGEST_A,
              mediaType: 'application/vnd.oci.image.manifest.v1+json',
              platform: { os: 'linux', architecture: 'amd64' },
            },
          ],
        },
        { 'docker-content-digest': DIGEST_A },
      );
    };

    const { admin } = await setupAdminApp({
      updateFetch,
      updateConfig: { currentVersion: '0.1.0', architecture: 'x64' },
    });

    expect((await admin.post('/api/v1/admin/updates/check')).statusCode).toBe(200);

    for (let i = 0; i < 10; i++) {
      const res = await admin.post('/api/v1/admin/updates/apply', { targetDigest: DIGEST_A });
      expect(res.statusCode, `attempt ${i + 1}`).toBe(409);
    }

    const limited = await admin.post('/api/v1/admin/updates/apply', { targetDigest: DIGEST_A });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: 'too_many_requests' });
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });
});
