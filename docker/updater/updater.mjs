import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const IMAGE_REF_RE = /^[a-z0-9./_-]+(?::[A-Za-z0-9._-]{1,128})?@sha256:[0-9a-f]{64}$/;
const CONTAINER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MAX_BODY_BYTES = 16 * 1024;
const HEALTH_WAIT_MS = 45_000;
const HEALTH_POLL_MS = 1_000;

function sha256(value) {
  return createHash('sha256').update(value).digest();
}

function tokensEqual(a, b) {
  return timingSafeEqual(sha256(a), sha256(b));
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error('body_too_large');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return JSON.parse(text);
}

function dockerRequest(socketPath, method, reqPath, body = undefined, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = payload
      ? {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        }
      : {};
    const req = http.request(
      {
        socketPath,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: raw });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('docker_timeout'));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function buildEndpointsConfig(networks) {
  const out = {};
  if (!networks || typeof networks !== 'object') return out;
  for (const [netName, netCfg] of Object.entries(networks)) {
    const aliases = Array.isArray(netCfg?.Aliases) ? netCfg.Aliases : undefined;
    out[netName] = aliases ? { Aliases: aliases } : {};
  }
  return out;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Create the least-privilege BokyDo updater HTTP server. It verifies Bearer auth, restricts images
 * to an exact pinned digest under `allowedImagePrefix`, and recreates only `containerName` via
 * the Docker Engine Unix socket with automatic rollback if startup or health fails.
 */
export function createUpdaterServer(opts) {
  const token = opts.token?.trim() ?? '';
  if (token.length < 16) {
    throw new Error('Updater token must be at least 16 characters');
  }
  const dockerSocket = opts.dockerSocket ?? '/var/run/docker.sock';
  const containerName = opts.containerName ?? 'bokydo-app-1';
  if (!CONTAINER_NAME_RE.test(containerName)) {
    throw new Error('Invalid target container name');
  }
  const allowedImagePrefix = (opts.allowedImagePrefix ?? 'ghcr.io/bokyapps/bokydo').toLowerCase();
  const healthWaitMs = opts.healthWaitMs ?? HEALTH_WAIT_MS;
  const healthPollMs = opts.healthPollMs ?? HEALTH_POLL_MS;
  let busy = false;

  async function waitForRunningOrHealthy(containerId) {
    const deadline = Date.now() + healthWaitMs;
    while (Date.now() < deadline) {
      const inspectRes = await dockerRequest(
        dockerSocket,
        'GET',
        `/containers/${encodeURIComponent(containerId)}/json`,
      );
      if (inspectRes.status === 200) {
        const info = JSON.parse(inspectRes.body);
        const state = info?.State;
        if (state?.Status === 'exited' || state?.Status === 'dead') {
          throw new Error('container_exited');
        }
        if (state?.Health) {
          if (state.Health.Status === 'healthy') return;
          if (state.Health.Status === 'unhealthy') throw new Error('container_unhealthy');
        } else if (state?.Running) {
          return;
        }
      }
      await delay(healthPollMs);
    }
    throw new Error('health_timeout');
  }

  async function applyContainerUpdate(imageRef) {
    const pullRes = await dockerRequest(
      dockerSocket,
      'POST',
      `/images/create?fromImage=${encodeURIComponent(imageRef)}`,
      undefined,
      300_000,
    );
    if (pullRes.status < 200 || pullRes.status >= 300) {
      throw new Error(`pull_failed_${pullRes.status}`);
    }

    const inspectRes = await dockerRequest(
      dockerSocket,
      'GET',
      `/containers/${encodeURIComponent(containerName)}/json`,
    );
    if (inspectRes.status !== 200) {
      throw new Error(`inspect_failed_${inspectRes.status}`);
    }
    const existing = JSON.parse(inspectRes.body);
    const oldId = String(existing?.Id ?? '');
    if (!oldId) throw new Error('missing_container_id');

    const rollbackName = `${containerName}-rollback-${Date.now()}`;
    const renameOld = await dockerRequest(
      dockerSocket,
      'POST',
      `/containers/${encodeURIComponent(oldId)}/rename?name=${encodeURIComponent(rollbackName)}`,
    );
    if (renameOld.status < 200 || renameOld.status >= 300) {
      throw new Error(`rename_failed_${renameOld.status}`);
    }

    let oldStopped = false;
    let newId = null;

    try {
      const stopRes = await dockerRequest(
        dockerSocket,
        'POST',
        `/containers/${encodeURIComponent(oldId)}/stop?t=15`,
      );
      if (stopRes.status >= 400 && stopRes.status !== 304) {
        throw new Error(`stop_failed_${stopRes.status}`);
      }
      oldStopped = true;

      const createBody = {
        ...existing.Config,
        Image: imageRef,
        HostConfig: existing.HostConfig ?? {},
        NetworkingConfig: {
          EndpointsConfig: buildEndpointsConfig(existing.NetworkSettings?.Networks),
        },
      };
      const createRes = await dockerRequest(
        dockerSocket,
        'POST',
        `/containers/create?name=${encodeURIComponent(containerName)}`,
        createBody,
      );
      if (createRes.status < 200 || createRes.status >= 300) {
        throw new Error(`create_failed_${createRes.status}`);
      }
      newId = JSON.parse(createRes.body)?.Id ?? null;
      if (!newId) throw new Error('create_missing_id');

      const startRes = await dockerRequest(
        dockerSocket,
        'POST',
        `/containers/${encodeURIComponent(newId)}/start`,
      );
      if (startRes.status < 200 || startRes.status >= 300) {
        throw new Error(`start_failed_${startRes.status}`);
      }

      await waitForRunningOrHealthy(newId);

      // New container is up and healthy; clean up the stopped rollback container best-effort.
      await dockerRequest(
        dockerSocket,
        'DELETE',
        `/containers/${encodeURIComponent(oldId)}?force=true`,
      ).catch(() => undefined);
    } catch (err) {
      if (newId) {
        await dockerRequest(
          dockerSocket,
          'DELETE',
          `/containers/${encodeURIComponent(newId)}?force=true`,
        ).catch(() => undefined);
      }
      await dockerRequest(
        dockerSocket,
        'POST',
        `/containers/${encodeURIComponent(oldId)}/rename?name=${encodeURIComponent(containerName)}`,
      ).catch(() => undefined);
      if (oldStopped) {
        await dockerRequest(
          dockerSocket,
          'POST',
          `/containers/${encodeURIComponent(oldId)}/start`,
        ).catch(() => undefined);
      }
      throw err;
    }
  }

  return http.createServer(async (req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && urlPath === '/healthz') {
      return sendJson(res, 200, { ok: true });
    }
    if (req.method !== 'POST' || urlPath !== '/v1/update') {
      return sendJson(res, 404, { error: 'not_found' });
    }

    const auth = req.headers.authorization ?? '';
    const presented = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : '';
    if (!presented || !tokensEqual(presented, token)) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }

    if (busy) {
      return sendJson(res, 409, { error: 'update_in_progress' });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      return sendJson(res, 400, { error: 'invalid_json' });
    }

    const imageRef = typeof body?.imageRef === 'string' ? body.imageRef.trim() : '';
    const digest = typeof body?.digest === 'string' ? body.digest.trim().toLowerCase() : '';
    if (!DIGEST_RE.test(digest) || !IMAGE_REF_RE.test(imageRef)) {
      return sendJson(res, 400, { error: 'invalid_target' });
    }
    const lowerRef = imageRef.toLowerCase();
    const prefixOk =
      lowerRef.startsWith(`${allowedImagePrefix}:`) ||
      lowerRef.startsWith(`${allowedImagePrefix}@`);
    if (!prefixOk || !lowerRef.endsWith(`@${digest}`)) {
      return sendJson(res, 400, { error: 'untrusted_image_ref' });
    }

    busy = true;
    try {
      await applyContainerUpdate(imageRef);
      return sendJson(res, 202, { ok: true, imageRef });
    } catch (err) {
      return sendJson(res, 502, {
        error: 'update_failed',
        reason: err instanceof Error ? err.message : 'unknown_error',
      });
    } finally {
      busy = false;
    }
  });
}

function readTokenFromEnv() {
  const inline = process.env.UPDATER_TOKEN?.trim();
  if (inline) return inline;
  const file = process.env.UPDATER_TOKEN_FILE?.trim();
  if (file) return readFileSync(file, 'utf8').trim();
  return '';
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const port = Number(process.env.UPDATER_PORT ?? 9090);
  const host = process.env.UPDATER_HOST ?? '0.0.0.0';
  const server = createUpdaterServer({
    token: readTokenFromEnv(),
    dockerSocket: process.env.DOCKER_SOCKET ?? '/var/run/docker.sock',
    containerName: process.env.BOKYDO_APP_CONTAINER ?? 'bokydo-app-1',
    allowedImagePrefix: process.env.ALLOWED_IMAGE_PREFIX ?? 'ghcr.io/bokyapps/bokydo',
  });
  server.listen(port, host, () => {
    console.log(`BokyDo updater listening on http://${host}:${port}`);
  });
}
