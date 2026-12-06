import 'fake-indexeddb/auto';
import {
  DEFAULT_PREFERENCES,
  type Command,
  type HabitsResponse,
  type Note,
  type Task,
} from '@bokydo/shared';
import { emptyState, serializeState, type SyncSnapshot } from '@bokydo/sync-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  offlineEnabled,
  pruneOffline,
  readAllOfflineNotes,
  readHabitQueue,
  readNoteListCache,
  readNoteQueue,
  readOffline,
  readOfflineHabits,
  readOfflineNote,
  replaceHabitQueue,
  replaceNoteQueue,
  setOfflineEnabled,
  wipeOffline,
  writeNoteListCache,
  writeOffline,
  writeOfflineHabits,
  writeOfflineNote,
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

const user = (id: string) => ({
  id,
  username: id,
  isAdmin: false,
  inboxProjectId: 'inbox',
  preferences: DEFAULT_PREFERENCES,
  timeZone: 'UTC',
});

const task = (id: string, content: string): Task => ({
  id,
  projectId: 'inbox',
  sectionId: null,
  parentId: null,
  content,
  description: '',
  priority: 4,
  due: null,
  deadline: null,
  durationMinutes: null,
  labels: [],
  assigneeId: null,
  assignedById: null,
  childOrder: 'a0',
  isCompleted: false,
  completedAt: null,
  createdById: 'u1',
  createdAt: '',
  updatedAt: '',
});

const command: Command = {
  type: 'task_add',
  uuid: '00000000-0000-4000-8000-000000000001',
  args: { id: 'queued', content: 'written offline' },
};

function snapshot(id: string): SyncSnapshot {
  const state = emptyState();
  state.user = user(id);
  state.tasks = new Map([[`t-${id}`, task(`t-${id}`, `task for ${id}`)]]);
  return { state, queue: [command], cursor: '42' };
}

beforeEach(async () => {
  vi.stubGlobal('localStorage', new MemoryStorage());
  await wipeOffline();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const sampleNote = (id: string, title = id): Note => ({
  id,
  title,
  body: `Body of ${id}`,
  tags: ['tag'],
  state: 'active',
  pinned: false,
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-01T10:00:00.000Z',
  trashedAt: null,
  snippet: '',
  preview: [],
  backlinks: [],
  linkedTasks: [],
  files: [],
});

const sampleHabits = (name = 'Water'): HabitsResponse => ({
  today: '2026-11-01',
  habits: [
    {
      id: 'h1',
      name,
      period: 'day',
      target: 1,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      todayCompleted: false,
      progress: { completed: 0, target: 1, start: '2026-11-01', end: '2026-11-01' },
      streak: { current: 0, unit: 'day' },
      history: [{ date: '2026-11-01', completed: false }],
    },
  ],
});

describe('offline copy', () => {
  it('round-trips the confirmed state and queue for a user', async () => {
    await setOfflineEnabled(true);
    await writeOffline('u1', snapshot('u1'));
    const restored = await readOffline();
    expect(restored?.cursor).toBe('42');
    expect(restored?.queue).toEqual([command]);
    expect(restored?.state.user?.id).toBe('u1');
    expect(restored?.state.tasks.get('t-u1')).toMatchObject({ content: 'task for u1' });
  });

  it('stays off, and writes nothing, until the setting is turned on', async () => {
    expect(offlineEnabled()).toBe(false);
    await writeOffline('u1', snapshot('u1'));
    await writeOfflineHabits('u1', sampleHabits());
    await writeOfflineNote('u1', sampleNote('n1'));
    expect(await readOffline()).toBeNull();
    expect(await readOfflineHabits('u1')).toBeNull();
    expect(await readOfflineNote('u1', 'n1')).toBeNull();
  });

  it('turning the setting off deletes the copy', async () => {
    await setOfflineEnabled(true);
    await writeOffline('u1', snapshot('u1'));
    await writeOfflineHabits('u1', sampleHabits());
    await writeOfflineNote('u1', sampleNote('n1'));
    expect(await readOffline()).not.toBeNull();
    await setOfflineEnabled(false);
    expect(offlineEnabled()).toBe(false);
    expect(await readOffline()).toBeNull();
    expect(await readOfflineHabits('u1')).toBeNull();
    expect(await readOfflineNote('u1', 'n1')).toBeNull();
  });

  it('upgrades a v1 database to v2 without losing snapshots', async () => {
    const snap = snapshot('u1');
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('bokydo-offline', 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('snapshots', { keyPath: 'userId' });
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('snapshots', 'readwrite');
        tx.objectStore('snapshots').put({
          userId: 'u1',
          state: serializeState(snap.state),
          queue: snap.queue,
          cursor: snap.cursor,
        });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });
    localStorage.setItem('bokydo.offline', '1');
    localStorage.setItem('bokydo.offline.user', 'u1');

    const restored = await readOffline();
    expect(restored?.cursor).toBe('42');
    expect(restored?.state.tasks.get('t-u1')).toMatchObject({ content: 'task for u1' });
    await writeOfflineHabits('u1', sampleHabits('Upgraded'));
    expect((await readOfflineHabits('u1'))?.habits[0]?.name).toBe('Upgraded');
  });

  it('enforces LRU eviction on note_details above maxEntries and on QuotaExceededError', async () => {
    await setOfflineEnabled(true);
    await writeOfflineNote('u1', sampleNote('n1'), { maxEntries: 3, accessedAt: 100 });
    await writeOfflineNote('u1', sampleNote('n2'), { maxEntries: 3, accessedAt: 200 });
    await writeOfflineNote('u1', sampleNote('n3'), { maxEntries: 3, accessedAt: 300 });
    await writeOfflineNote('u1', sampleNote('n4'), { maxEntries: 3, accessedAt: 400 });

    const kept = (await readAllOfflineNotes('u1')).map((n) => n.id).sort();
    expect(kept).toEqual(['n2', 'n3', 'n4']);

    const origPut = IDBObjectStore.prototype.put;
    let thrown = false;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value,
      key,
    ) {
      if (!thrown && this.name === 'note_details') {
        thrown = true;
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return origPut.call(this, value, key);
    });

    await writeOfflineNote('u1', sampleNote('n5'), { maxEntries: 10, accessedAt: 500 });
    const afterQuota = (await readAllOfflineNotes('u1')).map((n) => n.id).sort();
    expect(afterQuota).toEqual(['n3', 'n4', 'n5']);
  });

  it('keeps only the signed-in user across all 6 stores when another user signs in', async () => {
    await setOfflineEnabled(true);
    await writeOffline('u1', snapshot('u1'));
    await writeOffline('u2', snapshot('u2'));
    await writeOfflineHabits('u1', sampleHabits('U1 habit'));
    await writeOfflineHabits('u2', sampleHabits('U2 habit'));
    await replaceHabitQueue('u1', [
      { id: 'hq1', userId: 'u1', seq: 1, createdAt: '', op: { kind: 'delete', habitId: 'h1' } },
    ]);
    await replaceHabitQueue('u2', [
      { id: 'hq2', userId: 'u2', seq: 1, createdAt: '', op: { kind: 'delete', habitId: 'h2' } },
    ]);
    await writeNoteListCache('u1', 'tags', { tags: [{ tag: 'a', count: 1 }] });
    await writeNoteListCache('u2', 'tags', { tags: [{ tag: 'b', count: 1 }] });
    await writeOfflineNote('u1', sampleNote('n1'));
    await writeOfflineNote('u2', sampleNote('n2'));
    await replaceNoteQueue('u1', [
      { id: 'nq1', userId: 'u1', seq: 1, createdAt: '', op: { kind: 'delete', noteId: 'n1' } },
    ]);
    await replaceNoteQueue('u2', [
      { id: 'nq2', userId: 'u2', seq: 1, createdAt: '', op: { kind: 'delete', noteId: 'n2' } },
    ]);

    await pruneOffline('u1');
    expect((await readOffline())?.state.tasks.has('t-u1')).toBe(true);
    expect((await readOfflineHabits('u1'))?.habits[0]?.name).toBe('U1 habit');
    expect(await readOfflineHabits('u2')).toBeNull();
    expect(await readHabitQueue('u2')).toEqual([]);
    expect(await readNoteListCache('u1', 'tags')).not.toBeNull();
    expect(await readNoteListCache('u2', 'tags')).toBeNull();
    expect(await readOfflineNote('u1', 'n1')).not.toBeNull();
    expect(await readOfflineNote('u2', 'n2')).toBeNull();
    expect((await readNoteQueue('u1')).map((x) => x.id)).toEqual(['nq1']);
    expect(await readNoteQueue('u2')).toEqual([]);
  });

  it('wipe deletes the database across all stores', async () => {
    await setOfflineEnabled(true);
    await writeOffline('u1', snapshot('u1'));
    await writeOfflineHabits('u1', sampleHabits());
    await writeOfflineNote('u1', sampleNote('n1'));
    await wipeOffline();
    expect(await readOffline()).toBeNull();
    expect(await readOfflineHabits('u1')).toBeNull();
    expect(await readOfflineNote('u1', 'n1')).toBeNull();
  });
});
