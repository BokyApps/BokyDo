import type http from 'node:http';

export interface UpdaterServerOptions {
  token: string;
  dockerSocket?: string;
  containerName?: string;
  allowedImagePrefix?: string;
  healthWaitMs?: number;
  healthPollMs?: number;
}

export function createUpdaterServer(opts: UpdaterServerOptions): http.Server;
