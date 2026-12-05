import { ZONE_COUNTRIES } from './timezones-data.js';

/**
 * Time-zone search for people who don't know IANA names: match by city, country, common
 * abbreviation, UTC offset, or the IANA name itself. Values are always canonical IANA names.
 */
export interface ZoneOption {
  id: string;
  city: string;
  country: string;
  countryCode: string;
  /** Minutes east of UTC right now. */
  offsetMinutes: number;
  /** e.g. "UTC+07:00" */
  offsetLabel: string;
  /** Local wall-clock time right now, e.g. "21:40". */
  localTime: string;
}

/** Big cities that share another city's zone. */
const CITY_ALIASES: Record<string, string> = {
  'cape town': 'Africa/Johannesburg',
  pretoria: 'Africa/Johannesburg',
  durban: 'Africa/Johannesburg',
  delhi: 'Asia/Kolkata',
  'new delhi': 'Asia/Kolkata',
  mumbai: 'Asia/Kolkata',
  bengaluru: 'Asia/Kolkata',
  bangalore: 'Asia/Kolkata',
  chennai: 'Asia/Kolkata',
  hyderabad: 'Asia/Kolkata',
  calcutta: 'Asia/Kolkata',
  beijing: 'Asia/Shanghai',
  guangzhou: 'Asia/Shanghai',
  shenzhen: 'Asia/Shanghai',
  hanoi: 'Asia/Ho_Chi_Minh',
  saigon: 'Asia/Ho_Chi_Minh',
  'siem reap': 'Asia/Phnom_Penh',
  osaka: 'Asia/Tokyo',
  kyoto: 'Asia/Tokyo',
  'abu dhabi': 'Asia/Dubai',
  islamabad: 'Asia/Karachi',
  lahore: 'Asia/Karachi',
  jeddah: 'Asia/Riyadh',
  mecca: 'Asia/Riyadh',
  edinburgh: 'Europe/London',
  manchester: 'Europe/London',
  glasgow: 'Europe/London',
  barcelona: 'Europe/Madrid',
  milan: 'Europe/Rome',
  munich: 'Europe/Berlin',
  frankfurt: 'Europe/Berlin',
  hamburg: 'Europe/Berlin',
  geneva: 'Europe/Zurich',
  'st petersburg': 'Europe/Moscow',
  rotterdam: 'Europe/Amsterdam',
  'the hague': 'Europe/Amsterdam',
  kiev: 'Europe/Kyiv',
  'san francisco': 'America/Los_Angeles',
  seattle: 'America/Los_Angeles',
  'san diego': 'America/Los_Angeles',
  'las vegas': 'America/Los_Angeles',
  portland: 'America/Los_Angeles',
  washington: 'America/New_York',
  boston: 'America/New_York',
  miami: 'America/New_York',
  atlanta: 'America/New_York',
  philadelphia: 'America/New_York',
  dallas: 'America/Chicago',
  houston: 'America/Chicago',
  austin: 'America/Chicago',
  minneapolis: 'America/Chicago',
  'salt lake city': 'America/Denver',
  montreal: 'America/Toronto',
  ottawa: 'America/Toronto',
  'rio de janeiro': 'America/Sao_Paulo',
  brasilia: 'America/Sao_Paulo',
  canberra: 'Australia/Sydney',
  wellington: 'Pacific/Auckland',
};

/** Common abbreviations (ambiguous ones list every zone they're used for). */
const ABBREVIATIONS: Record<string, string[]> = {
  SAST: ['Africa/Johannesburg'],
  CAT: ['Africa/Maputo', 'Africa/Harare'],
  EAT: ['Africa/Nairobi'],
  WAT: ['Africa/Lagos'],
  ICT: ['Asia/Bangkok', 'Asia/Phnom_Penh', 'Asia/Ho_Chi_Minh', 'Asia/Vientiane'],
  WIB: ['Asia/Jakarta'],
  SGT: ['Asia/Singapore'],
  HKT: ['Asia/Hong_Kong'],
  JST: ['Asia/Tokyo'],
  KST: ['Asia/Seoul'],
  IST: ['Asia/Kolkata', 'Europe/Dublin', 'Asia/Jerusalem'],
  PKT: ['Asia/Karachi'],
  GST: ['Asia/Dubai'],
  MSK: ['Europe/Moscow'],
  EET: ['Europe/Athens', 'Europe/Helsinki', 'Europe/Kyiv', 'Africa/Cairo', 'Europe/Bucharest'],
  CET: [
    'Europe/Berlin',
    'Europe/Paris',
    'Europe/Madrid',
    'Europe/Rome',
    'Europe/Amsterdam',
    'Europe/Brussels',
    'Europe/Vienna',
    'Europe/Stockholm',
    'Europe/Warsaw',
    'Europe/Prague',
    'Europe/Zurich',
  ],
  WET: ['Europe/Lisbon', 'Atlantic/Canary'],
  GMT: ['Europe/London', 'UTC'],
  BST: ['Europe/London'],
  EST: ['America/New_York', 'America/Toronto'],
  CST: ['America/Chicago', 'America/Mexico_City', 'Asia/Shanghai'],
  MST: ['America/Denver', 'America/Phoenix', 'America/Edmonton'],
  PST: ['America/Los_Angeles', 'America/Vancouver'],
  AKST: ['America/Anchorage'],
  HST: ['Pacific/Honolulu'],
  AEST: ['Australia/Sydney', 'Australia/Melbourne', 'Australia/Brisbane'],
  ACST: ['Australia/Adelaide', 'Australia/Darwin'],
  AWST: ['Australia/Perth'],
  NZST: ['Pacific/Auckland'],
  BRT: ['America/Sao_Paulo'],
  ART: ['America/Argentina/Buenos_Aires'],
  UTC: ['UTC'],
};
// Daylight-saving spellings point at the same zones.
for (const [dst, std] of [
  ['CEST', 'CET'],
  ['EEST', 'EET'],
  ['WEST', 'WET'],
  ['EDT', 'EST'],
  ['CDT', 'CST'],
  ['MDT', 'MST'],
  ['PDT', 'PST'],
  ['AKDT', 'AKST'],
  ['AEDT', 'AEST'],
  ['ACDT', 'ACST'],
  ['NZDT', 'NZST'],
] as const) {
  ABBREVIATIONS[dst] = ABBREVIATIONS[std] ?? [];
}

const ZONES: readonly (readonly [string, string])[] = [['UTC', ''], ...ZONE_COUNTRIES];
export const TIME_ZONE_IDS: readonly string[] = ZONES.map(([id]) => id);
const zoneSet = new Set(TIME_ZONE_IDS);

export function isKnownTimeZone(id: string): boolean {
  return zoneSet.has(id);
}

const ZONE_COUNTRY_MAP = new Map<string, string>(ZONES);

let canonicalAliasMap: Map<string, string> | null = null;
function getCanonicalAliasMap(): Map<string, string> {
  if (canonicalAliasMap) return canonicalAliasMap;
  const map = new Map<string, string>();
  for (const id of TIME_ZONE_IDS) {
    try {
      const resolved = new Intl.DateTimeFormat('en', { timeZone: id }).resolvedOptions().timeZone;
      if (!map.has(resolved)) map.set(resolved, id);
    } catch {
      // zone unknown to this runtime's ICU: skip
    }
  }
  canonicalAliasMap = map;
  return map;
}

/** Canonical name for whatever the runtime calls a zone (ICU says "Asia/Calcutta" for Kolkata). */
export function canonicalTimeZone(runtimeId: string): string | null {
  if (zoneSet.has(runtimeId)) return runtimeId;
  return getCanonicalAliasMap().get(runtimeId) ?? null;
}

/** The device's zone, canonicalised (null if it can't be determined). */
export function detectTimeZone(): string | null {
  try {
    return canonicalTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return null;
  }
}

const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

const ALIASES_FOR = new Map<string, string[]>();
for (const [alias, zone] of Object.entries(CITY_ALIASES)) {
  const list = ALIASES_FOR.get(zone);
  if (list) list.push(alias);
  else ALIASES_FOR.set(zone, [alias]);
}

interface SearchZoneMeta {
  id: string;
  city: string;
  countryCode: string;
  foldedCity: string;
  foldedId: string;
  aliases: readonly string[];
}

const SEARCH_META: SearchZoneMeta[] = ZONES.map(([id, countryCode]) => {
  const city = id === 'UTC' ? 'UTC' : (id.split('/').at(-1) ?? id).replace(/_/g, ' ');
  return {
    id,
    city,
    countryCode,
    foldedCity: fold(city),
    foldedId: fold(id.replace(/_/g, ' ')),
    aliases: ALIASES_FOR.get(id) ?? [],
  };
});

const displayNamesCache = new Map<string, Intl.DisplayNames | null>();
const countryCache = new Map<string, Map<string, { name: string; folded: string }>>();

function getCountryInfo(countryCode: string, locale: string): { name: string; folded: string } {
  if (!countryCode) return { name: '', folded: '' };
  let byCode = countryCache.get(locale);
  if (!byCode) {
    if (countryCache.size >= 32) countryCache.clear();
    byCode = new Map();
    countryCache.set(locale, byCode);
  }
  const hit = byCode.get(countryCode);
  if (hit) return hit;

  let dn = displayNamesCache.get(locale);
  if (dn === undefined) {
    if (displayNamesCache.size >= 32) displayNamesCache.clear();
    try {
      dn = new Intl.DisplayNames([locale], { type: 'region' });
    } catch {
      dn = null;
    }
    displayNamesCache.set(locale, dn);
  }

  let name = countryCode;
  if (dn) {
    try {
      name = dn.of(countryCode) ?? countryCode;
    } catch {
      name = countryCode;
    }
  }
  const entry = { name, folded: fold(name) };
  byCode.set(countryCode, entry);
  return entry;
}

const zoneDtfCache = new Map<string, Intl.DateTimeFormat | null>();
function getZoneDtf(id: string): Intl.DateTimeFormat | null {
  let dtf = zoneDtfCache.get(id);
  if (dtf !== undefined) return dtf;
  if (zoneDtfCache.size >= 512) zoneDtfCache.clear();
  try {
    dtf = new Intl.DateTimeFormat('en-GB', {
      timeZone: id,
      timeZoneName: 'longOffset',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    dtf = null;
  }
  zoneDtfCache.set(id, dtf);
  return dtf;
}

interface OffsetSnapshot {
  offsetLabel: string;
  offsetMinutes: number;
  localTime: string;
}

const OFFSET_RE = /GMT([+\-−])(\d{2}):(\d{2})/;
const minuteSnapshotCache = new Map<number, Map<string, OffsetSnapshot>>();

function getZoneSnapshot(id: string, now: Date): OffsetSnapshot {
  const ms = now.getTime();
  const bucket = Number.isFinite(ms) ? Math.floor(ms / 60_000) : NaN;
  let bucketMap: Map<string, OffsetSnapshot> | undefined;
  if (Number.isFinite(bucket)) {
    bucketMap = minuteSnapshotCache.get(bucket);
    const cached = bucketMap?.get(id);
    if (cached) return cached;
  }

  let offsetLabel = 'UTC+00:00';
  let offsetMinutes = 0;
  let localTime = '';
  const dtf = getZoneDtf(id);
  if (dtf) {
    try {
      const parts = dtf.formatToParts(now);
      let tz = 'GMT';
      let hour = '';
      let minute = '';
      for (const p of parts) {
        if (p.type === 'timeZoneName') tz = p.value;
        else if (p.type === 'hour') hour = p.value;
        else if (p.type === 'minute') minute = p.value;
      }
      const m = OFFSET_RE.exec(tz);
      if (m) {
        offsetMinutes = (m[1] === '+' ? 1 : -1) * (Number(m[2]) * 60 + Number(m[3]));
        offsetLabel = `UTC${m[1] === '+' ? '+' : '−'}${m[2]}:${m[3]}`;
      }
      localTime = `${hour}:${minute}`;
    } catch {
      // keep defaults
    }
  }

  const snap: OffsetSnapshot = { offsetLabel, offsetMinutes, localTime };
  if (Number.isFinite(bucket)) {
    if (!bucketMap) {
      if (minuteSnapshotCache.size >= 4) {
        const oldest = minuteSnapshotCache.keys().next().value;
        if (oldest !== undefined) minuteSnapshotCache.delete(oldest);
      }
      bucketMap = new Map();
      minuteSnapshotCache.set(bucket, bucketMap);
    }
    bucketMap.set(id, snap);
  }
  return snap;
}

export function describeZone(id: string, now = new Date(), locale = 'en'): ZoneOption {
  const countryCode = ZONE_COUNTRY_MAP.get(id) ?? '';
  const country = getCountryInfo(countryCode, locale).name;
  const city = id === 'UTC' ? 'UTC' : (id.split('/').at(-1) ?? id).replace(/_/g, ' ');
  const { offsetMinutes, offsetLabel, localTime } = getZoneSnapshot(id, now);
  return { id, city, country, countryCode, offsetMinutes, offsetLabel, localTime };
}

/** "+7", "utc+7", "GMT+07:00", "-3:30", "UTC−5" → minutes; null if not an offset query. */
export function parseOffsetQuery(q: string): number | null {
  const m = /^(?:utc|gmt)?\s*([+\-−])\s*(\d{1,2})(?::?(\d{2}))?$/i.exec(q.trim());
  if (!m) return null;
  const minutes = Number(m[2]) * 60 + Number(m[3] ?? 0);
  if (minutes > 14 * 60) return null;
  return m[1] === '+' ? minutes : -minutes;
}

/**
 * Ranked search. Every word in the query must match something (city, country, alias, IANA
 * name, abbreviation); an offset query matches zones currently at that offset.
 */
export function searchTimeZones(
  query: string,
  opts: { now?: Date; locale?: string; limit?: number } = {},
): ZoneOption[] {
  const now = opts.now ?? new Date();
  const locale = opts.locale ?? 'en';
  const limit = opts.limit ?? 50;
  const q = fold(query);
  if (!q) {
    return ZONES.map(([id]) => describeZone(id, now, locale))
      .sort(byOffsetThenName)
      .slice(0, limit);
  }

  const offset = parseOffsetQuery(q);
  if (offset !== null) {
    return ZONES.map(([id]) => describeZone(id, now, locale))
      .filter((z) => z.offsetMinutes === offset)
      .sort(byName)
      .slice(0, limit);
  }
  if (q === 'utc' || q === 'gmt') {
    return ZONES.map(([id]) => describeZone(id, now, locale))
      .filter((z) => z.offsetMinutes === 0)
      .sort((a, b) => (a.id === 'UTC' ? -1 : b.id === 'UTC' ? 1 : byName(a, b)))
      .slice(0, limit);
  }

  const abbr = ABBREVIATIONS[query.trim().toUpperCase()];
  // IANA names use underscores for spaces ("Phnom_Penh").
  const words = q.replace(/_/g, ' ').split(/\s+/);
  const scored: { meta: SearchZoneMeta; score: number }[] = [];
  for (const meta of SEARCH_META) {
    const foldedCountry = getCountryInfo(meta.countryCode, locale).folded;
    let score = 0;
    const isAbbr = abbr !== undefined && abbr.includes(meta.id);
    if (isAbbr) score += 200;
    let allWords = true;
    for (const w of words) {
      let best = 0;
      if (meta.foldedCity === w) best = Math.max(best, 120);
      if (meta.foldedCity.startsWith(w)) best = Math.max(best, 100);
      if (meta.aliases.some((a) => a.startsWith(w))) best = Math.max(best, 95);
      if (foldedCountry.startsWith(w)) best = Math.max(best, 80);
      if (meta.foldedCity.includes(w)) best = Math.max(best, 60);
      if (meta.aliases.some((a) => a.includes(w))) best = Math.max(best, 55);
      if (foldedCountry.includes(w)) best = Math.max(best, 50);
      if (meta.foldedId.includes(w)) best = Math.max(best, 40);
      if (best === 0) allWords = false;
      score += best;
    }
    if (allWords || (isAbbr && words.length === 1)) scored.push({ meta, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.meta.city.localeCompare(b.meta.city))
    .slice(0, limit)
    .map((s) => describeZone(s.meta.id, now, locale));
}

const byName = (a: ZoneOption, b: ZoneOption) => a.city.localeCompare(b.city);
const byOffsetThenName = (a: ZoneOption, b: ZoneOption) =>
  a.offsetMinutes - b.offsetMinutes || byName(a, b);

export { ABBREVIATIONS, CITY_ALIASES };
