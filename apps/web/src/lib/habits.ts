import type { HabitSummary, HabitsResponse, Preferences } from '@bokydo/shared';
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { ApiError, api, ensureCsrf, isNetworkError } from './api.js';
import { addDays, startOfWeek } from './dates.js';
import {
  offlineEnabled,
  readHabitQueue,
  readOfflineHabits,
  rememberedUser,
  replaceHabitQueue,
  writeOfflineHabits,
  type HabitQueueOp,
  type StoredHabitMutation,
} from './offline.js';
import { isOnline } from './online.js';

export type HabitInput = { id?: string; name: string; period: 'day' | 'week'; target: number };
export const habitsQueryKey = ['habits'] as const;
const pathFor = (id: string) => `/api/v1/habits/${encodeURIComponent(id)}`;

let nextSeq = Date.now();
const takeSeq = () => ++nextSeq;

let queueLock: Promise<unknown> = Promise.resolve();
function withHabitQueueLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = queueLock.then(fn, fn);
  queueLock = next.catch(() => undefined);
  return next;
}

let flushInFlight: Promise<void> | null = null;
let inFlightHabitSeq: number | null = null;

// ---------------------------------------------------------------------------------------------
// Reactive pending-sync counter
// ---------------------------------------------------------------------------------------------

let pendingCount = 0;
const pendingListeners = new Set<() => void>();

function setPendingCount(count: number): void {
  if (pendingCount === count) return;
  pendingCount = count;
  for (const listener of pendingListeners) listener();
}

export function resetOfflineHabitsState(): void {
  inFlightHabitSeq = null;
  flushInFlight = null;
  setPendingCount(0);
}

function subscribePending(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
  };
}

export function usePendingHabitsCount(): number {
  return useSyncExternalStore(
    subscribePending,
    () => pendingCount,
    () => 0,
  );
}

// ---------------------------------------------------------------------------------------------
// Pure queue coalescing & optimistic projection (midnight-safe + >14d streak baseline preserved)
// ---------------------------------------------------------------------------------------------

export function coalesceHabitQueue(
  queue: readonly StoredHabitMutation[],
  next: StoredHabitMutation,
): StoredHabitMutation[] {
  const op = next.op;
  if (op.kind === 'create') {
    return [...queue, next];
  }
  if (op.kind === 'patch') {
    const out = [...queue];
    for (let i = out.length - 1; i >= 0; i--) {
      const item = out[i];
      if (!item || item.op.habitId !== op.habitId) continue;
      if (item.op.kind === 'create') {
        out[i] = {
          ...item,
          op: {
            kind: 'create',
            habitId: item.op.habitId,
            input: { ...item.op.input, ...op.patch },
          },
        };
        return out;
      }
      if (item.op.kind === 'patch') {
        out[i] = {
          ...item,
          op: {
            kind: 'patch',
            habitId: item.op.habitId,
            patch: { ...item.op.patch, ...op.patch },
          },
        };
        return out;
      }
    }
    return [...out, next];
  }
  if (op.kind === 'delete') {
    const hadCreate = queue.some(
      (item) => item.op.habitId === op.habitId && item.op.kind === 'create',
    );
    const filtered = queue.filter((item) => item.op.habitId !== op.habitId);
    return hadCreate ? filtered : [...filtered, next];
  }
  // checkIn: keep latest toggle per (habitId, date)
  return [
    ...queue.filter(
      (item) =>
        !(item.op.kind === 'checkIn' && item.op.habitId === op.habitId && item.op.date === op.date),
    ),
    next,
  ];
}

function periodStartFor(
  date: string,
  period: 'day' | 'week',
  weekStart: Preferences['weekStart'],
): string {
  return period === 'day' ? date : startOfWeek(date, weekStart);
}

function previousPeriodStart(start: string, period: 'day' | 'week'): string {
  return addDays(start, period === 'day' ? -1 : -7);
}

function periodBoundsFor(
  date: string,
  period: 'day' | 'week',
  weekStart: Preferences['weekStart'],
): { start: string; end: string } {
  const start = periodStartFor(date, period, weekStart);
  return { start, end: period === 'day' ? date : addDays(start, 6) };
}

function computeVisibleStreak(
  dates: ReadonlyMap<string, boolean>,
  targetDate: string,
  period: 'day' | 'week',
  target: number,
  weekStart: Preferences['weekStart'],
  earliestCompleteStart: string,
): { count: number; reachedBoundary: boolean } {
  const counts = new Map<string, number>();
  for (const [date, completed] of dates) {
    if (!completed || date > targetDate) continue;
    const key = periodStartFor(date, period, weekStart);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const currentStart = periodStartFor(targetDate, period, weekStart);
  const meets = (start: string) => (counts.get(start) ?? 0) >= target;
  let cursor = meets(currentStart) ? currentStart : previousPeriodStart(currentStart, period);
  let count = 0;
  while (cursor >= earliestCompleteStart && meets(cursor)) {
    count++;
    cursor = previousPeriodStart(cursor, period);
  }
  return { count, reachedBoundary: cursor < earliestCompleteStart };
}

interface WorkingHabit {
  summary: HabitSummary;
  checkIns: Map<string, boolean>;
  earliestHistoryDate: string | null;
  priorBaseline: number;
  allowBaseline: boolean;
}

export function projectHabits(
  response: HabitsResponse,
  queue: readonly StoredHabitMutation[],
  today: string,
  weekStart: Preferences['weekStart'],
): HabitsResponse {
  const cachedToday = response.today || today;
  const order: string[] = [];
  const working = new Map<string, WorkingHabit>();

  for (const habit of response.habits) {
    order.push(habit.id);
    const checkIns = new Map<string, boolean>();
    for (const item of habit.history) {
      checkIns.set(item.date, item.completed);
    }
    const earliest = habit.history[0]?.date ?? null;
    let priorBaseline = 0;
    if (earliest) {
      const earliestComplete =
        habit.period === 'day'
          ? earliest
          : (() => {
              const s = startOfWeek(earliest, weekStart);
              return s < earliest ? addDays(s, 7) : s;
            })();
      const serverVisible = computeVisibleStreak(
        checkIns,
        cachedToday,
        habit.period,
        habit.target,
        weekStart,
        earliestComplete,
      );
      if (serverVisible.reachedBoundary && habit.streak.current > serverVisible.count) {
        priorBaseline = habit.streak.current - serverVisible.count;
      }
    }
    working.set(habit.id, {
      summary: { ...habit },
      checkIns,
      earliestHistoryDate: earliest,
      priorBaseline,
      allowBaseline: true,
    });
  }

  for (const item of queue) {
    const op = item.op;
    if (op.kind === 'create') {
      if (!working.has(op.habitId)) order.push(op.habitId);
      working.set(op.habitId, {
        summary: {
          id: op.habitId,
          name: op.input.name,
          period: op.input.period,
          target: op.input.target,
          createdAt: item.createdAt,
          updatedAt: item.createdAt,
          todayCompleted: false,
          progress: {
            completed: 0,
            target: op.input.target,
            ...periodBoundsFor(today, op.input.period, weekStart),
          },
          streak: { current: 0, unit: op.input.period },
          history: [],
        },
        checkIns: new Map<string, boolean>(),
        earliestHistoryDate: null,
        priorBaseline: 0,
        allowBaseline: false,
      });
    } else if (op.kind === 'patch') {
      const entry = working.get(op.habitId);
      if (!entry) continue;
      if (
        (op.patch.period !== undefined && op.patch.period !== entry.summary.period) ||
        (op.patch.target !== undefined && op.patch.target !== entry.summary.target)
      ) {
        entry.allowBaseline = false;
      }
      entry.summary = {
        ...entry.summary,
        ...(op.patch.name !== undefined ? { name: op.patch.name } : {}),
        ...(op.patch.period !== undefined ? { period: op.patch.period } : {}),
        ...(op.patch.target !== undefined ? { target: op.patch.target } : {}),
        updatedAt: item.createdAt,
      };
    } else if (op.kind === 'delete') {
      working.delete(op.habitId);
    } else if (op.kind === 'checkIn') {
      const entry = working.get(op.habitId);
      if (!entry) continue;
      entry.checkIns.set(op.date, op.completed);
    }
  }

  const habits: HabitSummary[] = [];
  for (const id of order) {
    const entry = working.get(id);
    if (!entry) continue;
    const { summary, checkIns } = entry;
    const bounds = periodBoundsFor(today, summary.period, weekStart);

    let completedInPeriod = 0;
    for (const [date, done] of checkIns) {
      if (done && date >= bounds.start && date <= today && date <= bounds.end) {
        completedInPeriod++;
      }
    }

    const earliest = entry.earliestHistoryDate ?? addDays(today, -13);
    const earliestComplete =
      summary.period === 'day'
        ? earliest
        : (() => {
            const s = startOfWeek(earliest, weekStart);
            return s < earliest ? addDays(s, 7) : s;
          })();
    const streakInfo = computeVisibleStreak(
      checkIns,
      today,
      summary.period,
      summary.target,
      weekStart,
      earliestComplete,
    );
    const streakCount =
      streakInfo.count +
      (entry.allowBaseline && streakInfo.reachedBoundary ? entry.priorBaseline : 0);

    const history: HabitSummary['history'] = [];
    for (let i = 13; i >= 0; i--) {
      const date = addDays(today, -i);
      history.push({ date, completed: checkIns.get(date) === true });
    }

    habits.push({
      ...summary,
      todayCompleted: checkIns.get(today) === true,
      progress: {
        completed: completedInPeriod,
        target: summary.target,
        start: bounds.start,
        end: bounds.end,
      },
      streak: { current: streakCount, unit: summary.period },
      history,
    });
  }

  return { today, habits };
}

// ---------------------------------------------------------------------------------------------
// Offline-aware queries, mutations & queue flush
// ---------------------------------------------------------------------------------------------

const resolveUserId = (userId?: string | null) => userId ?? rememberedUser();

export async function fetchHabits(
  userId: string | null | undefined,
  today: string,
  weekStart: Preferences['weekStart'],
): Promise<HabitsResponse> {
  const uid = resolveUserId(userId);
  const enabled = offlineEnabled() && Boolean(uid);
  const queue = enabled && uid ? await readHabitQueue(uid) : [];
  setPendingCount(queue.length);

  if (enabled && uid && !isOnline()) {
    const cached = (await readOfflineHabits(uid)) ?? { today, habits: [] };
    return projectHabits(cached, queue, today, weekStart);
  }

  try {
    const fresh = await api<HabitsResponse>('GET', '/api/v1/habits');
    if (enabled && uid) {
      await writeOfflineHabits(uid, fresh);
    }
    return queue.length > 0 ? projectHabits(fresh, queue, today, weekStart) : fresh;
  } catch (err) {
    if (enabled && uid && isNetworkError(err)) {
      const cached = (await readOfflineHabits(uid)) ?? { today, habits: [] };
      return projectHabits(cached, queue, today, weekStart);
    }
    throw err;
  }
}

export const habitsQueryOptions = (
  userId: string | null | undefined,
  today: string,
  weekStart: Preferences['weekStart'],
) =>
  queryOptions({
    queryKey: habitsQueryKey,
    networkMode: 'always',
    refetchInterval: 60_000,
    queryFn: () => fetchHabits(userId, today, weekStart),
  });

async function enqueueHabitOp(
  uid: string,
  op: HabitQueueOp,
  queryClient: QueryClient,
  today: string,
  weekStart: Preferences['weekStart'],
): Promise<void> {
  const updatedQueue = await withHabitQueueLock(async () => {
    const mutation: StoredHabitMutation = {
      id: crypto.randomUUID(),
      userId: uid,
      seq: takeSeq(),
      createdAt: new Date().toISOString(),
      op,
    };
    const currentQueue = await readHabitQueue(uid);
    const inFlightIdx =
      inFlightHabitSeq === null
        ? -1
        : currentQueue.findIndex((item) => item.seq === inFlightHabitSeq);
    const pinned = inFlightIdx >= 0 ? currentQueue.slice(0, inFlightIdx + 1) : [];
    const mutable = inFlightIdx >= 0 ? currentQueue.slice(inFlightIdx + 1) : currentQueue;
    const nextQueue = [...pinned, ...coalesceHabitQueue(mutable, mutation)];
    await replaceHabitQueue(uid, nextQueue);
    setPendingCount(nextQueue.length);
    return nextQueue;
  });

  const baseline = (await readOfflineHabits(uid)) ??
    queryClient.getQueryData<HabitsResponse>(habitsQueryKey) ?? { today, habits: [] };
  const projected = projectHabits(baseline, updatedQueue, today, weekStart);
  queryClient.setQueryData(habitsQueryKey, projected);
}

export async function saveHabitOffline(
  opts: {
    habitId?: string | undefined;
    body: HabitInput;
    userId?: string | null;
    today: string;
    weekStart: Preferences['weekStart'];
  },
  queryClient: QueryClient,
): Promise<{ queued: boolean }> {
  const uid = resolveUserId(opts.userId);
  const enabled = offlineEnabled() && Boolean(uid);
  const habitId = opts.habitId ?? opts.body.id ?? crypto.randomUUID();
  const payload = opts.habitId ? opts.body : { ...opts.body, id: habitId };

  const enqueue = async () => {
    if (!uid) throw new Error('offline user unavailable');
    const op: HabitQueueOp = opts.habitId
      ? {
          kind: 'patch',
          habitId,
          patch: { name: payload.name, period: payload.period, target: payload.target },
        }
      : {
          kind: 'create',
          habitId,
          input: {
            id: habitId,
            name: payload.name,
            period: payload.period,
            target: payload.target,
          },
        };
    await enqueueHabitOp(uid, op, queryClient, opts.today, opts.weekStart);
    return { queued: true };
  };

  if (enabled && !isOnline()) return enqueue();
  try {
    await api<{ habit: HabitSummary }>(
      opts.habitId ? 'PATCH' : 'POST',
      opts.habitId ? pathFor(opts.habitId) : '/api/v1/habits',
      payload,
    );
    await queryClient.invalidateQueries({ queryKey: habitsQueryKey });
    return { queued: false };
  } catch (err) {
    if (enabled && isNetworkError(err)) return enqueue();
    throw err;
  }
}

export async function deleteHabitOffline(
  opts: {
    habitId: string;
    userId?: string | null;
    today: string;
    weekStart: Preferences['weekStart'];
  },
  queryClient: QueryClient,
): Promise<{ queued: boolean }> {
  const uid = resolveUserId(opts.userId);
  const enabled = offlineEnabled() && Boolean(uid);
  const enqueue = async () => {
    if (!uid) throw new Error('offline user unavailable');
    await enqueueHabitOp(
      uid,
      { kind: 'delete', habitId: opts.habitId },
      queryClient,
      opts.today,
      opts.weekStart,
    );
    return { queued: true };
  };
  if (enabled && !isOnline()) return enqueue();
  try {
    await api<null>('DELETE', pathFor(opts.habitId));
    await queryClient.invalidateQueries({ queryKey: habitsQueryKey });
    return { queued: false };
  } catch (err) {
    if (enabled && isNetworkError(err)) return enqueue();
    throw err;
  }
}

export async function checkInHabitOffline(
  opts: {
    habitId: string;
    date: string;
    completed: boolean;
    userId?: string | null;
    today: string;
    weekStart: Preferences['weekStart'];
  },
  queryClient: QueryClient,
): Promise<{ queued: boolean }> {
  const uid = resolveUserId(opts.userId);
  const enabled = offlineEnabled() && Boolean(uid);
  const enqueue = async () => {
    if (!uid) throw new Error('offline user unavailable');
    await enqueueHabitOp(
      uid,
      { kind: 'checkIn', habitId: opts.habitId, date: opts.date, completed: opts.completed },
      queryClient,
      opts.today,
      opts.weekStart,
    );
    return { queued: true };
  };
  if (enabled && !isOnline()) return enqueue();
  try {
    await api<{ habit: HabitSummary }>('PUT', `${pathFor(opts.habitId)}/check-ins/${opts.date}`, {
      completed: opts.completed,
    });
    await queryClient.invalidateQueries({ queryKey: habitsQueryKey });
    return { queued: false };
  } catch (err) {
    if (enabled && isNetworkError(err)) return enqueue();
    throw err;
  }
}

/** Flush pending offline habit mutations FIFO, obtaining a CSRF token after cold boot first. */
export async function flushHabitQueue(
  userId: string | null | undefined,
  queryClient: Pick<QueryClient, 'invalidateQueries'>,
): Promise<void> {
  if (flushInFlight) return flushInFlight;
  const uid = resolveUserId(userId);
  if (!offlineEnabled() || !uid || !isOnline()) return;

  flushInFlight = (async () => {
    const initialQueue = await withHabitQueueLock(() => readHabitQueue(uid));
    setPendingCount(initialQueue.length);
    if (initialQueue.length === 0) return;

    try {
      await ensureCsrf();
    } catch {
      return;
    }

    const dropSeq = (seq: number) =>
      withHabitQueueLock(async () => {
        const latest = await readHabitQueue(uid);
        const nextQueue = latest.filter((item) => item.seq !== seq);
        await replaceHabitQueue(uid, nextQueue);
        setPendingCount(nextQueue.length);
      });

    let flushedAny = false;

    while (true) {
      const liveQueue = await withHabitQueueLock(() => readHabitQueue(uid));
      setPendingCount(liveQueue.length);
      const next = liveQueue[0];
      if (!next) break;

      inFlightHabitSeq = next.seq;
      let shouldBreak = false;
      try {
        if (next.op.kind === 'create') {
          await api<{ habit: HabitSummary }>('POST', '/api/v1/habits', next.op.input);
        } else if (next.op.kind === 'patch') {
          await api<{ habit: HabitSummary }>('PATCH', pathFor(next.op.habitId), next.op.patch);
        } else if (next.op.kind === 'delete') {
          await api<null>('DELETE', pathFor(next.op.habitId));
        } else {
          await api<{ habit: HabitSummary }>(
            'PUT',
            `${pathFor(next.op.habitId)}/check-ins/${next.op.date}`,
            { completed: next.op.completed },
          );
        }
        flushedAny = true;
        await dropSeq(next.seq);
      } catch (err) {
        if (err instanceof ApiError) {
          if (
            (next.op.kind === 'create' && err.status === 409 && err.code === 'id_conflict') ||
            err.status === 404
          ) {
            // Create already committed under idempotency key, or habit deleted elsewhere -> drop op.
            flushedAny = true;
            await dropSeq(next.seq);
          } else if (err.status === 401 || err.status >= 500) {
            shouldBreak = true;
          } else {
            // Drop malformed 4xx mutation so it doesn't poison subsequent habits forever.
            await dropSeq(next.seq);
          }
        } else {
          // Network failure: preserve queue cleanly and try again on next reconnect.
          shouldBreak = true;
        }
      } finally {
        inFlightHabitSeq = null;
      }
      if (shouldBreak) break;
    }

    if (flushedAny) {
      void queryClient.invalidateQueries({ queryKey: habitsQueryKey });
    }
  })().finally(() => {
    inFlightHabitSeq = null;
    flushInFlight = null;
  });

  return flushInFlight;
}
