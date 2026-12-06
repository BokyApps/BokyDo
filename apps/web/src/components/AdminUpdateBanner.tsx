import type { UpdateStatus } from '@bokydo/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { api } from '../lib/api.js';
import { adminUpdatesQuery } from '../lib/queries.js';
import { useSyncState } from '../lib/sync.js';

/**
 * Compact header banner shown strictly to admins when an upstream BokyDo release/image has been
 * verified as ready to pull as-is for this host architecture and not yet dismissed.
 */
export function AdminUpdateBanner() {
  const { t } = useTranslation();
  const state = useSyncState();
  const isAdmin = Boolean(state.user?.isAdmin);
  const queryClient = useQueryClient();

  const { data } = useQuery({
    ...adminUpdatesQuery,
    enabled: isAdmin,
    staleTime: 5 * 60_000,
    retry: false,
  });

  const dismiss = useMutation({
    mutationFn: (digest: string) =>
      api<UpdateStatus>('POST', '/api/v1/admin/updates/dismiss', { digest }),
    onSuccess: (next) => {
      queryClient.setQueryData(adminUpdatesQuery.queryKey, next);
    },
  });

  const ready = data?.updateAvailable ? data.readyUpdate : null;
  if (!isAdmin || !data || !ready || data.dismissedDigest === ready.digest) {
    return null;
  }

  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-accent/10 px-4 py-2 text-sm text-fg"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">
          {t('admin.updates.banner', {
            defaultValue: 'BokyDo {{version}} ({{arch}}) is ready to pull.',
            version: ready.version,
            arch: ready.architecture,
          })}
        </span>
        <Link
          to="/settings/admin/updates"
          className="font-medium text-accent underline underline-offset-2 hover:opacity-85"
        >
          {data.canApply
            ? t('admin.updates.bannerApply', { defaultValue: 'Review & update' })
            : t('admin.updates.bannerView', { defaultValue: 'View update' })}
        </Link>
      </div>
      <button
        type="button"
        disabled={dismiss.isPending}
        onClick={() => dismiss.mutate(ready.digest)}
        className="rounded px-2 py-0.5 text-xs font-medium text-muted hover:bg-surface-alt hover:text-fg focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
      >
        {t('admin.updates.dismiss', { defaultValue: 'Dismiss' })}
      </button>
    </div>
  );
}
