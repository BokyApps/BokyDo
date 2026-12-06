import type { NoteState } from '@bokydo/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Page, ViewHeader } from '../../components/ViewHeader.js';
import { Alert, Button, Card, inputClass } from '../../components/ui.js';
import { ApiError } from '../../lib/api.js';
import { readNoteViewMode, saveNoteViewMode, type NoteViewMode } from '../../lib/note-layout.js';
import { noteErrorMessage, notesKeys, type NoteListParams } from '../../lib/notes.js';
import {
  createNoteOffline,
  fetchNotePageOffline,
  noteTagsQueryOffline,
  useOfflineNoteConflicts,
  usePendingNoteIds,
} from '../../lib/notes-offline.js';
import { useSyncState } from '../../lib/sync.js';
import { useToast } from '../../lib/toasts.js';
import { NoteBoard, useNoteOrder } from './NoteCard.js';

const NotesCanvas = lazy(() => import('./NotesCanvas.js'));

const TABS: NoteState[] = ['active', 'archived', 'trashed'];

export function NotesList() {
  const { t } = useTranslation();
  const client = useQueryClient();
  const toast = useToast();
  const userId = useSyncState().user?.id ?? null;
  const pendingIds = usePendingNoteIds();
  const offlineConflicts = useOfflineNoteConflicts();

  const [tab, setTab] = useState<NoteState>('active');
  const [tag, setTag] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [viewMode, setViewMode] = useState<NoteViewMode>(readNoteViewMode);

  // Debounced -> q, so typing does not fire a request per keystroke.
  useEffect(() => {
    const timer = setTimeout(() => setQ(search), 300);
    return () => clearTimeout(timer);
  }, [search]);

  const params = useMemo<NoteListParams>(() => ({ q, tag, state: tab }), [q, tag, tab]);
  const isCanvas = viewMode === 'canvas' && tab === 'active';

  const list = useInfiniteQuery({
    queryKey: notesKeys.list(params),
    networkMode: 'always',
    queryFn: ({ pageParam }) => fetchNotePageOffline(params, pageParam, userId),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
  });
  const tags = useQuery(noteTagsQueryOffline(userId));

  /** The note just created on the board: its card opens with the title focused. */
  const [focusId, setFocusId] = useState<string | null>(null);
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
  const activateNote = (id: string) => {
    setActiveNoteId(id);
    if (focusId && focusId !== id) setFocusId(null);
  };
  const setMode = (mode: NoteViewMode) => {
    setViewMode(mode);
    saveNoteViewMode(mode);
  };
  const create = useMutation({
    networkMode: 'always',
    mutationFn: (id: string) =>
      createNoteOffline({ id, title: '', body: '', tags: [], pinned: false }, userId),
    onSuccess: async (_res, id) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: notesKeys.lists() }),
        client.invalidateQueries({ queryKey: notesKeys.graph() }),
      ]);
      setFocusId(id);
      setActiveNoteId(id);
    },
    onError: async (err, id) => {
      // A retried create with the same id is idempotent: the note already exists, so just open it.
      if (err instanceof ApiError && err.code === 'id_conflict') {
        await Promise.all([
          client.invalidateQueries({ queryKey: notesKeys.lists() }),
          client.invalidateQueries({ queryKey: notesKeys.graph() }),
        ]);
        setFocusId(id);
        setActiveNoteId(id);
      } else {
        toast({ tone: 'error', message: noteErrorMessage(err) });
      }
    },
  });

  const newNote = () => {
    // A new note is active and unfiltered, so show the board it will appear on.
    setTab('active');
    setTag(null);
    setSearch('');
    setQ('');
    create.mutate(crypto.randomUUID());
  };

  // The cards keep the arrangement they were dragged into, except in search results, which are
  // ranked by the search.
  const { notes, move } = useNoteOrder(
    list.data?.pages.flatMap((page) => page.notes) ?? [],
    JSON.stringify(params),
    q === '',
  );
  const pinned = notes.filter((n) => n.pinned);
  const others = notes.filter((n) => !n.pinned);
  const conflictIds = [...offlineConflicts.keys()];

  return (
    <Page wide>
      <ViewHeader
        title={t('notes.title', { defaultValue: 'Notes' })}
        subtitle={t('notes.subtitle', {
          defaultValue: 'Keep thoughts, links and files next to your tasks.',
        })}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {pendingIds.size > 0 && (
              <span
                role="status"
                className="rounded-full border border-line bg-surface-alt px-2.5 py-0.5 text-xs text-muted"
              >
                {t('notes.waitingSync', { defaultValue: 'Waiting to sync' })}
              </span>
            )}
            {tab === 'active' && (
              <div
                className="inline-flex rounded-lg border border-line bg-surface p-0.5"
                role="group"
                aria-label={t('notes.viewMode.label', { defaultValue: 'Notes layout' })}
              >
                <button
                  type="button"
                  aria-pressed={viewMode === 'grid'}
                  onClick={() => setMode('grid')}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                    viewMode === 'grid' ? 'bg-accent text-on-accent' : 'text-muted hover:text-fg'
                  }`}
                >
                  {t('notes.viewMode.grid', { defaultValue: 'Grid' })}
                </button>
                <button
                  type="button"
                  aria-pressed={viewMode === 'canvas'}
                  onClick={() => setMode('canvas')}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                    viewMode === 'canvas' ? 'bg-accent text-on-accent' : 'text-muted hover:text-fg'
                  }`}
                >
                  {t('notes.viewMode.canvas', { defaultValue: 'Canvas' })}
                </button>
              </div>
            )}
            <Button onClick={newNote} busy={create.isPending}>
              {t('notes.new', { defaultValue: 'New note' })}
            </Button>
          </div>
        }
      />
      {conflictIds.length > 0 && (
        <div className="mb-4">
          <Alert tone="warning">
            {t('notes.offlineConflictList', {
              defaultValue: 'Some offline edits need conflict resolution:',
            })}{' '}
            {conflictIds.map((id, idx) => (
              <span key={id}>
                {idx > 0 ? ', ' : ''}
                <Link to="/notes/$noteId" params={{ noteId: id }} className="font-medium underline">
                  {notes.find((n) => n.id === id)?.title ||
                    t('notes.untitled', { defaultValue: 'Untitled' })}
                </Link>
              </span>
            ))}
          </Alert>
        </div>
      )}

      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div
          className="flex flex-wrap gap-1"
          role="group"
          aria-label={t('notes.tabs.label', { defaultValue: 'Note state' })}
        >
          {TABS.map((value) => {
            const label =
              value === 'active'
                ? t('notes.tabs.active', { defaultValue: 'Active' })
                : value === 'archived'
                  ? t('notes.tabs.archived', { defaultValue: 'Archived' })
                  : t('notes.tabs.trash', { defaultValue: 'Trash' });
            return (
              <button
                key={value}
                type="button"
                aria-pressed={tab === value}
                onClick={() => {
                  setTab(value);
                  setTag(null);
                }}
                className={`rounded-lg px-3 py-1.5 text-sm ${
                  tab === value
                    ? 'bg-accent text-on-accent'
                    : 'text-muted hover:bg-surface-alt hover:text-fg'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
        <div className="relative sm:w-64">
          <input
            type="search"
            className={`${inputClass} py-1.5`}
            aria-label={t('notes.search', { defaultValue: 'Search notes' })}
            placeholder={t('notes.search', { defaultValue: 'Search notes' })}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
      </div>

      {tags.data && tags.data.tags.length > 0 && (
        <div
          className="mb-4 flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label={t('notes.tags.filter', { defaultValue: 'Filter by tag' })}
        >
          <button
            type="button"
            aria-pressed={tag === null}
            onClick={() => setTag(null)}
            className={`rounded-full border px-2.5 py-0.5 text-xs ${
              tag === null
                ? 'border-accent bg-accent/10 text-fg'
                : 'border-line text-muted hover:bg-surface-alt'
            }`}
          >
            {t('notes.tags.all', { defaultValue: 'All tags' })}
          </button>
          {tags.data.tags.map(({ tag: name, count }) => (
            <button
              key={name}
              type="button"
              aria-pressed={tag === name}
              onClick={() => setTag(tag === name ? null : name)}
              className={`rounded-full border px-2.5 py-0.5 text-xs ${
                tag === name
                  ? 'border-accent bg-accent/10 text-fg'
                  : 'border-line text-muted hover:bg-surface-alt'
              }`}
            >
              #{name} <span className="opacity-60">{count}</span>
            </button>
          ))}
        </div>
      )}

      {isCanvas ? (
        <Suspense
          fallback={
            <p className="text-sm text-muted" role="status">
              {t('common.loading', { defaultValue: 'Loading…' })}
            </p>
          }
        >
          <NotesCanvas
            userId={userId}
            q={q}
            tag={tag}
            focusId={focusId}
            activeId={activeNoteId}
            onActivate={activateNote}
            onCreateNote={newNote}
            creating={create.isPending}
          />
        </Suspense>
      ) : (
        <>
          {list.isError && (
            <Alert>
              {noteErrorMessage(list.error)}{' '}
              <Button variant="secondary" onClick={() => void list.refetch()}>
                {t('common.retry', { defaultValue: 'Try again' })}
              </Button>
            </Alert>
          )}
          {list.isPending && (
            <p className="text-sm text-muted" role="status">
              {t('common.loading', { defaultValue: 'Loading…' })}
            </p>
          )}
          {!list.isPending && notes.length === 0 && (
            <Card className="text-center">
              <p className="font-medium">
                {q || tag
                  ? t('notes.empty.filtered', { defaultValue: 'No notes match this search.' })
                  : tab === 'trashed'
                    ? t('notes.empty.trash', { defaultValue: 'Trash is empty.' })
                    : t('notes.empty.title', { defaultValue: 'No notes yet' })}
              </p>
              {!q && !tag && tab === 'active' && (
                <p className="mt-1 text-sm text-muted">
                  {t('notes.empty.body', {
                    defaultValue: 'Capture an idea, a link, or something to remember.',
                  })}
                </p>
              )}
              {!q && !tag && tab === 'active' && (
                <Button className="mt-4" onClick={newNote} busy={create.isPending}>
                  {t('notes.newFirst', { defaultValue: 'Create your first note' })}
                </Button>
              )}
            </Card>
          )}

          {notes.length > 0 && (
            <div className="bk-notes-canvas">
              {pinned.length > 0 && (
                <section
                  aria-label={t('notes.pinned', { defaultValue: 'Pinned' })}
                  className="mb-6"
                >
                  <h2 className="mb-2 text-xs font-semibold text-muted">
                    {t('notes.pinned', { defaultValue: 'Pinned' })}
                  </h2>
                  <NoteBoard
                    notes={pinned}
                    focusId={focusId}
                    activeId={activeNoteId}
                    onActivate={activateNote}
                    onMove={move}
                  />
                </section>
              )}
              {others.length > 0 && (
                <section aria-label={t('notes.other', { defaultValue: 'Notes' })}>
                  {pinned.length > 0 && (
                    <h2 className="mb-2 text-xs font-semibold text-muted">
                      {t('notes.other', { defaultValue: 'Notes' })}
                    </h2>
                  )}
                  <NoteBoard
                    notes={others}
                    focusId={focusId}
                    activeId={activeNoteId}
                    onActivate={activateNote}
                    onMove={move}
                  />
                </section>
              )}
            </div>
          )}

          {list.hasNextPage && (
            <div className="mt-4 flex justify-center">
              <Button
                variant="secondary"
                onClick={() => void list.fetchNextPage()}
                busy={list.isFetchingNextPage}
              >
                {t('notes.loadMore', { defaultValue: 'Load more' })}
              </Button>
            </div>
          )}
        </>
      )}
    </Page>
  );
}
