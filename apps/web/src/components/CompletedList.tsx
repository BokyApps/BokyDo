import type { Task } from '@bokydo/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../lib/api.js';
import { completedTasksPath } from '../lib/completed.js';
import { errorMessage } from '../lib/messages.js';
import { PlainTaskList } from './TaskTree.js';
import { Alert, Button } from './ui.js';

/**
 * Completed tasks come from the server (sync only carries the last week of them). Without a
 * projectId it lists every project the user can see, and each row names its project.
 */
export function CompletedList({ projectId }: { projectId?: string }) {
  const { t } = useTranslation();
  const pages = useInfiniteQuery({
    queryKey: ['completed', projectId ?? 'all'],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api<{ tasks: Task[]; nextBefore: string | null }>(
        'GET',
        completedTasksPath(projectId, pageParam),
      ),
    getNextPageParam: (last) => last.nextBefore ?? undefined,
  });
  const tasks = useMemo(
    () => (pages.data?.pages ?? []).flatMap((p) => p.tasks).filter((t) => !t.parentId),
    [pages.data],
  );

  if (pages.isPending)
    return (
      <p role="status" className="py-2 text-sm text-muted">
        {t('completed.loading')}
      </p>
    );
  if (pages.isError)
    return (
      <Alert>
        {errorMessage(pages.error)}{' '}
        <button type="button" className="underline" onClick={() => void pages.refetch()}>
          {t('completed.tryAgain')}
        </button>
      </Alert>
    );
  return (
    <>
      {tasks.length ? (
        <PlainTaskList tasks={tasks} showProject={!projectId} />
      ) : (
        <p className="py-2 text-sm text-muted">{t('completed.empty')}</p>
      )}
      {pages.hasNextPage && (
        <Button
          variant="ghost"
          busy={pages.isFetchingNextPage}
          onClick={() => void pages.fetchNextPage()}
        >
          {t('completed.showMore')}
        </Button>
      )}
    </>
  );
}
