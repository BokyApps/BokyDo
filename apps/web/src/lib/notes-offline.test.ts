import 'fake-indexeddb/auto';
import { CSRF_HEADER, type Note, type NoteSummary } from '@bokydo/shared';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCsrfToken } from './api.js';
import { noteExportAvailability } from './notes.js';
import {
  applyNoteQueueToDetail,
  applyNoteQueueToSummaries,
  clearOfflineNoteConflict,
  coalesceNoteQueue,
  createNoteOffline,
  fetchNoteOffline,
  fetchNotePageOffline,
  flushNoteQueue,
  getOfflineNoteConflict,
  patchNoteOffline,
  resetOfflineNotesState,
} from './notes-offline.js';
import {
  readNoteQueue,
  setOfflineEnabled,
  wipeOffline,
  writeOfflineNote,
  type StoredNoteMutation,
} from './offline.js';

class MemoryStorage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

const R1 = '2026-11-01T10:00:00.000Z';
const R2 = '2026-11-01T10:05:00.000Z';
const R3 = '2026-11-01T10:10:00.000Z';

const makeNote = (id: string, over: Partial<Note> = {}): Note => ({
  id,
  title: `Note ${id}`,
  body: 'Server body',
  tags: ['work'],
  state: 'active',
  pinned: false,
  createdAt: R1,
  updatedAt: R1,
  trashedAt: null,
  snippet: 'Server body',
  preview: [],
  backlinks: [],
  linkedTasks: [],
  files: [],
  ...over,
});

const mut = (id: string, seq: number, op: StoredNoteMutation['op']): StoredNoteMutation => ({
  id,
  userId: 'u1',
  seq,
  createdAt: R2,
  op,
});

let client: QueryClient;

beforeEach(async () => {
  clearCsrfToken();
  vi.stubGlobal('localStorage', new MemoryStorage());
  vi.stubGlobal('navigator', { onLine: true });
  await wipeOffline();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  resetOfflineNotesState();
  await clearOfflineNoteConflict('n1', 'u1');
  await clearOfflineNoteConflict('n2', 'u1');
  client.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('coalesceNoteQueue', () => {
  it('folds create+patch, keeps trailing structural patch, and drops create+delete', () => {
    let q: StoredNoteMutation[] = [];
    q = coalesceNoteQueue(
      q,
      mut('1', 1, {
        kind: 'create',
        noteId: 'n-new',
        body: { id: 'n-new', title: 'Draft', body: 'Hello', tags: [], pinned: false },
      }),
    );
    q = coalesceNoteQueue(
      q,
      mut('2', 2, {
        kind: 'patch',
        noteId: 'n-new',
        patch: { title: 'Updated', pinned: true },
        baseRevision: R1,
      }),
    );
    expect(q).toHaveLength(1);
    expect(q[0]?.op).toEqual({
      kind: 'create',
      noteId: 'n-new',
      body: { id: 'n-new', title: 'Updated', body: 'Hello', tags: [], pinned: true },
    });

    // Archiving or trashing an unsynced note creates a trailing structural patch without baseRevision.
    q = coalesceNoteQueue(
      q,
      mut('3', 3, {
        kind: 'patch',
        noteId: 'n-new',
        patch: { state: 'archived', body: 'Hello 2' },
        baseRevision: R1,
      }),
    );
    expect(q).toHaveLength(2);
    expect(q[0]?.op).toMatchObject({ kind: 'create', body: { body: 'Hello 2' } });
    expect(q[1]?.op).toEqual({
      kind: 'patch',
      noteId: 'n-new',
      patch: { state: 'archived' },
    });

    // Deleting an unsynced create drops all queued ops for it.
    q = coalesceNoteQueue(q, mut('4', 4, { kind: 'delete', noteId: 'n-new' }));
    expect(q).toEqual([]);
  });

  it('merges patch+patch while preserving the earliest baseRevision and deduplicates task links', () => {
    let q: StoredNoteMutation[] = [];
    q = coalesceNoteQueue(
      q,
      mut('1', 1, {
        kind: 'patch',
        noteId: 'n1',
        patch: { title: 'V2' },
        baseRevision: R1,
      }),
    );
    q = coalesceNoteQueue(
      q,
      mut('2', 2, {
        kind: 'patch',
        noteId: 'n1',
        patch: { body: 'Edited body' },
        baseRevision: R2, // must be ignored in favor of original R1
      }),
    );
    expect(q).toHaveLength(1);
    expect(q[0]?.op).toEqual({
      kind: 'patch',
      noteId: 'n1',
      patch: { title: 'V2', body: 'Edited body' },
      baseRevision: R1,
    });

    q = coalesceNoteQueue(q, mut('3', 3, { kind: 'linkTask', noteId: 'n1', taskId: 't1' }));
    q = coalesceNoteQueue(q, mut('4', 4, { kind: 'unlinkTask', noteId: 'n1', taskId: 't1' }));
    expect(q).toHaveLength(2);
    expect(q[1]?.op).toEqual({ kind: 'unlinkTask', noteId: 'n1', taskId: 't1' });
  });
});

describe('local projection and export availability guards', () => {
  it('applies queue overlays to details and summaries without corrupting base updatedAt', () => {
    const server = makeNote('n1');
    const q = [
      mut('1', 1, {
        kind: 'patch',
        noteId: 'n1',
        patch: { title: 'Offline Title', tags: ['urgent'] },
        baseRevision: R1,
      }),
    ];
    const detail = applyNoteQueueToDetail(server, q, { preserveUpdatedAt: true });
    expect(detail?.title).toBe('Offline Title');
    expect(detail?.tags).toEqual(['urgent']);
    expect(detail?.updatedAt).toBe(R1);

    const summaries = applyNoteQueueToSummaries([server as unknown as NoteSummary], new Map(), q, {
      q: 'offline',
      tag: 'urgent',
      state: 'active',
    });
    expect(summaries.map((s) => s.id)).toEqual(['n1']);
  });

  it('disables export URLs while offline or pending sync', () => {
    expect(noteExportAvailability('n1', 'md', { dirty: false, saving: false })).toEqual({
      href: '/api/v1/notes/n1/export?format=md',
      disabled: false,
    });
    expect(
      noteExportAvailability('n1', 'pdf', { dirty: false, saving: false, offline: true }),
    ).toEqual({ href: null, disabled: true });
    expect(
      noteExportAvailability('n1', 'docx', { dirty: false, saving: false, pendingSync: true }),
    ).toEqual({ href: null, disabled: true });
  });
});

describe('offline notes create/edit -> online flush & 409 conflict preservation', () => {
  it('creates and edits offline, then calls ensureCsrf() before flushing FIFO', async () => {
    await setOfflineEnabled(true);
    localStorage.setItem('bokydo.offline.user', 'u1');
    vi.stubGlobal('navigator', { onLine: false });

    const noteId = '22222222-2222-4222-8222-222222222222';
    const created = await createNoteOffline(
      { id: noteId, title: 'Offline Draft', body: '', tags: [], pinned: false },
      'u1',
    );
    expect(created.queued).toBe(true);

    const edited = await patchNoteOffline(
      noteId,
      { body: 'Added paragraph', expectedUpdatedAt: created.note.updatedAt },
      { userId: 'u1', currentNote: created.note },
    );
    expect(edited.queued).toBe(true);
    expect(edited.note.body).toBe('Added paragraph');

    const loaded = await fetchNoteOffline(noteId, 'u1');
    expect(loaded.body).toBe('Added paragraph');
    const list = await fetchNotePageOffline({ state: 'active', tag: null, q: '' }, null, 'u1');
    expect(list.notes.map((n) => n.id)).toEqual([noteId]);

    const queue = await readNoteQueue('u1');
    expect(queue).toHaveLength(1);
    expect(queue[0]?.op).toMatchObject({ kind: 'create', body: { body: 'Added paragraph' } });

    // Reconnect online with no CSRF token yet
    vi.stubGlobal('navigator', { onLine: true });
    const calls: { method: string; url: string; csrf: string | null }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);
        calls.push({ method, url, csrf: headers.get(CSRF_HEADER) });
        if (url === '/api/v1/auth/session') {
          return new Response(JSON.stringify({ user: { id: 'u1' }, csrfToken: 'csrf-notes' }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({
            note: makeNote(noteId, {
              title: 'Offline Draft',
              body: 'Added paragraph',
              updatedAt: R3,
            }),
          }),
          { status: 201 },
        );
      }),
    );

    await flushNoteQueue('u1', client);
    expect(calls[0]).toEqual({ method: 'GET', url: '/api/v1/auth/session', csrf: null });
    expect(calls[1]?.method).toBe('POST');
    expect(calls[1]?.csrf).toBe('csrf-notes');
    expect(await readNoteQueue('u1')).toEqual([]);
  });

  it('halts flush for a note hitting 409 stale_revision without losing edits while flushing other notes', async () => {
    await setOfflineEnabled(true);
    localStorage.setItem('bokydo.offline.user', 'u1');
    await writeOfflineNote('u1', makeNote('n1', { updatedAt: R1 }));
    await writeOfflineNote('u1', makeNote('n2', { updatedAt: R1 }));

    vi.stubGlobal('navigator', { onLine: false });
    await patchNoteOffline(
      'n1',
      { body: 'Local conflicted edit', expectedUpdatedAt: R1 },
      { userId: 'u1' },
    );
    await patchNoteOffline(
      'n2',
      { body: 'Local clean edit', expectedUpdatedAt: R1 },
      { userId: 'u1' },
    );

    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/auth/session') {
          return new Response(JSON.stringify({ user: { id: 'u1' }, csrfToken: 'csrf-notes' }), {
            status: 200,
          });
        }
        if (url.endsWith('/n1')) {
          return new Response(JSON.stringify({ error: 'stale_revision', updatedAt: R2 }), {
            status: 409,
          });
        }
        return new Response(
          JSON.stringify({ note: makeNote('n2', { body: 'Local clean edit', updatedAt: R3 }) }),
          { status: 200 },
        );
      }),
    );

    await flushNoteQueue('u1', client);

    // n1 halted with conflict intact; n2 succeeded and cleared!
    const conflict = getOfflineNoteConflict('n1');
    expect(conflict).toEqual({
      noteId: 'n1',
      localPatch: { body: 'Local conflicted edit' },
      baseRevision: R1,
      serverUpdatedAt: R2,
    });
    const remaining = await readNoteQueue('u1');
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.op).toMatchObject({ kind: 'patch', noteId: 'n1', baseRevision: R1 });

    // Resolving clears both the in-memory conflict and IDB queued patch.
    await clearOfflineNoteConflict('n1', 'u1');
    expect(getOfflineNoteConflict('n1')).toBeUndefined();
    expect(await readNoteQueue('u1')).toEqual([]);
  });

  it('preserves concurrent edits arriving while a PATCH is mid-flight and advances baseRevision', async () => {
    await setOfflineEnabled(true);
    localStorage.setItem('bokydo.offline.user', 'u1');
    await writeOfflineNote('u1', makeNote('n1', { body: 'Initial', updatedAt: R1 }));

    vi.stubGlobal('navigator', { onLine: false });
    await patchNoteOffline('n1', { body: 'Edit 1', expectedUpdatedAt: R1 }, { userId: 'u1' });

    let releaseFirstPatch!: () => void;
    const firstPatchStarted = new Promise<void>((resolveStarted) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (url === '/api/v1/auth/session') {
            return new Response(JSON.stringify({ user: { id: 'u1' }, csrfToken: 'csrf-notes' }), {
              status: 200,
            });
          }
          const rawBody = typeof init?.body === 'string' ? init.body : '{}';
          const parsed = JSON.parse(rawBody) as { body?: string; expectedUpdatedAt?: string };
          sentBodies.push({ method, body: parsed });
          if (sentBodies.length === 1) {
            resolveStarted();
            await new Promise<void>((resolveGate) => {
              releaseFirstPatch = resolveGate;
            });
            return new Response(
              JSON.stringify({ note: makeNote('n1', { body: 'Edit 1', updatedAt: R2 }) }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({ note: makeNote('n1', { body: 'Edit 2', updatedAt: R3 }) }),
            { status: 200 },
          );
        }),
      );
    });
    const sentBodies: { method: string; body: { body?: string; expectedUpdatedAt?: string } }[] =
      [];

    vi.stubGlobal('navigator', { onLine: true });
    const flushPromise = flushNoteQueue('u1', client);
    await firstPatchStarted;

    // Simulate a second local edit queued while the first PATCH HTTP call is still open.
    vi.stubGlobal('navigator', { onLine: false });
    await patchNoteOffline('n1', { body: 'Edit 2', expectedUpdatedAt: R1 }, { userId: 'u1' });
    vi.stubGlobal('navigator', { onLine: true });

    releaseFirstPatch();
    await flushPromise;

    expect(sentBodies).toEqual([
      { method: 'PATCH', body: { body: 'Edit 1', expectedUpdatedAt: R1 } },
      { method: 'PATCH', body: { body: 'Edit 2', expectedUpdatedAt: R2 } },
    ]);
    expect(await readNoteQueue('u1')).toEqual([]);
    expect(getOfflineNoteConflict('n1')).toBeUndefined();
  });

  it('clears in-memory conflicts via resetOfflineNotesState', async () => {
    await setOfflineEnabled(true);
    localStorage.setItem('bokydo.offline.user', 'u1');
    await writeOfflineNote('u1', makeNote('n1', { updatedAt: R1 }));

    vi.stubGlobal('navigator', { onLine: false });
    await patchNoteOffline('n1', { body: 'Conflicted', expectedUpdatedAt: R1 }, { userId: 'u1' });

    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === '/api/v1/auth/session') {
          return new Response(JSON.stringify({ user: { id: 'u1' }, csrfToken: 'csrf-notes' }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ error: 'stale_revision', updatedAt: R2 }), {
          status: 409,
        });
      }),
    );

    await flushNoteQueue('u1', client);
    expect(getOfflineNoteConflict('n1')).toBeDefined();

    resetOfflineNotesState();
    expect(getOfflineNoteConflict('n1')).toBeUndefined();
  });
});
