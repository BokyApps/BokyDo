import 'fake-indexeddb/auto';
import type { HabitsResponse, HabitSummary } from '@bokydo/shared';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CSRF_HEADER } from '@bokydo/shared';
import { clearCsrfToken } from './api.js';
import { addDays } from './dates.js';
import {
  checkInHabitOffline,
  coalesceHabitQueue,
  deleteHabitOffline,
  fetchHabits,
  flushHabitQueue,
  habitsQueryKey,
  projectHabits,
  resetOfflineHabitsState,
  saveHabitOffline,
} from './habits.js';
import {
  readHabitQueue,
  setOfflineEnabled,
  wipeOffline,
  writeOfflineHabits,
  type StoredHabitMutation,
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

function makeHistory(today: string, completedDates: string[]): HabitSummary['history'] {
  const set = new Set(completedDates);
  return Array.from({ length: 14 }, (_, idx) => {
    const date = addDays(today, idx - 13);
    return { date, completed: set.has(date) };
  });
}

const makeHabit = (over: Partial<HabitSummary> = {}): HabitSummary => ({
  id: 'h1',
  name: 'Read',
  period: 'day',
  target: 1,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  todayCompleted: false,
  progress: { completed: 0, target: 1, start: '2026-11-14', end: '2026-11-14' },
  streak: { current: 0, unit: 'day' },
  history: makeHistory('2026-11-14', []),
  ...over,
});

const mut = (id: string, seq: number, op: StoredHabitMutation['op']): StoredHabitMutation => ({
  id,
  userId: 'u1',
  seq,
  createdAt: '2026-11-14T10:00:00.000Z',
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

afterEach(() => {
  resetOfflineHabitsState();
  client.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('coalesceHabitQueue', () => {
  it('merges create + patch, drops create + delete, coalesces checkIns, and replaces with delete', () => {
    let q: StoredHabitMutation[] = [];
    q = coalesceHabitQueue(
      q,
      mut('1', 1, {
        kind: 'create',
        habitId: 'h-new',
        input: { id: 'h-new', name: 'Walk', period: 'day', target: 1 },
      }),
    );
    q = coalesceHabitQueue(
      q,
      mut('2', 2, { kind: 'patch', habitId: 'h-new', patch: { name: 'Run' } }),
    );
    expect(q).toHaveLength(1);
    expect(q[0]?.op).toEqual({
      kind: 'create',
      habitId: 'h-new',
      input: { id: 'h-new', name: 'Run', period: 'day', target: 1 },
    });

    // Check-in toggles coalesce per (habitId, date)
    q = coalesceHabitQueue(
      q,
      mut('3', 3, { kind: 'checkIn', habitId: 'h-new', date: '2026-11-14', completed: true }),
    );
    q = coalesceHabitQueue(
      q,
      mut('4', 4, { kind: 'checkIn', habitId: 'h-new', date: '2026-11-14', completed: false }),
    );
    expect(q).toHaveLength(2);
    expect(q[1]?.op).toMatchObject({ kind: 'checkIn', completed: false });

    // Deleting an unsynced create drops all ops for that habit
    q = coalesceHabitQueue(q, mut('5', 5, { kind: 'delete', habitId: 'h-new' }));
    expect(q).toEqual([]);

    // Patching an existing habit then deleting collapses to the single delete
    let q2: StoredHabitMutation[] = [
      mut('6', 6, { kind: 'patch', habitId: 'h1', patch: { name: 'A' } }),
      mut('7', 7, { kind: 'patch', habitId: 'h1', patch: { target: 2 } }),
    ];
    expect(q2[1]?.op).toMatchObject({ kind: 'patch', habitId: 'h1' });
    q2 = coalesceHabitQueue(
      [coalesceHabitQueue([q2[0]!], q2[1]!)[0]!],
      mut('8', 8, { kind: 'delete', habitId: 'h1' }),
    );
    expect(q2).toHaveLength(1);
    expect(q2[0]?.op).toEqual({ kind: 'delete', habitId: 'h1' });
  });
});

describe('projectHabits', () => {
  it('recomputes todayCompleted, 14-day window, and preserves >14d server streak across midnight', () => {
    // All 14 visible days (Nov 1..Nov 14) completed on server; server reports a 20-day streak (6 days before Nov 1).
    const dates = Array.from({ length: 14 }, (_, i) => addDays('2026-11-01', i));
    const cached: HabitsResponse = {
      today: '2026-11-14',
      habits: [
        makeHabit({
          todayCompleted: true,
          streak: { current: 20, unit: 'day' },
          progress: { completed: 1, target: 1, start: '2026-11-14', end: '2026-11-14' },
          history: makeHistory('2026-11-14', dates),
        }),
      ],
    };

    // Midnight rolls forward to 2026-11-15 before user has checked in today -> streak still 20 via Nov 14.
    const nextDay = projectHabits(cached, [], '2026-11-15', 'monday');
    expect(nextDay.today).toBe('2026-11-15');
    expect(nextDay.habits[0]?.todayCompleted).toBe(false);
    expect(nextDay.habits[0]?.streak.current).toBe(20);
    expect(nextDay.habits[0]?.history).toHaveLength(14);
    expect(nextDay.habits[0]?.history[13]).toEqual({ date: '2026-11-15', completed: false });

    // Offline check-in on 2026-11-15 increments streak to 21.
    const checkedIn = projectHabits(
      cached,
      [mut('c1', 1, { kind: 'checkIn', habitId: 'h1', date: '2026-11-15', completed: true })],
      '2026-11-15',
      'monday',
    );
    expect(checkedIn.habits[0]?.todayCompleted).toBe(true);
    expect(checkedIn.habits[0]?.streak.current).toBe(21);

    // Unchecking 2026-11-12 breaks the chain to pre-window days -> streak is 3 (13, 14, 15).
    const broken = projectHabits(
      cached,
      [
        mut('c1', 1, { kind: 'checkIn', habitId: 'h1', date: '2026-11-15', completed: true }),
        mut('c2', 2, { kind: 'checkIn', habitId: 'h1', date: '2026-11-12', completed: false }),
      ],
      '2026-11-15',
      'monday',
    );
    expect(broken.habits[0]?.streak.current).toBe(3);
  });

  it('computes weekly progress honoring weekStart', () => {
    // 2026-11-15 is a Sunday. Under monday weekStart, Monday is 2026-11-09; under sunday, week starts 2026-11-15.
    const cached: HabitsResponse = {
      today: '2026-11-15',
      habits: [
        makeHabit({
          period: 'week',
          target: 3,
          streak: { current: 1, unit: 'week' },
          history: makeHistory('2026-11-15', ['2026-11-10', '2026-11-12', '2026-11-15']),
        }),
      ],
    };
    const mondayStart = projectHabits(cached, [], '2026-11-15', 'monday');
    expect(mondayStart.habits[0]?.progress).toEqual({
      completed: 3,
      target: 3,
      start: '2026-11-09',
      end: '2026-11-15',
    });
    expect(mondayStart.habits[0]?.streak.current).toBe(1);

    const sundayStart = projectHabits(cached, [], '2026-11-15', 'sunday');
    expect(sundayStart.habits[0]?.progress).toEqual({
      completed: 1,
      target: 3,
      start: '2026-11-15',
      end: '2026-11-21',
    });
  });
});

describe('offline habits round-trip and flush', () => {
  it('queues create/check-in offline, reads from IDB, and calls ensureCsrf() before FIFO replay', async () => {
    await setOfflineEnabled(true);
    await writeOfflineHabits('u1', {
      today: '2026-11-14',
      habits: [makeHabit({ id: 'h-existing', name: 'Stretch' })],
    });
    vi.stubGlobal('navigator', { onLine: false });

    const cached = await fetchHabits('u1', '2026-11-14', 'monday');
    expect(cached.habits.map((h) => h.name)).toEqual(['Stretch']);

    const newId = '11111111-1111-4111-8111-111111111111';
    const created = await saveHabitOffline(
      {
        body: { id: newId, name: 'Meditate', period: 'day', target: 1 },
        userId: 'u1',
        today: '2026-11-14',
        weekStart: 'monday',
      },
      client,
    );
    expect(created.queued).toBe(true);

    await checkInHabitOffline(
      {
        habitId: newId,
        date: '2026-11-14',
        completed: true,
        userId: 'u1',
        today: '2026-11-14',
        weekStart: 'monday',
      },
      client,
    );
    await deleteHabitOffline(
      { habitId: 'h-existing', userId: 'u1', today: '2026-11-14', weekStart: 'monday' },
      client,
    );

    const projected = client.getQueryData<HabitsResponse>(habitsQueryKey);
    expect(projected?.habits.map((h) => h.name)).toEqual(['Meditate']);
    expect(projected?.habits[0]?.todayCompleted).toBe(true);
    expect(await readHabitQueue('u1')).toHaveLength(3);

    // Come back online with csrfToken === null (cold startup)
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
          return new Response(JSON.stringify({ user: { id: 'u1' }, csrfToken: 'csrf-fresh' }), {
            status: 200,
          });
        }
        if (method === 'POST' && url === '/api/v1/habits') {
          // Verify idempotent 409 id_conflict is accepted as already committed
          return new Response(JSON.stringify({ error: 'id_conflict' }), { status: 409 });
        }
        if (method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({ habit: makeHabit({ id: newId, name: 'Meditate' }) }), {
          status: 200,
        });
      }),
    );

    await flushHabitQueue('u1', client);
    expect(calls[0]).toEqual({ method: 'GET', url: '/api/v1/auth/session', csrf: null });
    expect(calls.slice(1).map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST /api/v1/habits',
      `PUT /api/v1/habits/${newId}/check-ins/2026-11-14`,
      'DELETE /api/v1/habits/h-existing',
    ]);
    expect(calls.slice(1).every((c) => c.csrf === 'csrf-fresh')).toBe(true);
    expect(await readHabitQueue('u1')).toEqual([]);
  });

  it('halts flush on 401 and keeps pending queue intact', async () => {
    await setOfflineEnabled(true);
    vi.stubGlobal('navigator', { onLine: false });
    await checkInHabitOffline(
      {
        habitId: 'h1',
        date: '2026-11-14',
        completed: true,
        userId: 'u1',
        today: '2026-11-14',
        weekStart: 'monday',
      },
      client,
    );

    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 })),
    );
    await flushHabitQueue('u1', client);
    expect(await readHabitQueue('u1')).toHaveLength(1);
  });

  it('preserves concurrent check-ins arriving while a habit op is mid-flight and resets in-memory state', async () => {
    await setOfflineEnabled(true);
    await writeOfflineHabits('u1', {
      today: '2026-11-14',
      habits: [makeHabit({ id: 'h1', name: 'Read' })],
    });

    vi.stubGlobal('navigator', { onLine: false });
    await checkInHabitOffline(
      {
        habitId: 'h1',
        date: '2026-11-14',
        completed: true,
        userId: 'u1',
        today: '2026-11-14',
        weekStart: 'monday',
      },
      client,
    );

    const putBodies: { completed?: boolean }[] = [];
    let releaseFirstPut!: () => void;
    const firstPutStarted = new Promise<void>((resolveStarted) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url === '/api/v1/auth/session') {
            return new Response(JSON.stringify({ user: { id: 'u1' }, csrfToken: 'csrf-fresh' }), {
              status: 200,
            });
          }
          const rawBody = typeof init?.body === 'string' ? init.body : '{}';
          const parsed = JSON.parse(rawBody) as { completed?: boolean };
          putBodies.push(parsed);
          if (putBodies.length === 1) {
            resolveStarted();
            await new Promise<void>((resolveGate) => {
              releaseFirstPut = resolveGate;
            });
          }
          return new Response(
            JSON.stringify({
              habit: makeHabit({ id: 'h1', todayCompleted: Boolean(parsed.completed) }),
            }),
            { status: 200 },
          );
        }),
      );
    });

    vi.stubGlobal('navigator', { onLine: true });
    const flushPromise = flushHabitQueue('u1', client);
    await firstPutStarted;

    // Toggle check-in while the first PUT is still open.
    vi.stubGlobal('navigator', { onLine: false });
    await checkInHabitOffline(
      {
        habitId: 'h1',
        date: '2026-11-14',
        completed: false,
        userId: 'u1',
        today: '2026-11-14',
        weekStart: 'monday',
      },
      client,
    );
    vi.stubGlobal('navigator', { onLine: true });

    releaseFirstPut();
    await flushPromise;

    expect(putBodies).toEqual([{ completed: true }, { completed: false }]);
    expect(await readHabitQueue('u1')).toEqual([]);

    resetOfflineHabitsState();
    await flushHabitQueue('u1', client);
    expect(putBodies).toEqual([{ completed: true }, { completed: false }]);
  });
});
