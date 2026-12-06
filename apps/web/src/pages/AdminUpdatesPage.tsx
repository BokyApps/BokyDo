import type { PublicSettings, SettingsPatch, UpdateStatus, UpdateTarget } from '@bokydo/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Button, Card, Checkbox, Dialog, SelectField, TextField } from '../components/ui.js';
import { api } from '../lib/api.js';
import { errorMessage } from '../lib/messages.js';
import { adminSettingsQuery, adminUpdatesQuery } from '../lib/queries.js';
import { useSensitive } from '../lib/reauth.js';

export function AdminUpdatesPage({ embedded = false }: { embedded?: boolean }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data: status, isPending } = useQuery(adminUpdatesQuery);
  const { data: settings } = useQuery(adminSettingsQuery);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const checkNow = useMutation({
    mutationFn: () => api<UpdateStatus>('POST', '/api/v1/admin/updates/check'),
    onSuccess: (next) => {
      queryClient.setQueryData(adminUpdatesQuery.queryKey, next);
    },
  });

  const isRestarting = status?.apply.state === 'restarting';
  useEffect(() => {
    if (!isRestarting) return;
    let active = true;
    const targetVersion = status?.apply.targetVersion ?? null;
    const poll = async () => {
      try {
        const res = await fetch('/api/v1/instance', { credentials: 'same-origin' });
        if (!active || !res.ok) return;
        const info = (await res.json()) as { version?: string };
        if (targetVersion && info.version === targetVersion) {
          location.reload();
        }
      } catch {
        // Server is restarting; keep polling cleanly.
      }
    };
    const timer = window.setInterval(() => void poll(), 2500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [isRestarting, status?.apply.targetVersion]);

  if (isPending || !status || !settings) {
    return (
      <div className={`mx-auto max-w-2xl space-y-6 ${embedded ? '' : 'px-4 py-8'}`}>
        {!embedded && (
          <h1 className="text-2xl font-semibold">
            {t('admin.updates.title', { defaultValue: 'Server updates' })}
          </h1>
        )}
        <p className="text-sm text-muted">
          {t('admin.updates.loading', { defaultValue: 'Checking update status…' })}
        </p>
      </div>
    );
  }

  const ready = status.updateAvailable ? status.readyUpdate : null;
  const pullCommand = ready ? `docker pull ${ready.imageRef} && docker compose up -d` : null;

  const copyCommand = async () => {
    if (!pullCommand || !navigator.clipboard?.writeText) return;
    await navigator.clipboard.writeText(pullCommand).catch(() => undefined);
    setCopiedCmd(true);
    window.setTimeout(() => setCopiedCmd(false), 2000);
  };

  return (
    <div className={`mx-auto max-w-2xl space-y-6 ${embedded ? '' : 'px-4 py-8'}`}>
      {!embedded && (
        <h1 className="text-2xl font-semibold">
          {t('admin.updates.title', { defaultValue: 'Server updates' })}
        </h1>
      )}

      <Card className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">
              {t('admin.updates.statusTitle', { defaultValue: 'Version & release status' })}
            </h2>
            <p className="mt-1 text-sm text-muted">
              {t('admin.updates.currentSummary', {
                defaultValue: 'Running {{version}} on {{arch}} ({{channel}} channel)',
                version: status.currentVersion,
                arch: status.architecture,
                channel: status.channel,
              })}
            </p>
            {status.currentRevision && (
              <p className="mt-0.5 font-mono text-xs text-muted">
                {t('admin.updates.revision', {
                  defaultValue: 'Revision: {{rev}}',
                  rev: status.currentRevision.slice(0, 12),
                })}
              </p>
            )}
            <p className="mt-1 text-xs text-muted">
              {status.lastCheckedAt
                ? t('admin.updates.lastChecked', {
                    defaultValue: 'Last checked: {{time}}',
                    time: new Date(status.lastCheckedAt).toLocaleString(),
                  })
                : t('admin.updates.neverChecked', { defaultValue: 'Not checked yet' })}
            </p>
          </div>
          <Button variant="secondary" busy={checkNow.isPending} onClick={() => checkNow.mutate()}>
            {t('admin.updates.checkNow', { defaultValue: 'Check for updates' })}
          </Button>
        </div>

        {checkNow.isError && <Alert>{errorMessage(checkNow.error)}</Alert>}
        {status.lastCheckError && (
          <Alert tone="warning">
            {t('admin.updates.checkError', {
              defaultValue: 'The last check could not reach upstream ({{code}}).',
              code: status.lastCheckError,
            })}
          </Alert>
        )}

        {status.apply.state === 'restarting' && (
          <Alert tone="info">
            {t('admin.updates.restarting', {
              defaultValue:
                'Update sent to updater agent for {{version}}. Waiting for BokyDo to restart…',
              version: status.apply.targetVersion ?? '',
            })}
          </Alert>
        )}

        {status.apply.state === 'succeeded' && !ready && (
          <Alert tone="success">
            {t('admin.updates.succeeded', {
              defaultValue: 'Updated successfully to {{version}}.',
              version: status.apply.targetVersion ?? status.currentVersion,
            })}
          </Alert>
        )}

        {status.apply.state === 'failed' && status.apply.errorCode && (
          <Alert tone="error">
            {t('admin.updates.lastApplyFailed', {
              defaultValue: 'Previous update attempt failed ({{code}}).',
              code: status.apply.errorCode,
            })}
          </Alert>
        )}

        {!ready ? (
          <Alert tone="success">
            {t('admin.updates.upToDate', {
              defaultValue:
                'BokyDo is up to date. Notifications appear only once an image for {{arch}} is published and ready to pull.',
              arch: status.architecture,
            })}
          </Alert>
        ) : (
          <div className="space-y-3 rounded-xl border border-line bg-surface-alt p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-sm font-semibold">
                  {t('admin.updates.readyHeading', {
                    defaultValue: 'Ready to pull: {{version}}',
                    version: ready.version,
                  })}
                </p>
                <p className="font-mono text-xs text-muted">{ready.imageRef}</p>
              </div>
              {ready.releaseUrl?.startsWith('https://') && (
                <a
                  href={ready.releaseUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs font-medium text-accent underline underline-offset-2"
                >
                  {t('admin.updates.releaseLink', { defaultValue: 'Release notes' })}
                </a>
              )}
            </div>

            {ready.releaseNotes && (
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-surface p-3 text-xs text-fg">
                {ready.releaseNotes}
              </pre>
            )}

            {status.canApply ? (
              <div className="flex flex-wrap items-center gap-3 pt-1">
                <Button
                  disabled={
                    status.apply.state === 'restarting' || status.apply.state === 'applying'
                  }
                  onClick={() => setConfirmOpen(true)}
                >
                  {t('admin.updates.applyButton', { defaultValue: 'Pull & update now' })}
                </Button>
                <span className="text-xs text-muted">
                  {t('admin.updates.applyHint', {
                    defaultValue:
                      'Pulls the verified digest and restarts the server automatically.',
                  })}
                </span>
              </div>
            ) : (
              pullCommand && (
                <div className="space-y-2 pt-1">
                  <p className="text-xs text-muted">
                    {t('admin.updates.manualHint', {
                      defaultValue:
                        'One-click updates need an external updater configured below. You can pull this verified image from your host shell:',
                    })}
                  </p>
                  <div className="flex items-center gap-2">
                    <code className="block flex-1 overflow-x-auto rounded-lg border border-line bg-surface p-2 text-xs select-all">
                      {pullCommand}
                    </code>
                    <Button variant="secondary" onClick={() => void copyCommand()}>
                      {copiedCmd
                        ? t('common.copied', { defaultValue: 'Copied' })
                        : t('common.copy', { defaultValue: 'Copy' })}
                    </Button>
                  </div>
                </div>
              )
            )}
          </div>
        )}
      </Card>

      <Card>
        <h2 className="mb-4 text-base font-semibold">
          {t('admin.updates.preferencesTitle', { defaultValue: 'Update preferences' })}
        </h2>
        <PreferencesForm
          key={`${String(settings['updates.autoCheck'])}-${settings['updates.channel']}-${String(settings['updates.backupBeforeUpdate'])}`}
          settings={settings}
        />
      </Card>

      <Card>
        <h2 className="mb-4 text-base font-semibold">
          {t('admin.updates.updaterTitle', { defaultValue: 'External updater agent' })}
        </h2>
        <UpdaterForm
          key={`${settings['updates.updaterUrl'] ?? ''}-${String(settings['updates.updaterToken'].isSet)}`}
          settings={settings}
          updaterSource={status.updaterSource}
        />
      </Card>

      {confirmOpen && ready && (
        <ApplyUpdateDialog
          target={ready}
          defaultBackup={settings['updates.backupBeforeUpdate']}
          hasBackupPassphrase={settings['backups.passphrase'].isSet}
          onClose={() => setConfirmOpen(false)}
          onStarted={(next) => {
            queryClient.setQueryData(adminUpdatesQuery.queryKey, next);
            setConfirmOpen(false);
          }}
        />
      )}
    </div>
  );
}

function PreferencesForm({ settings }: { settings: PublicSettings }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [autoCheck, setAutoCheck] = useState(settings['updates.autoCheck']);
  const [channel, setChannel] = useState(settings['updates.channel']);
  const [backupBeforeUpdate, setBackupBeforeUpdate] = useState(
    settings['updates.backupBeforeUpdate'],
  );

  const save = useMutation({
    mutationFn: (patch: SettingsPatch) => api('PATCH', '/api/v1/admin/settings', patch),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin', 'settings'] }),
        queryClient.invalidateQueries({ queryKey: ['admin', 'updates'] }),
      ]);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate({
      'updates.autoCheck': autoCheck,
      'updates.channel': channel,
      'updates.backupBeforeUpdate': backupBeforeUpdate,
    });
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <Checkbox
        label={t('admin.updates.autoCheckLabel', {
          defaultValue: 'Check automatically for ready-to-pull updates',
        })}
        hint={t('admin.updates.autoCheckHint', {
          defaultValue:
            'Disable this on air-gapped servers to prevent outbound GitHub/GHCR checks.',
        })}
        checked={autoCheck}
        onChange={(e) => setAutoCheck(e.target.checked)}
      />
      <SelectField
        label={t('admin.updates.channelLabel', { defaultValue: 'Release channel' })}
        value={channel}
        onChange={(e) => setChannel(e.target.value as 'stable' | 'edge')}
        options={[
          {
            value: 'stable',
            label: t('admin.updates.channelStable', {
              defaultValue: 'Stable releases (published GitHub Release + verified GHCR image)',
            }),
          },
          {
            value: 'edge',
            label: t('admin.updates.channelEdge', {
              defaultValue: 'Edge (latest main branch container image)',
            }),
          },
        ]}
      />
      <Checkbox
        label={t('admin.updates.backupLabel', {
          defaultValue: 'Create an encrypted backup before applying updates',
        })}
        hint={t('admin.updates.backupHint', {
          defaultValue: 'Runs automatically when an encrypted backup passphrase is configured.',
        })}
        checked={backupBeforeUpdate}
        onChange={(e) => setBackupBeforeUpdate(e.target.checked)}
      />
      {save.isError && <Alert>{errorMessage(save.error)}</Alert>}
      {save.isSuccess && <Alert tone="success">{t('admin.saved')}</Alert>}
      <Button type="submit" busy={save.isPending}>
        {t('common.save')}
      </Button>
    </form>
  );
}

function UpdaterForm({
  settings,
  updaterSource,
}: {
  settings: PublicSettings;
  updaterSource: UpdateStatus['updaterSource'];
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const sensitive = useSensitive();
  const [url, setUrl] = useState(settings['updates.updaterUrl'] ?? '');
  const [token, setToken] = useState('');

  const save = useMutation({
    mutationFn: (patch: SettingsPatch) =>
      sensitive(() => api('PATCH', '/api/v1/admin/settings', patch)),
    onSuccess: async () => {
      setToken('');
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['admin', 'settings'] }),
        queryClient.invalidateQueries({ queryKey: ['admin', 'updates'] }),
      ]);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate({
      'updates.updaterUrl': url.trim() || null,
      ...(token.trim() ? { 'updates.updaterToken': token.trim() } : {}),
    });
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      {updaterSource === 'env' && (
        <Alert tone="info">
          {t('admin.updates.envConfigured', {
            defaultValue:
              'External updater credentials are active via server environment variables (BOKYDO_UPDATER_URL).',
          })}
        </Alert>
      )}
      <TextField
        label={t('admin.updates.updaterUrlLabel', { defaultValue: 'Updater endpoint URL' })}
        type="url"
        placeholder="http://updater:9090/v1/update"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        hint={t('admin.updates.updaterUrlHint', {
          defaultValue:
            'Reachable service URL for docker/updater/updater.mjs (loopback addresses are blocked; non-public IPs require service hostname or network.privateAllowlist).',
        })}
      />
      <TextField
        label={t('admin.updates.updaterTokenLabel', { defaultValue: 'Updater bearer token' })}
        type="password"
        autoComplete="new-password"
        minLength={16}
        value={token}
        onChange={(e) => setToken(e.target.value)}
        placeholder={
          settings['updates.updaterToken'].isSet
            ? t('admin.updates.tokenSetPlaceholder', {
                defaultValue: 'Saved — enter a new token to replace',
              })
            : t('admin.updates.tokenNewPlaceholder', {
                defaultValue: 'Minimum 16 characters',
              })
        }
      />
      {save.isError && <Alert>{errorMessage(save.error)}</Alert>}
      {save.isSuccess && <Alert tone="success">{t('admin.saved')}</Alert>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" busy={save.isPending}>
          {t('admin.updates.saveUpdater', { defaultValue: 'Save updater connection' })}
        </Button>
        {(settings['updates.updaterUrl'] !== null || settings['updates.updaterToken'].isSet) && (
          <Button
            variant="secondary"
            disabled={save.isPending}
            onClick={() => {
              setUrl('');
              setToken('');
              save.mutate({ 'updates.updaterUrl': null, 'updates.updaterToken': null });
            }}
          >
            {t('admin.updates.clearUpdater', { defaultValue: 'Disconnect' })}
          </Button>
        )}
      </div>
    </form>
  );
}

function ApplyUpdateDialog({
  target,
  defaultBackup,
  hasBackupPassphrase,
  onClose,
  onStarted,
}: {
  target: UpdateTarget;
  defaultBackup: boolean;
  hasBackupPassphrase: boolean;
  onClose: () => void;
  onStarted: (next: UpdateStatus) => void;
}) {
  const { t } = useTranslation();
  const sensitive = useSensitive();
  const [createBackup, setCreateBackup] = useState(defaultBackup);

  const apply = useMutation({
    mutationFn: () =>
      sensitive(() =>
        api<UpdateStatus>('POST', '/api/v1/admin/updates/apply', {
          targetDigest: target.digest,
          createBackup,
        }),
      ),
    onSuccess: (next) => {
      onStarted(next);
    },
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('admin.updates.confirmTitle', { defaultValue: 'Pull & apply update' })}
    >
      <div className="space-y-4">
        <p className="text-sm">
          {t('admin.updates.confirmBody', {
            defaultValue:
              'BokyDo will instruct the external updater to pull version {{version}} ({{arch}}) and recreate the application container. Sessions may briefly disconnect while it restarts.',
            version: target.version,
            arch: target.architecture,
          })}
        </p>
        <code className="block break-all rounded-lg bg-surface-alt p-2.5 text-xs">
          {target.imageRef}
        </code>
        {hasBackupPassphrase && (
          <Checkbox
            label={t('admin.updates.confirmBackup', {
              defaultValue: 'Create encrypted pre-update backup first',
            })}
            checked={createBackup}
            onChange={(e) => setCreateBackup(e.target.checked)}
          />
        )}
        {apply.isError && <Alert>{errorMessage(apply.error)}</Alert>}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose} disabled={apply.isPending}>
            {t('common.cancel')}
          </Button>
          <Button busy={apply.isPending} onClick={() => apply.mutate()}>
            {t('admin.updates.confirmSubmit', { defaultValue: 'Pull & update now' })}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
