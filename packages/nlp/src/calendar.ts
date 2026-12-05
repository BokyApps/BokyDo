/**
 * Calendar arithmetic on plain local values. Dates are `YYYY-MM-DD` strings and times `HH:MM`;
 * nothing here knows about time zones except `localNow`, so DST can't shift a date.
 */

export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6; // 0 = Sunday
export type WeekStart = 'monday' | 'sunday' | 'saturday';

export interface LocalNow {
  date: string;
  time: string;
}

const toUtc = (ymd: string) => Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10));

export function ymd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function fromUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export const yearOf = (d: string) => +d.slice(0, 4);
export const monthOf = (d: string) => +d.slice(5, 7);
export const dayOf = (d: string) => +d.slice(8, 10);

export function isValidDate(year: number, month: number, day: number): boolean {
  return (
    Number.isInteger(year) &&
    year >= 1970 &&
    year <= 9999 &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth(year, month)
  );
}

const MONTH_DAYS = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export function daysInMonth(year: number, month: number): number {
  if (
    month >= 1 &&
    month <= 12 &&
    year >= 100 &&
    Number.isInteger(year) &&
    Number.isInteger(month)
  ) {
    if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
    return MONTH_DAYS[month] ?? 30;
  }
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function addDays(d: string, n: number): string {
  return fromUtc(toUtc(d) + n * 86_400_000);
}

/** Calendar months, clamping the day (Jan 31 + 1 month = Feb 28/29). */
export function addMonths(d: string, n: number): string {
  const total = yearOf(d) * 12 + (monthOf(d) - 1) + n;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  return ymd(year, month, Math.min(dayOf(d), daysInMonth(year, month)));
}

export function diffDays(a: string, b: string): number {
  return Math.round((toUtc(a) - toUtc(b)) / 86_400_000);
}

export const weekdayOf = (d: string) => new Date(toUtc(d)).getUTCDay() as Weekday;

export const WEEK_START_DAY: Record<WeekStart, Weekday> = { sunday: 0, monday: 1, saturday: 6 };

export function startOfWeek(d: string, weekStart: WeekStart | Weekday = 'monday'): string {
  const first = typeof weekStart === 'number' ? weekStart : WEEK_START_DAY[weekStart];
  return addDays(d, -((weekdayOf(d) - first + 7) % 7));
}

/** The first `weekday` on or after `d`. */
export function nextWeekday(d: string, weekday: Weekday, strictlyAfter = false): string {
  const delta = (weekday - weekdayOf(d) + 7) % 7;
  return addDays(d, delta === 0 && strictlyAfter ? 7 : delta);
}

/** The `n`th (1-based, or negative from the end) `weekday` of a month, or null if none. */
export function nthWeekdayOfMonth(
  year: number,
  month: number,
  weekday: Weekday,
  n: number,
): string | null {
  if (n > 0) {
    const first = nextWeekday(ymd(year, month, 1), weekday);
    const day = dayOf(first) + (n - 1) * 7;
    return day <= daysInMonth(year, month) ? ymd(year, month, day) : null;
  }
  const lastDay = ymd(year, month, daysInMonth(year, month));
  const last = addDays(lastDay, -((weekdayOf(lastDay) - weekday + 7) % 7));
  const day = dayOf(last) + (n + 1) * 7;
  return day >= 1 ? ymd(year, month, day) : null;
}

export const compareDateTime = (a: LocalNow, b: LocalNow) =>
  a.date === b.date ? (a.time < b.time ? -1 : a.time > b.time ? 1 : 0) : a.date < b.date ? -1 : 1;

export const toMinutes = (hhmm: string) => +hhmm.slice(0, 2) * 60 + +hhmm.slice(3, 5);
export const fromMinutes = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** Wall-clock arithmetic: `dt` + `minutes`, rolling over days. */
export function addMinutes(dt: LocalNow, minutes: number): LocalNow {
  const total = toMinutes(dt.time) + minutes;
  const days = Math.floor(total / 1440);
  return { date: addDays(dt.date, days), time: fromMinutes(total - days * 1440) };
}

const localFormatterCache = new Map<string, Intl.DateTimeFormat | null>();
const MAX_TZ_CACHE = 512;

function getLocalFormatter(timeZone: string): Intl.DateTimeFormat | null {
  let fmt = localFormatterCache.get(timeZone);
  if (fmt !== undefined) return fmt;
  if (localFormatterCache.size >= MAX_TZ_CACHE) localFormatterCache.clear();
  try {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    fmt = null;
  }
  localFormatterCache.set(timeZone, fmt);
  return fmt;
}

/** Current local date and time in an IANA zone (falls back to UTC for unknown zones). */
export function localNow(timeZone: string, now: Date = new Date()): LocalNow {
  if (timeZone === 'UTC') {
    const y = now.getUTCFullYear();
    if (y >= 1000 && y <= 9999) {
      const iso = now.toISOString();
      return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
    }
  }
  const fmt = getLocalFormatter(timeZone);
  if (!fmt) return localNow('UTC', now);
  const formatted = fmt.format(now);
  if (
    formatted.length === 17 &&
    formatted.charCodeAt(4) === 45 &&
    formatted.charCodeAt(7) === 45 &&
    formatted.charCodeAt(10) === 44 &&
    formatted.charCodeAt(11) === 32 &&
    formatted.charCodeAt(14) === 58
  ) {
    return { date: formatted.slice(0, 10), time: formatted.slice(12, 17) };
  }
  const parts = fmt.formatToParts(now);
  let year = '00';
  let month = '00';
  let day = '00';
  let hour = '00';
  let minute = '00';
  for (const p of parts) {
    if (p.type === 'year') year = p.value;
    else if (p.type === 'month') month = p.value;
    else if (p.type === 'day') day = p.value;
    else if (p.type === 'hour') hour = p.value;
    else if (p.type === 'minute') minute = p.value;
  }
  return { date: `${year}-${month}-${day}`, time: `${hour}:${minute}` };
}

/** Minutes the zone is ahead of UTC at instant `ms` (unknown zones count as UTC). */
function zoneOffsetMs(timeZone: string, ms: number): number {
  const minute = Math.floor(ms / 60_000) * 60_000;
  const l = localNow(timeZone, new Date(minute));
  return toUtc(l.date) + toMinutes(l.time) * 60_000 - minute;
}

/**
 * The UTC instant (ms) of a wall-clock `date` + `time` in an IANA zone. A time skipped by a DST
 * jump moves forward by the gap; a repeated time resolves to its first occurrence (the same
 * rules as Temporal's "compatible" disambiguation). Unknown zones are treated as UTC.
 */
export function zonedInstant(date: string, time: string, timeZone: string): number {
  const wall = toUtc(date) + toMinutes(time) * 60_000;
  if (timeZone === 'UTC' || getLocalFormatter(timeZone) === null) return wall;
  const before = zoneOffsetMs(timeZone, wall - 86_400_000);
  const after = zoneOffsetMs(timeZone, wall + 86_400_000);
  const c1 = wall - before;
  if (before === after) return c1;
  const c2 = wall - after;
  const ok1 = c1 + zoneOffsetMs(timeZone, c1) === wall;
  const ok2 = c2 + zoneOffsetMs(timeZone, c2) === wall;
  if (ok1 && ok2) return Math.min(c1, c2);
  if (ok1) return c1;
  if (ok2) return c2;
  return c1;
}
