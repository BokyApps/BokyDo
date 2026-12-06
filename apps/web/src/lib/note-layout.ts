/**
 * Per-device layout choices for notes: each card's size and place on the board, and whether an
 * opened note fills the whole window. They live in localStorage because they describe this screen (a phone and
 * a desktop want different card sizes), not the note, so they are never synced or saved with it.
 */

const SIZES_KEY = 'bokydo.notes.cardSizes';
const FULL_SCREEN_KEY = 'bokydo.notes.fullScreen';
const ORDER_KEY = 'bokydo.notes.order';
/** Old entries for deleted notes are dropped once the map grows past this. */
const MAX_SIZES = 500;
/** The board order remembers at most this many notes; any beyond fall back to newest first. */
const MAX_ORDER = 2000;

export interface CardSize {
  width: number;
  height: number;
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

let cachedSizesRaw: string | null = null;
let cachedSizes: Record<string, CardSize> = {};

function readSizes(): Record<string, CardSize> {
  try {
    const text = storage()?.getItem(SIZES_KEY) ?? '{}';
    if (text === cachedSizesRaw) return cachedSizes;
    const raw: unknown = JSON.parse(text);
    cachedSizes = raw && typeof raw === 'object' ? (raw as Record<string, CardSize>) : {};
    cachedSizesRaw = text;
    return cachedSizes;
  } catch {
    return {};
  }
}

const validSize = (value: unknown): value is CardSize => {
  if (!value || typeof value !== 'object') return false;
  const { width, height } = value as Partial<CardSize>;
  return (
    typeof width === 'number' &&
    typeof height === 'number' &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width >= 120 &&
    height >= 80 &&
    width <= 4000 &&
    height <= 4000
  );
};

/** The size this card was last resized to on this device, or null for the default size. */
export function readCardSize(noteId: string): CardSize | null {
  const size = readSizes()[noteId];
  return validSize(size) ? { width: size.width, height: size.height } : null;
}

export function saveCardSize(noteId: string, size: CardSize): void {
  if (!validSize(size)) return;
  // Insertion order is recency order: this card moves to the end and the oldest entries drop off.
  const entries = Object.entries(readSizes()).filter(([id]) => id !== noteId);
  entries.push([noteId, { width: Math.round(size.width), height: Math.round(size.height) }]);
  const sizes = Object.fromEntries(entries.slice(-MAX_SIZES));
  try {
    storage()?.setItem(SIZES_KEY, JSON.stringify(sizes));
  } catch {
    // A full or blocked storage only loses the remembered size.
  }
}

export function readNoteFullScreen(): boolean {
  return storage()?.getItem(FULL_SCREEN_KEY) === '1';
}

export function saveNoteFullScreen(full: boolean): void {
  try {
    if (full) storage()?.setItem(FULL_SCREEN_KEY, '1');
    else storage()?.removeItem(FULL_SCREEN_KEY);
  } catch {
    // Only the preference is lost.
  }
}

/** The order the cards were dragged into on this device, first card first. */
export function readNoteOrder(): string[] {
  try {
    const raw: unknown = JSON.parse(storage()?.getItem(ORDER_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function saveNoteOrder(ids: string[]): void {
  try {
    storage()?.setItem(ORDER_KEY, JSON.stringify(ids.slice(0, MAX_ORDER)));
  } catch {
    // Only the arrangement is lost.
  }
}

const VIEW_MODE_KEY = 'bokydo.notes.viewMode';
const CANVAS_POS_KEY = 'bokydo.notes.canvasPos';
const CANVAS_VIEWPORT_KEY = 'bokydo.notes.canvasViewport';
const MAX_CANVAS_NODES = 1500;
const NOTE_DEFAULT_W = 300;
const NOTE_DEFAULT_H = 240;
const TASK_DEFAULT_W = 260;
const TASK_DEFAULT_H = 92;

export type NoteViewMode = 'grid' | 'canvas';

export interface CanvasNodePos {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CanvasViewport {
  x: number;
  y: number;
  zoom: number;
}

const validCanvasPos = (value: unknown): value is CanvasNodePos => {
  if (!value || typeof value !== 'object') return false;
  const { x, y, w, h } = value as Partial<CanvasNodePos>;
  return (
    typeof x === 'number' &&
    typeof y === 'number' &&
    typeof w === 'number' &&
    typeof h === 'number' &&
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(w) &&
    Number.isFinite(h) &&
    w >= 160 &&
    h >= 64 &&
    w <= 1600 &&
    h <= 1600
  );
};

export function readNoteViewMode(): NoteViewMode {
  return storage()?.getItem(VIEW_MODE_KEY) === 'canvas' ? 'canvas' : 'grid';
}

export function saveNoteViewMode(mode: NoteViewMode): void {
  try {
    storage()?.setItem(VIEW_MODE_KEY, mode);
  } catch {
    // Only the preference is lost.
  }
}

export function readCanvasPositions(): Record<string, CanvasNodePos> {
  try {
    const raw: unknown = JSON.parse(storage()?.getItem(CANVAS_POS_KEY) ?? '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, CanvasNodePos> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (validCanvasPos(v)) out[k] = { x: v.x, y: v.y, w: v.w, h: v.h };
    }
    return out;
  } catch {
    return {};
  }
}

export function saveCanvasPosition(key: string, pos: CanvasNodePos): void {
  if (!validCanvasPos(pos)) return;
  const entries = Object.entries(readCanvasPositions()).filter(([k]) => k !== key);
  entries.push([
    key,
    { x: Math.round(pos.x), y: Math.round(pos.y), w: Math.round(pos.w), h: Math.round(pos.h) },
  ]);
  try {
    storage()?.setItem(
      CANVAS_POS_KEY,
      JSON.stringify(Object.fromEntries(entries.slice(-MAX_CANVAS_NODES))),
    );
  } catch {
    // Only the position is lost.
  }
}

export function saveCanvasPositions(positions: Record<string, CanvasNodePos>): void {
  const entries = Object.entries(positions)
    .filter(([, pos]) => validCanvasPos(pos))
    .slice(-MAX_CANVAS_NODES)
    .map(([k, p]) => [
      k,
      { x: Math.round(p.x), y: Math.round(p.y), w: Math.round(p.w), h: Math.round(p.h) },
    ]);
  try {
    storage()?.setItem(CANVAS_POS_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Only the layout is lost.
  }
}

export function readCanvasViewport(): CanvasViewport {
  try {
    const raw: unknown = JSON.parse(storage()?.getItem(CANVAS_VIEWPORT_KEY) ?? 'null');
    if (!raw || typeof raw !== 'object') return { x: 32, y: 32, zoom: 1 };
    const { x, y, zoom } = raw as Partial<CanvasViewport>;
    if (
      typeof x === 'number' &&
      typeof y === 'number' &&
      typeof zoom === 'number' &&
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(zoom)
    ) {
      return { x, y, zoom: Math.min(Math.max(zoom, 0.25), 2) };
    }
  } catch {
    // fall through
  }
  return { x: 32, y: 32, zoom: 1 };
}

export function saveCanvasViewport(vp: CanvasViewport): void {
  if (!Number.isFinite(vp.x) || !Number.isFinite(vp.y) || !Number.isFinite(vp.zoom)) return;
  try {
    storage()?.setItem(
      CANVAS_VIEWPORT_KEY,
      JSON.stringify({
        x: Math.round(vp.x),
        y: Math.round(vp.y),
        zoom: Math.round(Math.min(Math.max(vp.zoom, 0.25), 2) * 100) / 100,
      }),
    );
  } catch {
    // Only the viewport is lost.
  }
}

export function clearNoteLayouts(): void {
  cachedSizesRaw = null;
  cachedSizes = {};
  try {
    const s = storage();
    s?.removeItem(SIZES_KEY);
    s?.removeItem(FULL_SCREEN_KEY);
    s?.removeItem(ORDER_KEY);
    s?.removeItem(VIEW_MODE_KEY);
    s?.removeItem(CANVAS_POS_KEY);
    s?.removeItem(CANVAS_VIEWPORT_KEY);
  } catch {
    // ignore storage errors on wipe
  }
}

function overlaps(a: CanvasNodePos, b: CanvasNodePos, gap = 24): boolean {
  return (
    a.x < b.x + b.w + gap && a.x + a.w + gap > b.x && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y
  );
}

/**
 * Deterministic non-overlapping placement for unpositioned canvas notes and tasks, clustering
 * directly linked nodes together before wrapping across columns.
 */
export function autoLayoutPositions(
  noteIds: readonly string[],
  noteLinks: readonly { fromNoteId: string; toNoteId: string }[],
  taskIds: readonly string[],
  taskLinks: readonly { noteId: string; taskId: string }[],
  existing: Readonly<Record<string, CanvasNodePos>> = {},
): Record<string, CanvasNodePos> {
  const result: Record<string, CanvasNodePos> = {};
  const occupied: CanvasNodePos[] = [];
  const allKeys: string[] = [
    ...noteIds.map((id) => `note:${id}`),
    ...taskIds.map((id) => `task:${id}`),
  ];

  for (const key of allKeys) {
    const pos = existing[key];
    if (pos && validCanvasPos(pos)) {
      result[key] = { ...pos };
      occupied.push(result[key]);
    }
  }

  const adj = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    let sa = adj.get(a);
    if (!sa) {
      sa = new Set();
      adj.set(a, sa);
    }
    sa.add(b);
  };
  for (const edge of noteLinks) {
    const a = `note:${edge.fromNoteId}`;
    const b = `note:${edge.toNoteId}`;
    link(a, b);
    link(b, a);
  }
  for (const edge of taskLinks) {
    const a = `note:${edge.noteId}`;
    const b = `task:${edge.taskId}`;
    link(a, b);
    link(b, a);
  }

  const keySet = new Set(allKeys);
  const visited = new Set<string>();
  const orderedUnpositioned: string[] = [];

  for (const key of allKeys) {
    if (visited.has(key)) continue;
    const queue = [key];
    visited.add(key);
    while (queue.length > 0) {
      const curr = queue.shift();
      if (!curr) continue;
      if (!result[curr]) orderedUnpositioned.push(curr);
      for (const next of adj.get(curr) ?? []) {
        if (keySet.has(next) && !visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
  }

  const cols = Math.max(3, Math.ceil(Math.sqrt(Math.max(1, allKeys.length))));
  let slot = 0;
  for (const key of orderedUnpositioned) {
    const isTask = key.startsWith('task:');
    const w = isTask ? TASK_DEFAULT_W : NOTE_DEFAULT_W;
    const h = isTask ? TASK_DEFAULT_H : NOTE_DEFAULT_H;
    while (true) {
      const col = slot % cols;
      const row = Math.floor(slot / cols);
      const candidate: CanvasNodePos = {
        x: 40 + col * 340,
        y: 40 + row * 280,
        w,
        h,
      };
      slot += 1;
      if (!occupied.some((rect) => overlaps(rect, candidate))) {
        result[key] = candidate;
        occupied.push(candidate);
        break;
      }
    }
  }

  return result;
}
