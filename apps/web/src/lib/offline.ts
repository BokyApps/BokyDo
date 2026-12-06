import type {
  Command,
  HabitPeriod,
  HabitsResponse,
  Note,
  NoteCreateRequest,
  NotePatch,
} from '@bokydo/shared';
import {
  deserializeState,
  serializeState,
  type SerializedState,
  type SyncSnapshot,
} from '@bokydo/sync-client';

/**
 * The opt-in offline copy: confirmed sync state, cached habits/notes, and pending offline queues,
 * stored per user id in IndexedDB `bokydo-offline` (schema v2). It is off by default and only
 * ever written while "Keep a copy on this device" is enabled; turning it off, or signing out,
 * deletes everything. The flag and remembered user id live in localStorage (cleared on sign-out).
 */
const DB_NAME = 'bokydo-offline';
const DB_VERSION = 2;
const ENABLED_KEY = 'bokydo.offline';
const USER_KEY = 'bokydo.offline.user';

export const OFFLINE_STORES = {
  snapshots: 'snapshots',
  habits: 'habits',
  habitQueue: 'habit_queue',
  noteLists: 'note_lists',
  noteDetails: 'note_details',
  noteQueue: 'note_queue',
} as const;

export const MAX_CACHED_NOTES = 200;

interface StoredSnapshot {
  userId: string;
  state: SerializedState;
  queue: Command[];
  cursor: string | null;
}

export interface StoredHabits {
  userId: string;
  data: HabitsResponse;
}

export type HabitQueueOp =
  | {
      kind: 'create';
      habitId: string;
      input: { id: string; name: string; period: HabitPeriod; target: number };
    }
  | {
      kind: 'patch';
      habitId: string;
      patch: { name?: string; period?: HabitPeriod; target?: number };
    }
  | { kind: 'delete'; habitId: string }
  | { kind: 'checkIn'; habitId: string; date: string; completed: boolean };

export interface StoredHabitMutation {
  id: string;
  userId: string;
  seq: number;
  createdAt: string;
  op: HabitQueueOp;
}

export interface StoredNoteList<T = unknown> {
  key: string;
  userId: string;
  bucket: string;
  data: T;
  updatedAt: number;
}

export interface StoredNoteDetail {
  key: string;
  userId: string;
  noteId: string;
  note: Note;
  accessedAt: number;
}

export type NoteQueueOp =
  | { kind: 'create'; noteId: string; body: NoteCreateRequest }
  | { kind: 'patch'; noteId: string; patch: NotePatch; baseRevision?: string }
  | { kind: 'delete'; noteId: string }
  | { kind: 'linkTask'; noteId: string; taskId: string }
  | { kind: 'unlinkTask'; noteId: string; taskId: string };

export interface StoredNoteMutation {
  id: string;
  userId: string;
  seq: number;
  createdAt: string;
  op: NoteQueueOp;
}

const openConnections = new Set<IDBDatabase>();

const storage = (): Storage | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

export function offlineEnabled(): boolean {
  return storage()?.getItem(ENABLED_KEY) === '1';
}

/** Turn the setting on or off; off deletes everything it had stored. */
export async function setOfflineEnabled(on: boolean): Promise<void> {
  const store = storage();
  if (on) store?.setItem(ENABLED_KEY, '1');
  else store?.removeItem(ENABLED_KEY);
  if (!on) await wipeOffline();
}

export function rememberedUser(): string | null {
  return storage()?.getItem(USER_KEY) ?? null;
}

const hasIndexedDb = () => typeof indexedDB !== 'undefined';

function ensureUserIndexStore(
  db: IDBDatabase,
  name: string,
  keyPath: string,
  tx: IDBTransaction | null,
): void {
  if (!db.objectStoreNames.contains(name)) {
    const store = db.createObjectStore(name, { keyPath });
    store.createIndex('byUser', 'userId', { unique: false });
    return;
  }
  if (tx) {
    const store = tx.objectStore(name);
    if (!store.indexNames.contains('byUser')) {
      store.createIndex('byUser', 'userId', { unique: false });
    }
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      const tx = request.transaction;
      if (!db.objectStoreNames.contains(OFFLINE_STORES.snapshots)) {
        db.createObjectStore(OFFLINE_STORES.snapshots, { keyPath: 'userId' });
      }
      if (!db.objectStoreNames.contains(OFFLINE_STORES.habits)) {
        db.createObjectStore(OFFLINE_STORES.habits, { keyPath: 'userId' });
      }
      ensureUserIndexStore(db, OFFLINE_STORES.habitQueue, 'id', tx);
      ensureUserIndexStore(db, OFFLINE_STORES.noteLists, 'key', tx);
      ensureUserIndexStore(db, OFFLINE_STORES.noteDetails, 'key', tx);
      ensureUserIndexStore(db, OFFLINE_STORES.noteQueue, 'id', tx);
    };
    request.onblocked = () => reject(new Error('IndexedDB upgrade blocked'));
    request.onsuccess = () => {
      const db = request.result;
      openConnections.add(db);
      db.onversionchange = () => {
        openConnections.delete(db);
        db.close();
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });
}

function closeOpenConnections(): void {
  for (const db of openConnections) {
    try {
      db.close();
    } catch {
      // ignore already-closed connections
    }
  }
  openConnections.clear();
}

function runTx<T>(
  storeNames: string | string[],
  mode: IDBTransactionMode,
  execute: (tx: IDBTransaction) => IDBRequest<T> | undefined,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(storeNames, mode);
        let req: IDBRequest<T> | undefined;
        try {
          req = execute(tx);
        } catch (err) {
          openConnections.delete(db);
          db.close();
          reject(err);
          return;
        }
        tx.oncomplete = () => {
          openConnections.delete(db);
          db.close();
          resolve(req ? req.result : (undefined as T));
        };
        tx.onerror = () => {
          openConnections.delete(db);
          db.close();
          reject(tx.error);
        };
        tx.onabort = () => {
          openConnections.delete(db);
          db.close();
          reject(tx.error);
        };
      }),
  );
}

function transact<T>(
  storeName: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return runTx(storeName, mode, (tx) => run(tx.objectStore(storeName)));
}

function deleteDatabase(): Promise<void> {
  closeOpenConnections();
  return new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
}

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? (err as { name?: unknown }).name : undefined;
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED';
}

// ---------------------------------------------------------------------------------------------
// Tasks sync snapshot (`snapshots`)
// ---------------------------------------------------------------------------------------------

/** The snapshot for the remembered user, or null when the setting is off or nothing was stored. */
export async function readOffline(): Promise<SyncSnapshot | null> {
  if (!offlineEnabled() || !hasIndexedDb()) return null;
  const userId = rememberedUser();
  if (!userId) return null;
  const stored = await transact<StoredSnapshot | undefined>(
    OFFLINE_STORES.snapshots,
    'readonly',
    (store) => store.get(userId),
  ).catch(() => undefined);
  if (!stored || stored.userId !== userId) return null;
  return {
    state: deserializeState(stored.state),
    queue: stored.queue,
    cursor: stored.cursor,
  };
}

/** Persist the current snapshot for a user (no-op unless the setting is on). */
export async function writeOffline(userId: string, snapshot: SyncSnapshot): Promise<void> {
  if (!offlineEnabled() || !hasIndexedDb() || !snapshot.state.user) return;
  const record: StoredSnapshot = {
    userId,
    state: serializeState(snapshot.state),
    queue: snapshot.queue,
    cursor: snapshot.cursor,
  };
  await transact(OFFLINE_STORES.snapshots, 'readwrite', (store) => store.put(record)).catch(
    () => undefined,
  );
  storage()?.setItem(USER_KEY, userId);
}

// ---------------------------------------------------------------------------------------------
// Habits (`habits` & `habit_queue`)
// ---------------------------------------------------------------------------------------------

export async function readOfflineHabits(userId: string): Promise<HabitsResponse | null> {
  if (!offlineEnabled() || !hasIndexedDb() || !userId) return null;
  const stored = await transact<StoredHabits | undefined>(
    OFFLINE_STORES.habits,
    'readonly',
    (store) => store.get(userId),
  ).catch(() => undefined);
  return stored && stored.userId === userId ? stored.data : null;
}

export async function writeOfflineHabits(userId: string, data: HabitsResponse): Promise<void> {
  if (!offlineEnabled() || !hasIndexedDb() || !userId) return;
  await transact(OFFLINE_STORES.habits, 'readwrite', (store) => store.put({ userId, data })).catch(
    () => undefined,
  );
  storage()?.setItem(USER_KEY, userId);
}

export async function readHabitQueue(userId: string): Promise<StoredHabitMutation[]> {
  if (!offlineEnabled() || !hasIndexedDb() || !userId) return [];
  const items = await transact<StoredHabitMutation[]>(
    OFFLINE_STORES.habitQueue,
    'readonly',
    (store) => store.index('byUser').getAll(userId),
  ).catch(() => []);
  return items.sort((a, b) => a.seq - b.seq);
}

export async function replaceHabitQueue(
  userId: string,
  items: StoredHabitMutation[],
): Promise<void> {
  if (!offlineEnabled() || !hasIndexedDb() || !userId) return;
  const existingKeys = await transact<IDBValidKey[]>(
    OFFLINE_STORES.habitQueue,
    'readonly',
    (store) => store.index('byUser').getAllKeys(userId),
  ).catch(() => [] as IDBValidKey[]);
  await runTx(OFFLINE_STORES.habitQueue, 'readwrite', (tx) => {
    const store = tx.objectStore(OFFLINE_STORES.habitQueue);
    for (const key of existingKeys) store.delete(key);
    for (const item of items) store.put(item);
  }).catch(() => undefined);
  storage()?.setItem(USER_KEY, userId);
}

// ---------------------------------------------------------------------------------------------
// Notes (`note_lists`, `note_details` LRU, `note_queue`)
// ---------------------------------------------------------------------------------------------

const noteKey = (userId: string, id: string) => `${userId}:${id}`;

export async function readNoteListCache<T>(userId: string, bucket: string): Promise<T | null> {
  if (!offlineEnabled() || !hasIndexedDb() || !userId) return null;
  const record = await transact<StoredNoteList<T> | undefined>(
    OFFLINE_STORES.noteLists,
    'readonly',
    (store) => store.get(noteKey(userId, bucket)),
  ).catch(() => undefined);
  return record && record.userId === userId ? record.data : null;
}

export async function writeNoteListCache<T>(
  userId: string,
  bucket: string,
  data: T,
): Promise<void> {
  if (!offlineEnabled() || !hasIndexedDb() || !userId) return;
  const record: StoredNoteList<T> = {
    key: noteKey(userId, bucket),
    userId,
    bucket,
    data,
    updatedAt: Date.now(),
  };
  await transact(OFFLINE_STORES.noteLists, 'readwrite', (store) => store.put(record)).catch(
    () => undefined,
  );
  storage()?.setItem(USER_KEY, userId);
}

export async function readOfflineNote(userId: string, noteId: string): Promise<Note | null> {
  if (!offlineEnabled() || !hasIndexedDb() || !userId) return null;
  let found: Note | null = null;
  await runTx<StoredNoteDetail | undefined>(OFFLINE_STORES.noteDetails, 'readwrite', (tx) => {
    const store = tx.objectStore(OFFLINE_STORES.noteDetails);
    const req = store.get(noteKey(userId, noteId)) as IDBRequest<StoredNoteDetail | undefined>;
    req.onsuccess = () => {
      const record = req.result;
      if (!record || record.userId !== userId) return;
      found = record.note;
      store.put({ ...record, accessedAt: Date.now() });
    };
    return req;
  }).catch(() => {
    found = null;
  });
  return found;
}

export async function readAllOfflineNotes(userId: string): Promise<Note[]> {
  if (!offlineEnabled() || !hasIndexedDb() || !userId) return [];
  const rows = await transact<StoredNoteDetail[]>(OFFLINE_STORES.noteDetails, 'readonly', (store) =>
    store.index('byUser').getAll(userId),
  ).catch(() => []);
  return rows.map((row) => row.note);
}

async function evictNotesForUser(
  userId: string,
  countOrKeep: { maxEntries: number } | { evictFraction: number; excludeNoteId?: string },
): Promise<void> {
  const rows = await transact<StoredNoteDetail[]>(OFFLINE_STORES.noteDetails, 'readonly', (store) =>
    store.index('byUser').getAll(userId),
  ).catch(() => []);
  if (rows.length === 0) return;
  const sorted = [...rows].sort((a, b) => a.accessedAt - b.accessedAt);
  let toDelete: StoredNoteDetail[];
  if ('maxEntries' in countOrKeep) {
    const excess = sorted.length - countOrKeep.maxEntries;
    if (excess <= 0) return;
    toDelete = sorted.slice(0, excess);
  } else {
    const candidates = countOrKeep.excludeNoteId
      ? sorted.filter((row) => row.noteId !== countOrKeep.excludeNoteId)
      : sorted;
    const count = Math.max(1, Math.ceil(candidates.length * countOrKeep.evictFraction));
    toDelete = candidates.slice(0, count);
  }
  if (toDelete.length === 0) return;
  await runTx(OFFLINE_STORES.noteDetails, 'readwrite', (tx) => {
    const store = tx.objectStore(OFFLINE_STORES.noteDetails);
    for (const row of toDelete) store.delete(row.key);
  }).catch(() => undefined);
}

export async function writeOfflineNote(
  userId: string,
  note: Note,
  opts?: { maxEntries?: number; accessedAt?: number },
): Promise<void> {
  if (!offlineEnabled() || !hasIndexedDb() || !userId) return;
  const record: StoredNoteDetail = {
    key: noteKey(userId, note.id),
    userId,
    noteId: note.id,
    note,
    accessedAt: opts?.accessedAt ?? Date.now(),
  };
  try {
    await transact(OFFLINE_STORES.noteDetails, 'readwrite', (store) => store.put(record));
  } catch (err) {
    if (!isQuotaError(err)) return;
    // Evict oldest 25% of cached note bodies on quota pressure and retry once.
    await evictNotesForUser(userId, { evictFraction: 0.25, excludeNoteId: note.id });
    await transact(OFFLINE_STORES.noteDetails, 'readwrite', (store) => store.put(record)).catch(
      () => undefined,
    );
  }
  storage()?.setItem(USER_KEY, userId);
  await evictNotesForUser(userId, { maxEntries: opts?.maxEntries ?? MAX_CACHED_NOTES });
}

export async function deleteOfflineNote(userId: string, noteId: string): Promise<void> {
  if (!offlineEnabled() || !hasIndexedDb() || !userId) return;
  await transact(OFFLINE_STORES.noteDetails, 'readwrite', (store) =>
    store.delete(noteKey(userId, noteId)),
  ).catch(() => undefined);
}

export async function readNoteQueue(userId: string): Promise<StoredNoteMutation[]> {
  if (!offlineEnabled() || !hasIndexedDb() || !userId) return [];
  const items = await transact<StoredNoteMutation[]>(
    OFFLINE_STORES.noteQueue,
    'readonly',
    (store) => store.index('byUser').getAll(userId),
  ).catch(() => []);
  return items.sort((a, b) => a.seq - b.seq);
}

export async function replaceNoteQueue(userId: string, items: StoredNoteMutation[]): Promise<void> {
  if (!offlineEnabled() || !hasIndexedDb() || !userId) return;
  const existingKeys = await transact<IDBValidKey[]>(
    OFFLINE_STORES.noteQueue,
    'readonly',
    (store) => store.index('byUser').getAllKeys(userId),
  ).catch(() => [] as IDBValidKey[]);
  await runTx(OFFLINE_STORES.noteQueue, 'readwrite', (tx) => {
    const store = tx.objectStore(OFFLINE_STORES.noteQueue);
    for (const key of existingKeys) store.delete(key);
    for (const item of items) store.put(item);
  }).catch(() => undefined);
  storage()?.setItem(USER_KEY, userId);
}

// ---------------------------------------------------------------------------------------------
// Maintenance (`pruneOffline` across all 6 stores & `wipeOffline`)
// ---------------------------------------------------------------------------------------------

async function pruneUserStore(
  storeName: string,
  keepUserId: string,
  keyOf: (record: { userId: string } & Record<string, unknown>) => IDBValidKey,
): Promise<void> {
  const rows = await transact<Array<{ userId: string } & Record<string, unknown>>>(
    storeName,
    'readonly',
    (store) => store.getAll(),
  ).catch(() => []);
  const staleKeys = rows.filter((row) => row.userId !== keepUserId).map(keyOf);
  if (staleKeys.length === 0) return;
  await runTx(storeName, 'readwrite', (tx) => {
    const store = tx.objectStore(storeName);
    for (const key of staleKeys) store.delete(key);
  }).catch(() => undefined);
}

/** Delete every stored user except the one just signed in (a different user on a shared browser). */
export async function pruneOffline(keepUserId: string): Promise<void> {
  if (!offlineEnabled() || !hasIndexedDb()) return;
  await Promise.all([
    pruneUserStore(OFFLINE_STORES.snapshots, keepUserId, (r) => r.userId),
    pruneUserStore(OFFLINE_STORES.habits, keepUserId, (r) => r.userId),
    pruneUserStore(OFFLINE_STORES.habitQueue, keepUserId, (r) => String(r.id)),
    pruneUserStore(OFFLINE_STORES.noteLists, keepUserId, (r) => String(r.key)),
    pruneUserStore(OFFLINE_STORES.noteDetails, keepUserId, (r) => String(r.key)),
    pruneUserStore(OFFLINE_STORES.noteQueue, keepUserId, (r) => String(r.id)),
  ]);
  storage()?.setItem(USER_KEY, keepUserId);
}

/** Forget the device's offline copy: the database, the remembered user and the opt-in flag. */
export async function wipeOffline(): Promise<void> {
  storage()?.removeItem(USER_KEY);
  storage()?.removeItem(ENABLED_KEY);
  if (hasIndexedDb()) await deleteDatabase();
}
