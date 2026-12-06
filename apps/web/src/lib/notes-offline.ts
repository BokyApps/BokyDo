import type {
  Note,
  NoteCreateRequest,
  NoteListResponse,
  NotePatch,
  NoteSummary,
  NoteTagsResponse,
  NoteTaskSummary,
} from '@bokydo/shared';
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { ApiError, api, ensureCsrf, isNetworkError } from './api.js';
import {
  bodyLinksTask,
  createNote,
  deleteNote,
  fetchNote,
  fetchNotePage,
  isNoteGoneError,
  isStaleRevisionError,
  linkNoteTask,
  noteTagsPath,
  notesKeys,
  patchNote,
  searchNoteOptions,
  taskNotesPath,
  unlinkNoteTask,
  type NoteListParams,
} from './notes.js';
import {
  deleteOfflineNote,
  offlineEnabled,
  readAllOfflineNotes,
  readNoteListCache,
  readNoteQueue,
  readOfflineNote,
  rememberedUser,
  replaceNoteQueue,
  writeNoteListCache,
  writeOfflineNote,
  type NoteQueueOp,
  type StoredNoteMutation,
} from './offline.js';
import { isOnline } from './online.js';

export interface OfflineNoteConflict {
  noteId: string;
  localPatch: NotePatch;
  baseRevision?: string | undefined;
  serverUpdatedAt?: string | undefined;
}

let nextSeq = Date.now();
const takeSeq = () => ++nextSeq;

// ---------------------------------------------------------------------------------------------
// Reactive pending-sync note IDs & flush conflict store
// ---------------------------------------------------------------------------------------------

let pendingIds = new Set<string>();
let conflicts = new Map<string, OfflineNoteConflict>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function setQueuePending(queue: readonly StoredNoteMutation[]): void {
  const next = new Set(queue.map((item) => item.op.noteId));
  const changed = next.size !== pendingIds.size || [...next].some((id) => !pendingIds.has(id));
  if (changed) {
    pendingIds = next;
    notify();
  }
}

export function usePendingNoteIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => pendingIds,
    () => emptyPendingSet,
  );
}
const emptyPendingSet = new Set<string>();
const emptyConflictsMap = new Map<string, OfflineNoteConflict>();

export function hasPendingNote(noteId: string): boolean {
  return pendingIds.has(noteId);
}

export function useOfflineNoteConflicts(): ReadonlyMap<string, OfflineNoteConflict> {
  return useSyncExternalStore(
    subscribe,
    () => conflicts,
    () => emptyConflictsMap,
  );
}

export function getOfflineNoteConflict(noteId: string): OfflineNoteConflict | undefined {
  return conflicts.get(noteId);
}

function setConflict(noteId: string, conflict: OfflineNoteConflict | null): void {
  if (conflict === null) {
    if (!conflicts.has(noteId)) return;
    const next = new Map(conflicts);
    next.delete(noteId);
    conflicts = next;
    notify();
    return;
  }
  const next = new Map(conflicts);
  next.set(noteId, conflict);
  conflicts = next;
  notify();
}

/** Drop a resolved conflict and remove any stalled queued patch/ops for that note. */
export async function clearOfflineNoteConflict(
  noteId: string,
  userId?: string | null,
): Promise<void> {
  setConflict(noteId, null);
  const uid = resolveUserId(userId);
  if (!offlineEnabled() || !uid) return;
  const queue = await readNoteQueue(uid);
  const filtered = queue.filter((item) => item.op.noteId !== noteId);
  if (filtered.length !== queue.length) {
    await replaceNoteQueue(uid, filtered);
    setQueuePending(filtered);
  }
}

// ---------------------------------------------------------------------------------------------
// Pure queue coalescing & local cache projection
// ---------------------------------------------------------------------------------------------

export function coalesceNoteQueue(
  queue: readonly StoredNoteMutation[],
  next: StoredNoteMutation,
): StoredNoteMutation[] {
  const op = next.op;

  if (op.kind === 'create') {
    return [...queue, next];
  }

  if (op.kind === 'patch') {
    const out = [...queue];
    // Find any prior create and/or trailing patch for the same note.
    let createIdx = -1;
    let patchIdx = -1;
    for (let i = 0; i < out.length; i++) {
      const item = out[i];
      if (!item || item.op.noteId !== op.noteId) continue;
      if (item.op.kind === 'create') createIdx = i;
      if (item.op.kind === 'patch') patchIdx = i;
    }

    if (createIdx !== -1) {
      const createItem = out[createIdx];
      if (createItem?.op.kind === 'create') {
        const contentBody = { ...createItem.op.body };
        if (op.patch.title !== undefined) contentBody.title = op.patch.title;
        if (op.patch.body !== undefined) contentBody.body = op.patch.body;
        if (op.patch.tags !== undefined) contentBody.tags = [...op.patch.tags];
        if (op.patch.pinned !== undefined) contentBody.pinned = op.patch.pinned;
        out[createIdx] = {
          ...createItem,
          op: { kind: 'create', noteId: op.noteId, body: contentBody },
        };
      }
      const structuralPatch: NotePatch = {
        ...(op.patch.state !== undefined ? { state: op.patch.state } : {}),
        ...(op.patch.trashed !== undefined ? { trashed: op.patch.trashed } : {}),
      };
      if (Object.keys(structuralPatch).length > 0) {
        if (patchIdx !== -1) {
          const prev = out[patchIdx];
          if (prev?.op.kind === 'patch') {
            out[patchIdx] = {
              ...prev,
              op: {
                kind: 'patch',
                noteId: op.noteId,
                patch: { ...prev.op.patch, ...structuralPatch },
              },
            };
          }
        } else {
          out.push({
            ...next,
            op: { kind: 'patch', noteId: op.noteId, patch: structuralPatch },
          });
        }
      }
      return out;
    }

    if (patchIdx !== -1) {
      const prev = out[patchIdx];
      if (prev?.op.kind === 'patch') {
        out[patchIdx] = {
          ...prev,
          op: {
            kind: 'patch',
            noteId: op.noteId,
            patch: { ...prev.op.patch, ...op.patch },
            // Preserve the earliest server revision so optimistic concurrency detects conflicts.
            ...(prev.op.baseRevision !== undefined
              ? { baseRevision: prev.op.baseRevision }
              : op.baseRevision !== undefined
                ? { baseRevision: op.baseRevision }
                : {}),
          },
        };
        return out;
      }
    }

    return [...out, next];
  }

  if (op.kind === 'delete') {
    const hadCreate = queue.some(
      (item) => item.op.noteId === op.noteId && item.op.kind === 'create',
    );
    const filtered = queue.filter((item) => item.op.noteId !== op.noteId);
    return hadCreate ? filtered : [...filtered, next];
  }

  // linkTask / unlinkTask: drop earlier toggle for the exact same (noteId, taskId).
  const isDeleted = queue.some((item) => item.op.noteId === op.noteId && item.op.kind === 'delete');
  if (isDeleted) return [...queue];
  const filtered = queue.filter(
    (item) =>
      !(
        (item.op.kind === 'linkTask' || item.op.kind === 'unlinkTask') &&
        item.op.noteId === op.noteId &&
        item.op.taskId === op.taskId
      ),
  );
  if (
    op.kind === 'unlinkTask' &&
    queue.some((item) => item.op.noteId === op.noteId && item.op.kind === 'create')
  ) {
    // Unsynced created note never existed on server; removing linkTask suffices.
    return filtered;
  }
  return [...filtered, next];
}

function noteStateAfterPatch(
  current: Note['state'],
  patch: NotePatch,
): { state: Note['state']; trashedAt: string | null | undefined } {
  if (patch.trashed === true) {
    return { state: 'trashed', trashedAt: new Date().toISOString() };
  }
  if (patch.trashed === false) {
    return {
      state: patch.state === 'archived' ? 'archived' : 'active',
      trashedAt: null,
    };
  }
  if (patch.state !== undefined) {
    return { state: patch.state, trashedAt: null };
  }
  return { state: current, trashedAt: undefined };
}

function makeSnippet(body: string): string {
  return body.replace(/\s+/g, ' ').trim().slice(0, 240);
}

function applyPatchToSummary(summary: NoteSummary, patch: NotePatch, nowIso: string): NoteSummary {
  const { state } = noteStateAfterPatch(summary.state, patch);
  return {
    ...summary,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
    ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
    ...(patch.body !== undefined ? { snippet: makeSnippet(patch.body), preview: [] } : {}),
    state,
    updatedAt: nowIso,
  };
}

export function applyNoteQueueToDetail(
  note: Note,
  queue: readonly StoredNoteMutation[],
  opts?: { preserveUpdatedAt?: boolean },
): Note | null {
  let current: Note = {
    ...note,
    tags: [...note.tags],
    backlinks: [...note.backlinks],
    linkedTasks: [...note.linkedTasks],
    files: [...note.files],
  };

  for (const item of queue) {
    const op = item.op;
    if (op.noteId !== current.id) continue;
    if (op.kind === 'delete') return null;
    if (op.kind === 'create') {
      current = {
        ...current,
        title: op.body.title ?? current.title,
        body: op.body.body ?? current.body,
        tags: [...(op.body.tags ?? current.tags)],
        pinned: op.body.pinned ?? current.pinned,
        snippet: makeSnippet(op.body.body ?? current.body),
        updatedAt: opts?.preserveUpdatedAt ? current.updatedAt : item.createdAt,
      };
    } else if (op.kind === 'patch') {
      const { state, trashedAt } = noteStateAfterPatch(current.state, op.patch);
      current = {
        ...current,
        ...(op.patch.title !== undefined ? { title: op.patch.title } : {}),
        ...(op.patch.body !== undefined
          ? { body: op.patch.body, snippet: makeSnippet(op.patch.body), preview: [] }
          : {}),
        ...(op.patch.tags !== undefined ? { tags: [...op.patch.tags] } : {}),
        ...(op.patch.pinned !== undefined ? { pinned: op.patch.pinned } : {}),
        state,
        ...(trashedAt !== undefined ? { trashedAt } : {}),
        updatedAt: opts?.preserveUpdatedAt ? current.updatedAt : item.createdAt,
      };
    } else if (op.kind === 'unlinkTask') {
      current = {
        ...current,
        linkedTasks: current.linkedTasks.filter(
          (t) => !(t.id === op.taskId && !t.sources.includes('body')),
        ),
      };
    } else if (op.kind === 'linkTask') {
      if (!current.linkedTasks.some((t) => t.id === op.taskId)) {
        current = {
          ...current,
          linkedTasks: [
            ...current.linkedTasks,
            {
              id: op.taskId,
              projectId: '',
              content: op.taskId,
              completed: false,
              sources: ['manual'],
            },
          ],
        };
      }
    }
  }
  return current;
}

export function applyNoteQueueToSummaries(
  base: readonly NoteSummary[],
  cachedDetails: ReadonlyMap<string, Note>,
  queue: readonly StoredNoteMutation[],
  params: NoteListParams,
): NoteSummary[] {
  const byId = new Map<string, NoteSummary>();
  for (const item of base) {
    byId.set(item.id, { ...item });
  }
  // Ensure cached details matching `params.state` appear when a tab was visited after saving offline.
  for (const detail of cachedDetails.values()) {
    if (!byId.has(detail.id)) {
      byId.set(detail.id, toSummary(detail));
    }
  }

  for (const item of queue) {
    const op = item.op;
    if (op.kind === 'delete') {
      byId.delete(op.noteId);
      continue;
    }
    if (op.kind === 'create') {
      const title = op.body.title ?? '';
      const body = op.body.body ?? '';
      byId.set(op.noteId, {
        id: op.noteId,
        title,
        snippet: makeSnippet(body),
        preview: [],
        tags: [...(op.body.tags ?? [])],
        state: 'active',
        pinned: op.body.pinned ?? false,
        createdAt: item.createdAt,
        updatedAt: item.createdAt,
      });
      continue;
    }
    if (op.kind === 'patch') {
      const existing = byId.get(op.noteId);
      if (existing) {
        byId.set(op.noteId, applyPatchToSummary(existing, op.patch, item.createdAt));
      } else {
        const cached = cachedDetails.get(op.noteId);
        if (cached) {
          byId.set(op.noteId, applyPatchToSummary(toSummary(cached), op.patch, item.createdAt));
        }
      }
    }
  }

  const needle = params.q.trim().toLowerCase();
  const filtered = [...byId.values()].filter((note) => {
    if (note.state !== params.state) return false;
    if (params.tag && !note.tags.includes(params.tag)) return false;
    if (needle) {
      const hay = `${note.title}\n${note.snippet}\n${note.tags.join(' ')}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
  return filtered;
}

function toSummary(note: Note): NoteSummary {
  return {
    id: note.id,
    title: note.title,
    snippet: note.snippet || makeSnippet(note.body),
    preview: note.preview ?? [],
    tags: [...note.tags],
    state: note.state,
    pinned: note.pinned,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
  };
}

function makeSyntheticNote(id: string, body: NoteCreateRequest, nowIso: string): Note {
  return {
    id,
    title: body.title ?? '',
    body: body.body ?? '',
    tags: [...(body.tags ?? [])],
    state: 'active',
    pinned: body.pinned ?? false,
    createdAt: nowIso,
    updatedAt: nowIso,
    trashedAt: null,
    snippet: makeSnippet(body.body ?? ''),
    preview: [],
    backlinks: [],
    linkedTasks: [],
    files: [],
  };
}

// ---------------------------------------------------------------------------------------------
// Offline-aware reads & queries
// ---------------------------------------------------------------------------------------------

const resolveUserId = (userId?: string | null) => userId ?? rememberedUser();

const listBucket = (params: NoteListParams) =>
  `list:${params.state}:${params.tag ?? ''}:${params.q}`;

export async function fetchNotePageOffline(
  params: NoteListParams,
  cursor: string | null,
  userId?: string | null,
): Promise<NoteListResponse> {
  const uid = resolveUserId(userId);
  const enabled = offlineEnabled() && Boolean(uid);
  const queue = enabled && uid ? await readNoteQueue(uid) : [];
  setQueuePending(queue);

  const buildOffline = async (): Promise<NoteListResponse> => {
    if (!uid) return { notes: [], nextCursor: null };
    const [cachedPage, allDetails] = await Promise.all([
      readNoteListCache<NoteListResponse>(uid, listBucket(params)),
      readAllOfflineNotes(uid),
    ]);
    const detailMap = new Map(allDetails.map((n) => [n.id, n]));
    const base = cachedPage?.notes ?? allDetails.map(toSummary);
    return {
      notes: applyNoteQueueToSummaries(base, detailMap, queue, params),
      nextCursor: null,
    };
  };

  if (enabled && !isOnline()) return buildOffline();

  try {
    const res = await fetchNotePage(params, cursor);
    if (enabled && uid && cursor === null) {
      await writeNoteListCache(uid, listBucket(params), res);
    }
    if (queue.length > 0 && uid && cursor === null) {
      const allDetails = await readAllOfflineNotes(uid);
      const detailMap = new Map(allDetails.map((n) => [n.id, n]));
      return {
        ...res,
        notes: applyNoteQueueToSummaries(res.notes, detailMap, queue, params),
      };
    }
    return res;
  } catch (err) {
    if (enabled && isNetworkError(err)) return buildOffline();
    throw err;
  }
}

export async function fetchNoteOffline(id: string, userId?: string | null): Promise<Note> {
  const uid = resolveUserId(userId);
  const enabled = offlineEnabled() && Boolean(uid);
  const queue = enabled && uid ? await readNoteQueue(uid) : [];
  setQueuePending(queue);

  const readCached = async (): Promise<Note | null> => {
    if (!uid) return null;
    const cached = await readOfflineNote(uid, id);
    if (cached) return applyNoteQueueToDetail(cached, queue, { preserveUpdatedAt: true });
    // Synthesize if created offline and not yet written to note_details
    const createOp = queue.find((item) => item.op.kind === 'create' && item.op.noteId === id);
    if (createOp && createOp.op.kind === 'create') {
      return applyNoteQueueToDetail(
        makeSyntheticNote(id, createOp.op.body, createOp.createdAt),
        queue,
        { preserveUpdatedAt: true },
      );
    }
    return null;
  };

  if (enabled && !isOnline()) {
    const local = await readCached();
    if (local) return local;
    throw new Error('Offline and note is not cached on this device.');
  }

  try {
    const remote = await fetchNote(id);
    if (enabled && uid) {
      await writeOfflineNote(uid, remote);
    }
    if (queue.some((item) => item.op.noteId === id)) {
      const merged = applyNoteQueueToDetail(remote, queue, { preserveUpdatedAt: true });
      if (merged) return merged;
    }
    return remote;
  } catch (err) {
    if (enabled && isNetworkError(err)) {
      const local = await readCached();
      if (local) return local;
    }
    throw err;
  }
}

export const noteQueryOffline = (id: string, userId?: string | null) =>
  queryOptions({
    queryKey: notesKeys.detail(id),
    networkMode: 'always',
    queryFn: () => fetchNoteOffline(id, userId),
  });

export const noteTagsQueryOffline = (userId?: string | null) =>
  queryOptions({
    queryKey: notesKeys.tags(),
    networkMode: 'always',
    queryFn: async (): Promise<NoteTagsResponse> => {
      const uid = resolveUserId(userId);
      const enabled = offlineEnabled() && Boolean(uid);
      if (enabled && uid && !isOnline()) {
        return (await readNoteListCache<NoteTagsResponse>(uid, 'tags')) ?? { tags: [] };
      }
      try {
        const res = await api<NoteTagsResponse>('GET', noteTagsPath);
        if (enabled && uid) await writeNoteListCache(uid, 'tags', res);
        return res;
      } catch (err) {
        if (enabled && uid && isNetworkError(err)) {
          return (await readNoteListCache<NoteTagsResponse>(uid, 'tags')) ?? { tags: [] };
        }
        throw err;
      }
    },
  });

export const taskNotesQueryOffline = (taskId: string, userId?: string | null) =>
  queryOptions({
    queryKey: notesKeys.taskNotes(taskId),
    networkMode: 'always',
    queryFn: async (): Promise<{ notes: NoteTaskSummary[] }> => {
      const uid = resolveUserId(userId);
      const enabled = offlineEnabled() && Boolean(uid);
      const bucket = `taskNotes:${taskId}`;
      if (enabled && uid && !isOnline()) {
        const cached = (await readNoteListCache<{ notes: NoteTaskSummary[] }>(uid, bucket)) ?? {
          notes: [],
        };
        const queue = await readNoteQueue(uid);
        return overlayTaskNotes(cached, await readAllOfflineNotes(uid), queue, taskId);
      }
      try {
        const res = await api<{ notes: NoteTaskSummary[] }>('GET', taskNotesPath(taskId));
        if (enabled && uid) await writeNoteListCache(uid, bucket, res);
        return res;
      } catch (err) {
        if (enabled && uid && isNetworkError(err)) {
          const cached = (await readNoteListCache<{ notes: NoteTaskSummary[] }>(uid, bucket)) ?? {
            notes: [],
          };
          const queue = await readNoteQueue(uid);
          return overlayTaskNotes(cached, await readAllOfflineNotes(uid), queue, taskId);
        }
        throw err;
      }
    },
  });

function overlayTaskNotes(
  cached: { notes: NoteTaskSummary[] },
  details: readonly Note[],
  queue: readonly StoredNoteMutation[],
  taskId: string,
): { notes: NoteTaskSummary[] } {
  const map = new Map<string, NoteTaskSummary>();
  for (const item of cached.notes) map.set(item.id, { ...item, sources: [...item.sources] });
  const detailMap = new Map(details.map((d) => [d.id, d]));

  for (const item of queue) {
    const op = item.op;
    if (op.kind === 'delete') {
      map.delete(op.noteId);
    } else if (op.kind === 'create') {
      if (op.body.body && bodyLinksTask(op.body.body, taskId)) {
        const synth = makeSyntheticNote(op.noteId, op.body, item.createdAt);
        map.set(op.noteId, { ...toSummary(synth), sources: ['body'] });
      }
    } else if (op.kind === 'linkTask' && op.taskId === taskId) {
      const existing = map.get(op.noteId);
      if (existing) {
        if (!existing.sources.includes('manual')) existing.sources.push('manual');
      } else {
        const d = detailMap.get(op.noteId);
        if (d) map.set(op.noteId, { ...toSummary(d), sources: ['manual'] });
      }
    } else if (op.kind === 'unlinkTask' && op.taskId === taskId) {
      const existing = map.get(op.noteId);
      if (existing) {
        existing.sources = existing.sources.filter((s) => s !== 'manual');
        if (existing.sources.length === 0) map.delete(op.noteId);
      }
    }
  }
  return { notes: [...map.values()] };
}

export async function searchNoteOptionsOffline(
  q: string,
  userId?: string | null,
): Promise<{ id: string; title: string }[]> {
  const uid = resolveUserId(userId);
  const enabled = offlineEnabled() && Boolean(uid);
  const localSearch = async () => {
    if (!uid) return [];
    const page = await fetchNotePageOffline({ state: 'active', tag: null, q }, null, uid);
    return page.notes.slice(0, 20).map((n) => ({ id: n.id, title: n.title || 'Untitled' }));
  };
  if (enabled && !isOnline()) return localSearch();
  try {
    return await searchNoteOptions(q);
  } catch (err) {
    if (enabled && isNetworkError(err)) return localSearch();
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// Offline-capable writes + FIFO flush
// ---------------------------------------------------------------------------------------------

async function enqueueNoteOp(uid: string, op: NoteQueueOp): Promise<StoredNoteMutation[]> {
  const queue = await readNoteQueue(uid);
  const nextQueue = coalesceNoteQueue(queue, {
    id: crypto.randomUUID(),
    userId: uid,
    seq: takeSeq(),
    createdAt: new Date().toISOString(),
    op,
  });
  await replaceNoteQueue(uid, nextQueue);
  setQueuePending(nextQueue);
  return nextQueue;
}

export async function createNoteOffline(
  body: NoteCreateRequest,
  userId?: string | null,
): Promise<{ note: Note; queued: boolean }> {
  const uid = resolveUserId(userId);
  const enabled = offlineEnabled() && Boolean(uid);
  const noteId = body.id ?? crypto.randomUUID();
  const reqBody: NoteCreateRequest = { ...body, id: noteId };

  const queueCreate = async () => {
    if (!uid) throw new Error('offline user unavailable');
    const nowIso = new Date().toISOString();
    await enqueueNoteOp(uid, { kind: 'create', noteId, body: reqBody });
    const note = makeSyntheticNote(noteId, reqBody, nowIso);
    await writeOfflineNote(uid, note);
    return { note, queued: true };
  };

  if (enabled && !isOnline()) return queueCreate();

  try {
    const res = await createNote(reqBody);
    if (enabled && uid) await writeOfflineNote(uid, res.note);
    return { note: res.note, queued: false };
  } catch (err) {
    if (enabled && isNetworkError(err)) return queueCreate();
    throw err;
  }
}

export async function patchNoteOffline(
  noteId: string,
  patch: NotePatch,
  opts?: { userId?: string | null; allowOfflineQueue?: boolean; currentNote?: Note },
): Promise<{ note: Note; queued: boolean }> {
  const uid = resolveUserId(opts?.userId);
  const canQueue = offlineEnabled() && Boolean(uid) && opts?.allowOfflineQueue !== false;

  const queuePatch = async () => {
    if (!uid) throw new Error('offline user unavailable');
    const queue = await enqueueNoteOp(uid, {
      kind: 'patch',
      noteId,
      patch: {
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.body !== undefined ? { body: patch.body } : {}),
        ...(patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
        ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.trashed !== undefined ? { trashed: patch.trashed } : {}),
      },
      ...(patch.expectedUpdatedAt !== undefined ? { baseRevision: patch.expectedUpdatedAt } : {}),
    });
    const existingDetail = await readOfflineNote(uid, noteId);
    if (!existingDetail && opts?.currentNote) {
      await writeOfflineNote(uid, opts.currentNote);
    }
    const base =
      opts?.currentNote ??
      existingDetail ??
      makeSyntheticNote(noteId, { title: '', body: '', tags: [], pinned: false }, '');
    const updated = applyNoteQueueToDetail(base, queue, { preserveUpdatedAt: true }) ?? base;
    // Note: keep baseline updatedAt in IDB untouched so NoteAutosave preserves expectedUpdatedAt!
    return { note: updated, queued: true };
  };

  if (canQueue && !isOnline()) return queuePatch();

  if (canQueue && uid) {
    const existingQueue = await readNoteQueue(uid);
    if (existingQueue.some((item) => item.op.noteId === noteId)) {
      // Preserve FIFO causality when queued offline edits for this note still wait to flush.
      return queuePatch();
    }
  }

  try {
    const res = await patchNote(noteId, patch);
    if (offlineEnabled() && uid) await writeOfflineNote(uid, res.note);
    return { note: res.note, queued: false };
  } catch (err) {
    if (canQueue && isNetworkError(err)) return queuePatch();
    throw err;
  }
}

export async function deleteNoteOffline(
  noteId: string,
  userId?: string | null,
): Promise<{ queued: boolean }> {
  const uid = resolveUserId(userId);
  const enabled = offlineEnabled() && Boolean(uid);

  const queueDelete = async () => {
    if (!uid) throw new Error('offline user unavailable');
    await enqueueNoteOp(uid, { kind: 'delete', noteId });
    await deleteOfflineNote(uid, noteId);
    setConflict(noteId, null);
    return { queued: true };
  };

  if (enabled && !isOnline()) return queueDelete();

  try {
    await deleteNote(noteId);
    if (enabled && uid) {
      await clearOfflineNoteConflict(noteId, uid);
      await deleteOfflineNote(uid, noteId);
    }
    return { queued: false };
  } catch (err) {
    if (enabled && isNetworkError(err)) return queueDelete();
    throw err;
  }
}

export async function linkNoteTaskOffline(
  noteId: string,
  taskId: string,
  userId?: string | null,
): Promise<{ queued: boolean }> {
  const uid = resolveUserId(userId);
  const enabled = offlineEnabled() && Boolean(uid);
  const queueOp = async () => {
    if (!uid) throw new Error('offline user unavailable');
    await enqueueNoteOp(uid, { kind: 'linkTask', noteId, taskId });
    return { queued: true };
  };
  if (enabled && !isOnline()) return queueOp();
  try {
    await linkNoteTask(noteId, taskId);
    return { queued: false };
  } catch (err) {
    if (enabled && isNetworkError(err)) return queueOp();
    throw err;
  }
}

export async function unlinkNoteTaskOffline(
  noteId: string,
  taskId: string,
  userId?: string | null,
): Promise<{ queued: boolean }> {
  const uid = resolveUserId(userId);
  const enabled = offlineEnabled() && Boolean(uid);
  const queueOp = async () => {
    if (!uid) throw new Error('offline user unavailable');
    await enqueueNoteOp(uid, { kind: 'unlinkTask', noteId, taskId });
    return { queued: true };
  };
  if (enabled && !isOnline()) return queueOp();
  try {
    await unlinkNoteTask(noteId, taskId);
    return { queued: false };
  } catch (err) {
    if (enabled && isNetworkError(err)) return queueOp();
    throw err;
  }
}

let flushInFlight: Promise<void> | null = null;

/** Flush pending offline note mutations FIFO, refreshing CSRF first and halting per-note on 409. */
export async function flushNoteQueue(
  userId: string | null | undefined,
  queryClient: Pick<QueryClient, 'invalidateQueries' | 'setQueryData'>,
): Promise<void> {
  if (flushInFlight) return flushInFlight;
  const uid = resolveUserId(userId);
  if (!offlineEnabled() || !uid || !isOnline()) return;

  flushInFlight = (async () => {
    const queue = await readNoteQueue(uid);
    setQueuePending(queue);
    if (queue.length === 0) return;

    try {
      await ensureCsrf();
    } catch {
      return;
    }

    const remaining: StoredNoteMutation[] = [];
    const haltedNotes = new Set<string>(conflicts.keys());
    let flushedAny = false;

    for (let i = 0; i < queue.length; i++) {
      const next = queue[i];
      if (!next) continue;
      const noteId = next.op.noteId;
      if (haltedNotes.has(noteId)) {
        remaining.push(next);
        continue;
      }

      try {
        if (next.op.kind === 'create') {
          const res = await createNote(next.op.body);
          await writeOfflineNote(uid, res.note);
        } else if (next.op.kind === 'patch') {
          const payload: NotePatch = {
            ...next.op.patch,
            ...(next.op.baseRevision !== undefined
              ? { expectedUpdatedAt: next.op.baseRevision }
              : {}),
          };
          const res = await patchNote(noteId, payload);
          await writeOfflineNote(uid, res.note);
          setConflict(noteId, null);
        } else if (next.op.kind === 'delete') {
          await deleteNote(noteId);
          await deleteOfflineNote(uid, noteId);
          setConflict(noteId, null);
        } else if (next.op.kind === 'linkTask') {
          await linkNoteTask(noteId, next.op.taskId);
        } else {
          await unlinkNoteTask(noteId, next.op.taskId);
        }
        flushedAny = true;
      } catch (err) {
        if (isStaleRevisionError(err) && next.op.kind === 'patch') {
          const body = err instanceof ApiError ? err.body : null;
          const serverUpdatedAt =
            (body as { updatedAt?: string } | null | undefined)?.updatedAt ?? undefined;
          setConflict(noteId, {
            noteId,
            localPatch: next.op.patch,
            baseRevision: next.op.baseRevision,
            serverUpdatedAt,
          });
          haltedNotes.add(noteId);
          remaining.push(next);
          continue;
        }
        if (next.op.kind === 'create' && err instanceof ApiError && err.code === 'id_conflict') {
          flushedAny = true;
          continue;
        }
        if (isNoteGoneError(err)) {
          // Note was deleted elsewhere; drop queued ops for it unless user resolves locally.
          haltedNotes.add(noteId);
          await deleteOfflineNote(uid, noteId);
          continue;
        }
        if (err instanceof ApiError && (err.status === 401 || err.status >= 500)) {
          remaining.push(...queue.slice(i));
          break;
        }
        if (!(err instanceof ApiError)) {
          // Network dropped mid-flush: keep remaining ops intact.
          remaining.push(...queue.slice(i));
          break;
        }
        // Drop malformed 4xx op so it doesn't stall unrelated notes.
      }
    }

    await replaceNoteQueue(uid, remaining);
    setQueuePending(remaining);

    if (flushedAny) {
      void queryClient.invalidateQueries({ queryKey: notesKeys.all });
    }
  })().finally(() => {
    flushInFlight = null;
  });

  return flushInFlight;
}
