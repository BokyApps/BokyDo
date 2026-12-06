import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createUpdaterServer } from '../../../../docker/updater/updater.mjs';

const DIGEST = `sha256:${'c'.repeat(64)}`;
const TOKEN = 'updater-test-secret-token-123456';

const tempDirs: string[] = [];
const closeables: http.Server[] = [];

afterEach(async () => {
  while (closeables.length > 0) {
    const s = closeables.pop();
    if (s) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function startMockDocker(opts: { failStart?: boolean } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bokydo-updater-test-'));
  tempDirs.push(dir);
  const socketPath = path.join(dir, 'docker.sock');
  const calls: string[] = [];

  const docker = http.createServer((req, res) => {
    const u = req.url ?? '/';
    calls.push(`${req.method} ${u}`);

    if (req.method === 'POST' && u.startsWith('/images/create')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"Downloaded newer image"}');
      return;
    }
    if (req.method === 'GET' && u === '/containers/bokydo-app-1/json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          Id: 'old-container-id',
          Config: { Env: ['NODE_ENV=production'], Labels: { app: 'bokydo' } },
          HostConfig: { ReadonlyRootfs: true },
          NetworkSettings: { Networks: { bokydo_internal: { Aliases: ['app'] } } },
        }),
      );
      return;
    }
    if (req.method === 'POST' && u.includes('/rename')) {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'POST' && u.includes('/stop')) {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'POST' && u.startsWith('/containers/create')) {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Id: 'new-container-id' }));
      return;
    }
    if (req.method === 'POST' && u === '/containers/new-container-id/start') {
      res.writeHead(opts.failStart ? 500 : 204);
      res.end();
      return;
    }
    if (req.method === 'POST' && u === '/containers/old-container-id/start') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'GET' && u === '/containers/new-container-id/json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ State: { Running: true, Health: { Status: 'healthy' } } }));
      return;
    }
    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => docker.listen(socketPath, () => resolve()));
  closeables.push(docker);
  return { socketPath, calls };
}

async function startUpdater(socketPath: string) {
  const server = createUpdaterServer({
    token: TOKEN,
    dockerSocket: socketPath,
    containerName: 'bokydo-app-1',
    allowedImagePrefix: 'ghcr.io/bokyapps/bokydo',
    healthWaitMs: 2_000,
    healthPollMs: 20,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  closeables.push(server);
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

describe('docker/updater/updater.mjs', () => {
  it('enforces Bearer token, pinned digest, and allowed image prefix', async () => {
    const { socketPath, calls } = await startMockDocker();
    const baseUrl = await startUpdater(socketPath);

    const noAuth = await fetch(`${baseUrl}/v1/update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        imageRef: `ghcr.io/bokyapps/bokydo:v0.2.0@${DIGEST}`,
        digest: DIGEST,
      }),
    });
    expect(noAuth.status).toBe(401);

    const untrustedRepo = await fetch(`${baseUrl}/v1/update`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ imageRef: `docker.io/evil/bokydo:v0.2.0@${DIGEST}`, digest: DIGEST }),
    });
    expect(untrustedRepo.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it('pulls pinned digest, recreates container preserving networks, checks health, and removes old container', async () => {
    const { socketPath, calls } = await startMockDocker();
    const baseUrl = await startUpdater(socketPath);

    const res = await fetch(`${baseUrl}/v1/update`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        imageRef: `ghcr.io/bokyapps/bokydo:v0.2.0@${DIGEST}`,
        digest: DIGEST,
      }),
    });
    expect(res.status).toBe(202);
    expect(calls.some((c) => c.startsWith('POST /images/create?fromImage='))).toBe(true);
    expect(calls).toContain('POST /containers/create?name=bokydo-app-1');
    expect(calls).toContain('POST /containers/new-container-id/start');
    expect(calls).toContain('DELETE /containers/old-container-id?force=true');
  });

  it('rolls back and restarts the original container if the new container fails to start', async () => {
    const { socketPath, calls } = await startMockDocker({ failStart: true });
    const baseUrl = await startUpdater(socketPath);

    const res = await fetch(`${baseUrl}/v1/update`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        imageRef: `ghcr.io/bokyapps/bokydo:v0.2.0@${DIGEST}`,
        digest: DIGEST,
      }),
    });
    expect(res.status).toBe(502);
    expect(calls).toContain('DELETE /containers/new-container-id?force=true');
    expect(calls).toContain('POST /containers/old-container-id/rename?name=bokydo-app-1');
    expect(calls).toContain('POST /containers/old-container-id/start');
  });
});
