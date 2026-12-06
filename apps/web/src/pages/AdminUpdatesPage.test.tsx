// @vitest-environment happy-dom
import type { PublicSettings, UpdateStatus } from '@bokydo/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminUpdateBanner } from '../components/AdminUpdateBanner.js';
import { AdminUpdatesPage } from './AdminUpdatesPage.js';

const DIGEST_A = `sha256:${'a'.repeat(64)}`;

let mockIsAdmin = true;
let mockStatus: UpdateStatus;
const mockSettings: PublicSettings = {
  'instance.name': 'BokyDo',
  'instance.publicUrl': 'https://tasks.example.com',
  'instance.trustedProxyHops': 0,
  'instance.defaultTimezone': 'UTC',
  'instance.weekStart': 'monday',
  'attachments.maxSizeMb': 25,
  'access.registrationMode': 'invite',
  'security.passwordMinLength': 12,
  'security.breachedPasswordCheck': false,
  'security.mfaEnforcement': 'off',
  'security.sessionIdleDays': 30,
  'security.sessionMaxDays': 90,
  'security.newLoginAlerts': true,
  'email.smtpHost': null,
  'email.smtpPort': 587,
  'email.smtpSecurity': 'starttls',
  'email.smtpUsername': null,
  'email.smtpPassword': { isSet: false },
  'email.fromAddress': null,
  'email.fromName': 'BokyDo',
  'api.enabled': true,
  'api.dynamicClientRegistration': true,
  'android.certFingerprints': [],
  'api.mcpEnabled': true,
  'api.mcpAuthMode': 'both',
  'api.webhooksEnabled': true,
  'backups.schedule': 'off',
  'backups.hour': 3,
  'backups.retention': 7,
  'backups.passphrase': { isSet: true },
  'network.privateAllowlist': [],
  'push.allowedHosts': [],
  'updates.autoCheck': true,
  'updates.channel': 'stable',
  'updates.updaterUrl': null,
  'updates.updaterToken': { isSet: false },
  'updates.backupBeforeUpdate': true,
};

const apiMock = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: Record<string, unknown>) => {
      let text = typeof opts?.defaultValue === 'string' ? opts.defaultValue : _key;
      if (opts) {
        for (const [k, v] of Object.entries(opts)) {
          if (k !== 'defaultValue') {
            text = text.replaceAll(`{{${k}}}`, String(v));
          }
        }
      }
      return text;
    },
  }),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, className }: { children: ReactNode; to: string; className?: string }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
}));

vi.mock('../lib/sync.js', () => ({
  useSyncState: () => ({
    user: { id: 'u1', username: 'root', isAdmin: mockIsAdmin },
  }),
}));

vi.mock('../lib/reauth.js', () => ({
  useSensitive:
    () =>
    async <T,>(fn: () => Promise<T>) =>
      fn(),
}));

vi.mock('../lib/api.js', () => ({
  ApiError: class extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      readonly body: { message?: string } | null = null,
    ) {
      super(code);
    }
  },
  api: (...args: unknown[]) => apiMock(...args),
}));

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mockIsAdmin = true;
  mockStatus = {
    currentVersion: '0.1.0',
    currentRevision: 'abc1234',
    architecture: 'amd64',
    channel: 'stable',
    autoCheck: true,
    repository: 'BokyApps/BokyDo',
    canApply: false,
    updaterSource: 'none',
    lastCheckedAt: '2026-12-06T00:00:00.000Z',
    lastCheckError: null,
    updateAvailable: false,
    readyUpdate: null,
    dismissedDigest: null,
    apply: {
      state: 'idle',
      targetVersion: null,
      targetImageRef: null,
      startedAt: null,
      finishedAt: null,
      backupName: null,
      errorCode: null,
    },
  };
  apiMock.mockReset();
  apiMock.mockImplementation(async (method: string, url: string, body?: unknown) => {
    if (method === 'GET' && url === '/api/v1/admin/updates') return mockStatus;
    if (method === 'GET' && url === '/api/v1/admin/settings') return mockSettings;
    if (method === 'POST' && url === '/api/v1/admin/updates/check') return mockStatus;
    if (method === 'POST' && url === '/api/v1/admin/updates/dismiss') {
      mockStatus = {
        ...mockStatus,
        dismissedDigest: (body as { digest: string | null }).digest,
      };
      return mockStatus;
    }
    if (method === 'POST' && url === '/api/v1/admin/updates/apply') {
      mockStatus = {
        ...mockStatus,
        apply: {
          ...mockStatus.apply,
          state: 'restarting',
          targetVersion: mockStatus.readyUpdate?.version ?? null,
        },
      };
      return mockStatus;
    }
    return {};
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  queryClient.clear();
});

async function flushUi() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

describe('AdminUpdateBanner and AdminUpdatesPage', () => {
  it('hides banner for non-admins and shows/dismisses ready update only for admins', async () => {
    mockStatus.updateAvailable = true;
    mockStatus.readyUpdate = {
      version: '0.2.0',
      tag: 'v0.2.0',
      image: 'ghcr.io/bokyapps/bokydo',
      digest: DIGEST_A,
      imageRef: `ghcr.io/bokyapps/bokydo:v0.2.0@${DIGEST_A}`,
      architecture: 'linux/amd64',
      publishedAt: '2026-12-06T00:00:00Z',
      releaseUrl: 'https://github.com/BokyApps/BokyDo/releases/tag/v0.2.0',
      releaseNotes: 'Ready release',
    };

    mockIsAdmin = false;
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AdminUpdateBanner />
        </QueryClientProvider>,
      );
    });
    await flushUi();
    expect(container.textContent).toBe('');

    mockIsAdmin = true;
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AdminUpdateBanner />
        </QueryClientProvider>,
      );
    });
    await flushUi();
    expect(container.textContent).toContain('BokyDo 0.2.0 (linux/amd64) is ready to pull.');

    const dismissBtn = container.querySelector('button');
    await act(async () => {
      dismissBtn?.click();
    });
    await flushUi();
    expect(container.textContent).toBe('');
  });

  it('renders copyable CLI fallback when updater is unset and Pull & update now when configured', async () => {
    mockStatus.updateAvailable = true;
    mockStatus.canApply = false;
    mockStatus.readyUpdate = {
      version: '0.2.0',
      tag: 'v0.2.0',
      image: 'ghcr.io/bokyapps/bokydo',
      digest: DIGEST_A,
      imageRef: `ghcr.io/bokyapps/bokydo:v0.2.0@${DIGEST_A}`,
      architecture: 'linux/amd64',
      publishedAt: '2026-12-06T00:00:00Z',
      releaseUrl: 'https://github.com/BokyApps/BokyDo/releases/tag/v0.2.0',
      releaseNotes: 'Notes',
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <AdminUpdatesPage embedded />
        </QueryClientProvider>,
      );
    });
    await flushUi();
    expect(container.textContent).toContain(
      `docker pull ghcr.io/bokyapps/bokydo:v0.2.0@${DIGEST_A}`,
    );

    mockStatus = { ...mockStatus, canApply: true, updaterSource: 'settings' };
    queryClient.setQueryData(['admin', 'updates'], mockStatus);
    await flushUi();
    expect(container.textContent).toContain('Pull & update now');
  });
});
