import type { NoteGraphResponse, NoteSummary } from '@bokydo/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { StarIcon } from '../../components/icons.js';
import { Alert, Button } from '../../components/ui.js';
import { localeTag } from '../../lib/locale.js';
import {
  autoLayoutPositions,
  readCanvasPositions,
  readCanvasViewport,
  saveCanvasPosition,
  saveCanvasPositions,
  saveCanvasViewport,
  type CanvasNodePos,
  type CanvasViewport,
} from '../../lib/note-layout.js';
import { noteErrorMessage, notesKeys } from '../../lib/notes.js';
import { noteGraphQueryOffline } from '../../lib/notes-offline.js';
import { useSend, useSyncState } from '../../lib/sync.js';
import { NoteCardTitlebar } from './NoteCardTitlebar.js';
import { NoteCardEditor } from './NoteDetail.js';
import { NotePreview } from './NotePreview.js';

export const CANVAS_MIN_ZOOM = 0.25;
export const CANVAS_MAX_ZOOM = 2;
const EMPTY_GRAPH: NoteGraphResponse = {
  notes: [],
  noteLinks: [],
  tasks: [],
  taskLinks: [],
  truncated: false,
};

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(Math.max(zoom, CANVAS_MIN_ZOOM), CANVAS_MAX_ZOOM);
}

export function screenToWorld(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number },
  viewport: CanvasViewport,
): { x: number; y: number } {
  const z = clampZoom(viewport.zoom);
  return {
    x: (clientX - rect.left - viewport.x) / z,
    y: (clientY - rect.top - viewport.y) / z,
  };
}

export function isRectInViewport(
  rect: CanvasNodePos,
  viewport: CanvasViewport,
  viewW: number,
  viewH: number,
  margin = 240,
): boolean {
  const z = clampZoom(viewport.zoom);
  const minX = (-margin - viewport.x) / z;
  const minY = (-margin - viewport.y) / z;
  const maxX = (viewW + margin - viewport.x) / z;
  const maxY = (viewH + margin - viewport.y) / z;
  return rect.x + rect.w >= minX && rect.x <= maxX && rect.y + rect.h >= minY && rect.y <= maxY;
}

export function edgePath(from: CanvasNodePos, to: CanvasNodePos): string {
  const cx1 = from.x + from.w / 2;
  const cy1 = from.y + from.h / 2;
  const cx2 = to.x + to.w / 2;
  const cy2 = to.y + to.h / 2;
  const dx = cx2 - cx1;
  const dy = cy2 - cy1;
  if (Math.abs(dx) >= Math.abs(dy)) {
    const handle = Math.max(40, Math.abs(dx) * 0.45);
    const sx = Math.sign(dx || 1);
    return `M ${Math.round(cx1)} ${Math.round(cy1)} C ${Math.round(cx1 + sx * handle)} ${Math.round(cy1)}, ${Math.round(cx2 - sx * handle)} ${Math.round(cy2)}, ${Math.round(cx2)} ${Math.round(cy2)}`;
  }
  const handle = Math.max(40, Math.abs(dy) * 0.45);
  const sy = Math.sign(dy || 1);
  return `M ${Math.round(cx1)} ${Math.round(cy1)} C ${Math.round(cx1)} ${Math.round(cy1 + sy * handle)}, ${Math.round(cx2)} ${Math.round(cy2 - sy * handle)}, ${Math.round(cx2)} ${Math.round(cy2)}`;
}

const MIN_CARD_W = 192;
const MIN_CARD_H = 120;
const MAX_CARD_SIDE = 1600;

type ResizeEdge = 'e' | 's' | 'se';
const RESIZE_EDGES: ResizeEdge[] = ['e', 's', 'se'];

export interface NotesCanvasProps {
  userId: string | null;
  q: string;
  tag: string | null;
  focusId: string | null;
  activeId: string | null;
  onActivate: (id: string) => void;
  onCreateNote?: (() => void) | undefined;
  creating?: boolean | undefined;
}

function matchesFilter(note: NoteSummary, qLower: string, tag: string | null): boolean {
  if (tag && !note.tags.includes(tag)) return false;
  if (!qLower) return true;
  if (note.title.toLowerCase().includes(qLower)) return true;
  if (note.snippet.toLowerCase().includes(qLower)) return true;
  return note.tags.some((tg) => tg.toLowerCase().includes(qLower));
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export default function NotesCanvas({
  userId,
  q,
  tag,
  focusId,
  activeId,
  onActivate,
  onCreateNote,
  creating = false,
}: NotesCanvasProps) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const syncState = useSyncState();
  const send = useSend();
  const graphQuery = useQuery(noteGraphQueryOffline(userId));

  const [viewport, setViewport] = useState<CanvasViewport>(readCanvasViewport);
  const [savedPositions, setSavedPositions] =
    useState<Record<string, CanvasNodePos>>(readCanvasPositions);
  const [liveOverride, setLiveOverride] = useState<{ key: string; pos: CanvasNodePos } | null>(
    null,
  );
  const [showTasks, setShowTasks] = useState(true);
  const [viewSize, setViewSize] = useState({ width: 1200, height: 800 });
  const [canvasEl, setCanvasEl] = useState<HTMLDivElement | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const setContainerRef = useCallback((el: HTMLDivElement | null) => {
    containerRef.current = el;
    setCanvasEl(el);
  }, []);
  const viewportRef = useRef<CanvasViewport>(viewport);

  const commitViewport = useCallback((next: CanvasViewport) => {
    const clamped: CanvasViewport = {
      x: Math.round(next.x),
      y: Math.round(next.y),
      zoom: clampZoom(next.zoom),
    };
    viewportRef.current = clamped;
    setViewport(clamped);
    saveCanvasViewport(clamped);
  }, []);

  useEffect(() => {
    if (!canvasEl) return;
    const measure = () => {
      const rect = canvasEl.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setViewSize((prev) =>
          prev.width === Math.round(rect.width) && prev.height === Math.round(rect.height)
            ? prev
            : { width: Math.round(rect.width), height: Math.round(rect.height) },
        );
      }
    };
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(measure) : null;
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(canvasEl);
    return () => {
      if (raf !== null) cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, [canvasEl]);

  const graphData = graphQuery.data ?? EMPTY_GRAPH;
  const qLower = q.trim().toLowerCase();

  const filteredNotes = useMemo(
    () => graphData.notes.filter((note) => matchesFilter(note, qLower, tag)),
    [graphData.notes, qLower, tag],
  );
  const visibleNoteIds = useMemo(() => new Set(filteredNotes.map((n) => n.id)), [filteredNotes]);

  const filteredNoteLinks = useMemo(
    () =>
      graphData.noteLinks.filter(
        (edge) => visibleNoteIds.has(edge.fromNoteId) && visibleNoteIds.has(edge.toNoteId),
      ),
    [graphData.noteLinks, visibleNoteIds],
  );

  const filteredTaskLinks = useMemo(
    () => (showTasks ? graphData.taskLinks.filter((edge) => visibleNoteIds.has(edge.noteId)) : []),
    [graphData.taskLinks, showTasks, visibleNoteIds],
  );

  const visibleTasks = useMemo(() => {
    if (!showTasks) return [];
    const linkedTaskIds = new Set(filteredTaskLinks.map((e) => e.taskId));
    return graphData.tasks.filter((task) => linkedTaskIds.has(task.id));
  }, [filteredTaskLinks, graphData.tasks, showTasks]);

  const basePositions = useMemo(
    () =>
      autoLayoutPositions(
        filteredNotes.map((n) => n.id),
        filteredNoteLinks,
        visibleTasks.map((t) => t.id),
        filteredTaskLinks,
        savedPositions,
      ),
    [filteredNoteLinks, filteredNotes, filteredTaskLinks, savedPositions, visibleTasks],
  );

  const positions = useMemo(() => {
    if (!liveOverride) return basePositions;
    return { ...basePositions, [liveOverride.key]: liveOverride.pos };
  }, [basePositions, liveOverride]);

  const zoomAtPoint = useCallback(
    (nextZoomRaw: number, clientX?: number, clientY?: number) => {
      const curr = viewportRef.current;
      const nextZoom = clampZoom(nextZoomRaw);
      if (nextZoom === curr.zoom) return;
      const el = containerRef.current;
      const rect = el?.getBoundingClientRect();
      const focalX = clientX !== undefined && rect ? clientX - rect.left : viewSize.width / 2;
      const focalY = clientY !== undefined && rect ? clientY - rect.top : viewSize.height / 2;
      const worldX = (focalX - curr.x) / curr.zoom;
      const worldY = (focalY - curr.y) / curr.zoom;
      commitViewport({
        x: focalX - worldX * nextZoom,
        y: focalY - worldY * nextZoom,
        zoom: nextZoom,
      });
    },
    [commitViewport, viewSize.height, viewSize.width],
  );

  useEffect(() => {
    if (!canvasEl) return;
    const handleWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.12 : -0.12;
        zoomAtPoint(viewportRef.current.zoom + delta, e.clientX, e.clientY);
        return;
      }
      const target = e.target as HTMLElement | null;
      const cardScroll = target?.closest<HTMLElement>('.bk-note-card-body');
      if (cardScroll && cardScroll.scrollHeight > cardScroll.clientHeight) {
        return;
      }
      e.preventDefault();
      commitViewport({
        ...viewportRef.current,
        x: viewportRef.current.x - e.deltaX,
        y: viewportRef.current.y - e.deltaY,
      });
    };
    canvasEl.addEventListener('wheel', handleWheel, { passive: false });
    return () => canvasEl.removeEventListener('wheel', handleWheel);
  }, [canvasEl, commitViewport, zoomAtPoint]);

  const fitView = useCallback(() => {
    const rects = [
      ...filteredNotes.map((n) => positions[`note:${n.id}`]),
      ...visibleTasks.map((t) => positions[`task:${t.id}`]),
    ].filter((r): r is CanvasNodePos => Boolean(r));
    if (rects.length === 0) {
      commitViewport({ x: 32, y: 32, zoom: 1 });
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const r of rects) {
      minX = Math.min(minX, r.x);
      minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + r.w);
      maxY = Math.max(maxY, r.y + r.h);
    }
    const pad = 48;
    const spanW = Math.max(1, maxX - minX + pad * 2);
    const spanH = Math.max(1, maxY - minY + pad * 2);
    const zoom = clampZoom(Math.min(1, viewSize.width / spanW, viewSize.height / spanH));
    commitViewport({
      x: (viewSize.width - (maxX - minX) * zoom) / 2 - minX * zoom,
      y: (viewSize.height - (maxY - minY) * zoom) / 2 - minY * zoom,
      zoom,
    });
  }, [commitViewport, filteredNotes, positions, viewSize.height, viewSize.width, visibleTasks]);

  const autoArrange = useCallback(() => {
    const arranged = autoLayoutPositions(
      graphData.notes.map((n) => n.id),
      graphData.noteLinks,
      graphData.tasks.map((t) => t.id),
      graphData.taskLinks,
      {},
    );
    const merged = { ...savedPositions, ...arranged };
    setSavedPositions(merged);
    saveCanvasPositions(merged);
    commitViewport({ x: 32, y: 32, zoom: 1 });
  }, [
    commitViewport,
    graphData.noteLinks,
    graphData.notes,
    graphData.taskLinks,
    graphData.tasks,
    savedPositions,
  ]);

  const cleanupGestureRef = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanupGestureRef.current?.(), []);

  const startPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (e.target !== e.currentTarget && !(e.target instanceof SVGElement)) return;
    cleanupGestureRef.current?.();
    const target = e.currentTarget;
    try {
      target.setPointerCapture(e.pointerId);
    } catch {
      // Optional in tests
    }
    const startX = e.clientX;
    const startY = e.clientY;
    const origin = { ...viewportRef.current };
    let nextVp = origin;
    let settled = false;

    const onMove = (ev: PointerEvent) => {
      nextVp = {
        x: origin.x + (ev.clientX - startX),
        y: origin.y + (ev.clientY - startY),
        zoom: origin.zoom,
      };
      viewportRef.current = nextVp;
      setViewport(nextVp);
    };
    const stop = (commit: boolean) => {
      if (settled) return;
      settled = true;
      cleanupGestureRef.current = null;
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onCancel);
      target.removeEventListener('lostpointercapture', onUp);
      try {
        if (target.hasPointerCapture(e.pointerId)) target.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if detached
      }
      if (commit) commitViewport(nextVp);
      else {
        viewportRef.current = origin;
        setViewport(origin);
      }
    };
    const onUp = () => stop(true);
    const onCancel = () => stop(false);
    cleanupGestureRef.current = () => stop(false);
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onCancel);
    target.addEventListener('lostpointercapture', onUp);
  };

  const startNodeDrag = (e: ReactPointerEvent<HTMLElement>, key: string) => {
    if (e.button !== 0) return;
    if (e.target instanceof Element && e.target.closest('button, a, input, textarea, select')) {
      return;
    }
    const initial = positions[key];
    if (!initial) return;
    cleanupGestureRef.current?.();
    e.stopPropagation();
    const handle = e.currentTarget;
    try {
      handle.setPointerCapture(e.pointerId);
    } catch {
      // Optional in tests
    }
    const startX = e.clientX;
    const startY = e.clientY;
    const zoom = viewportRef.current.zoom || 1;
    let nextPos = initial;
    let moved = false;
    let settled = false;

    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / zoom;
      const dy = (ev.clientY - startY) / zoom;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) moved = true;
      nextPos = {
        ...initial,
        x: Math.round(initial.x + dx),
        y: Math.round(initial.y + dy),
      };
      setLiveOverride({ key, pos: nextPos });
    };
    const stop = (commit: boolean) => {
      if (settled) return;
      settled = true;
      cleanupGestureRef.current = null;
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onCancel);
      handle.removeEventListener('lostpointercapture', onUp);
      try {
        if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if detached
      }
      setLiveOverride(null);
      if (commit && moved) {
        setSavedPositions((prev) => {
          const updated = { ...prev, [key]: nextPos };
          saveCanvasPosition(key, nextPos);
          return updated;
        });
      }
    };
    const onUp = () => stop(true);
    const onCancel = () => stop(false);
    cleanupGestureRef.current = () => stop(false);
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onCancel);
    handle.addEventListener('lostpointercapture', onUp);
  };

  const startNodeResize = (e: ReactPointerEvent<HTMLDivElement>, key: string, edge: ResizeEdge) => {
    if (e.button !== 0) return;
    const initial = positions[key];
    if (!initial) return;
    cleanupGestureRef.current?.();
    e.preventDefault();
    e.stopPropagation();
    const handle = e.currentTarget;
    try {
      handle.setPointerCapture(e.pointerId);
    } catch {
      // Optional in tests
    }
    const startX = e.clientX;
    const startY = e.clientY;
    const zoom = viewportRef.current.zoom || 1;
    let nextPos = initial;
    let moved = false;
    let settled = false;

    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / zoom;
      const dy = (ev.clientY - startY) / zoom;
      moved = true;
      let w = initial.w;
      let h = initial.h;
      if (edge === 'e' || edge === 'se') w += dx;
      if (edge === 's' || edge === 'se') h += dy;
      nextPos = {
        ...initial,
        w: Math.round(Math.min(Math.max(w, MIN_CARD_W), MAX_CARD_SIDE)),
        h: Math.round(Math.min(Math.max(h, MIN_CARD_H), MAX_CARD_SIDE)),
      };
      setLiveOverride({ key, pos: nextPos });
    };
    const stop = (commit: boolean) => {
      if (settled) return;
      settled = true;
      cleanupGestureRef.current = null;
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onCancel);
      handle.removeEventListener('lostpointercapture', onUp);
      try {
        if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if detached
      }
      setLiveOverride(null);
      if (commit && moved) {
        setSavedPositions((prev) => {
          const updated = { ...prev, [key]: nextPos };
          saveCanvasPosition(key, nextPos);
          return updated;
        });
      }
    };
    const onUp = () => stop(true);
    const onCancel = () => stop(false);
    cleanupGestureRef.current = () => stop(false);
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onCancel);
    handle.addEventListener('lostpointercapture', onUp);
  };

  const onNodeKeyDown = (e: ReactKeyboardEvent<HTMLElement>, key: string) => {
    if (e.target !== e.currentTarget) return;
    const step = e.shiftKey ? 64 : 16;
    let dx = 0;
    let dy = 0;
    if (e.key === 'ArrowLeft') dx = -step;
    else if (e.key === 'ArrowRight') dx = step;
    else if (e.key === 'ArrowUp') dy = -step;
    else if (e.key === 'ArrowDown') dy = step;
    else return;

    e.preventDefault();
    e.stopPropagation();
    const current = positions[key];
    if (!current) return;
    const nextPos: CanvasNodePos = { ...current, x: current.x + dx, y: current.y + dy };
    setSavedPositions((prev) => {
      const updated = { ...prev, [key]: nextPos };
      saveCanvasPosition(key, nextPos);
      return updated;
    });
  };

  const onCanvasKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isEditableTarget(e.target)) return;
    if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      zoomAtPoint(viewportRef.current.zoom + 0.15);
    } else if (e.key === '-') {
      e.preventDefault();
      zoomAtPoint(viewportRef.current.zoom - 0.15);
    } else if (e.key === '0') {
      e.preventDefault();
      commitViewport({ x: 32, y: 32, zoom: 1 });
    }
  };

  const visibleNoteCards = useMemo(
    () =>
      filteredNotes.filter((note) => {
        const key = `note:${note.id}`;
        if (activeId === note.id || focusId === note.id || liveOverride?.key === key) return true;
        const pos = positions[key];
        return !pos || isRectInViewport(pos, viewport, viewSize.width, viewSize.height);
      }),
    [
      activeId,
      filteredNotes,
      focusId,
      liveOverride?.key,
      positions,
      viewSize.height,
      viewSize.width,
      viewport,
    ],
  );

  const visibleTaskCards = useMemo(
    () =>
      visibleTasks.filter((task) => {
        const key = `task:${task.id}`;
        if (liveOverride?.key === key) return true;
        const pos = positions[key];
        return !pos || isRectInViewport(pos, viewport, viewSize.width, viewSize.height);
      }),
    [liveOverride?.key, positions, viewSize.height, viewSize.width, viewport, visibleTasks],
  );

  const stageExtent = useMemo(() => {
    let maxW = 1600;
    let maxH = 1200;
    for (const pos of Object.values(positions)) {
      maxW = Math.max(maxW, pos.x + pos.w + 200);
      maxH = Math.max(maxH, pos.y + pos.h + 200);
    }
    return { width: maxW, height: maxH };
  }, [positions]);

  if (graphQuery.isError) {
    return (
      <Alert>
        {noteErrorMessage(graphQuery.error)}{' '}
        <Button variant="secondary" onClick={() => void graphQuery.refetch()}>
          {t('common.retry', { defaultValue: 'Try again' })}
        </Button>
      </Alert>
    );
  }

  if (graphQuery.isPending) {
    return (
      <p className="text-sm text-muted" role="status">
        {t('common.loading', { defaultValue: 'Loading…' })}
      </p>
    );
  }

  return (
    <div className="space-y-3">
      {graphData.truncated && (
        <Alert tone="info">
          {t('notes.canvas.truncated', {
            defaultValue: 'Showing the first 500 active notes on the canvas.',
          })}
        </Alert>
      )}
      <div
        ref={setContainerRef}
        role="region"
        aria-label={t('notes.canvas.regionLabel', { defaultValue: 'Spatial notes canvas' })}
        tabIndex={0}
        onPointerDown={startPan}
        onKeyDown={onCanvasKeyDown}
        className="bk-spatial-canvas"
      >
        <div
          className="bk-spatial-toolbar"
          role="toolbar"
          aria-label={t('notes.canvas.controls', { defaultValue: 'Canvas controls' })}
        >
          <button
            type="button"
            className="rounded px-2 py-1 text-xs font-medium text-fg hover:bg-surface-alt"
            aria-label={t('notes.canvas.zoomOut', { defaultValue: 'Zoom out' })}
            onClick={() => zoomAtPoint(viewport.zoom - 0.15)}
          >
            −
          </button>
          <span className="min-w-12 text-center text-xs tabular-nums text-muted" data-canvas-zoom>
            {Math.round(viewport.zoom * 100)}%
          </span>
          <button
            type="button"
            className="rounded px-2 py-1 text-xs font-medium text-fg hover:bg-surface-alt"
            aria-label={t('notes.canvas.zoomIn', { defaultValue: 'Zoom in' })}
            onClick={() => zoomAtPoint(viewport.zoom + 0.15)}
          >
            +
          </button>
          <button
            type="button"
            className="rounded px-2 py-1 text-xs text-fg hover:bg-surface-alt"
            onClick={fitView}
          >
            {t('notes.canvas.fit', { defaultValue: 'Fit' })}
          </button>
          <button
            type="button"
            className="rounded px-2 py-1 text-xs text-fg hover:bg-surface-alt"
            onClick={autoArrange}
          >
            {t('notes.canvas.arrange', { defaultValue: 'Auto-arrange' })}
          </button>
          <button
            type="button"
            aria-pressed={showTasks}
            className={`rounded px-2 py-1 text-xs ${showTasks ? 'bg-accent/15 text-fg' : 'text-muted hover:bg-surface-alt'}`}
            onClick={() => setShowTasks((v) => !v)}
          >
            {t('notes.canvas.tasks', { defaultValue: 'Tasks' })}
          </button>
          {onCreateNote && (
            <Button className="px-2.5 py-1 text-xs" onClick={onCreateNote} busy={creating}>
              {t('notes.new', { defaultValue: 'New note' })}
            </Button>
          )}
        </div>

        <div
          className="bk-spatial-stage"
          style={{
            width: stageExtent.width,
            height: stageExtent.height,
            transform: `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.zoom})`,
          }}
        >
          <svg
            aria-hidden="true"
            className="bk-spatial-edges"
            width={stageExtent.width}
            height={stageExtent.height}
          >
            {filteredNoteLinks.map((edge) => {
              const from = positions[`note:${edge.fromNoteId}`];
              const to = positions[`note:${edge.toNoteId}`];
              if (!from || !to) return null;
              return (
                <path
                  key={`nn:${edge.fromNoteId}->${edge.toNoteId}`}
                  data-edge-kind="note"
                  className="bk-spatial-edge"
                  d={edgePath(from, to)}
                />
              );
            })}
            {filteredTaskLinks.map((edge) => {
              const from = positions[`note:${edge.noteId}`];
              const to = positions[`task:${edge.taskId}`];
              if (!from || !to) return null;
              return (
                <path
                  key={`nt:${edge.noteId}->${edge.taskId}`}
                  data-edge-kind="task"
                  className="bk-spatial-edge-task"
                  d={edgePath(from, to)}
                />
              );
            })}
          </svg>

          {visibleNoteCards.map((note) => {
            const key = `note:${note.id}`;
            const pos = positions[key];
            if (!pos) return null;
            const isActive = activeId === note.id;
            const autoFocus = focusId === note.id;
            const placeholder = (
              <div className="flex min-h-0 flex-1 flex-col">
                <div className="cursor-grab" onPointerDown={(e) => startNodeDrag(e, key)}>
                  <NoteCardTitlebar
                    title={note.title}
                    actions={
                      <div className="flex items-center gap-0.5">
                        {note.pinned && (
                          <span className="shrink-0 px-1 text-accent">
                            <StarIcon filled />
                          </span>
                        )}
                        <button
                          type="button"
                          className="rounded px-1.5 py-0.5 text-xs text-muted hover:bg-surface-alt hover:text-fg"
                          aria-label={t('notes.editCard', { defaultValue: 'Edit note' })}
                          onClick={(e) => {
                            e.stopPropagation();
                            onActivate(note.id);
                          }}
                        >
                          {t('notes.editShort', { defaultValue: 'Edit' })}
                        </button>
                      </div>
                    }
                  />
                </div>
                <div
                  data-note-preview={note.id}
                  className="min-h-0 flex-1 cursor-text overflow-hidden px-3 pt-1"
                  onClick={(e) => {
                    const target = e.target as HTMLElement | null;
                    if (target?.closest('a, button')) return;
                    onActivate(note.id);
                  }}
                >
                  {note.preview?.length ? (
                    <NotePreview blocks={note.preview} />
                  ) : (
                    note.snippet && (
                      <p className="whitespace-pre-line text-sm text-muted">{note.snippet}</p>
                    )
                  )}
                </div>
                <div className="flex flex-wrap items-end justify-between gap-2 px-3 pb-2 pt-1">
                  <div className="flex flex-wrap gap-1">
                    {note.tags.map((tg) => (
                      <span
                        key={tg}
                        className="rounded-full bg-surface-alt px-2 py-0.5 text-xs text-muted"
                      >
                        #{tg}
                      </span>
                    ))}
                  </div>
                  <time className="ml-auto text-xs text-muted" dateTime={note.updatedAt}>
                    {new Date(note.updatedAt).toLocaleString(localeTag())}
                  </time>
                </div>
              </div>
            );

            return (
              <div
                key={key}
                role="article"
                tabIndex={0}
                aria-label={note.title || t('notes.untitled', { defaultValue: 'Untitled' })}
                data-canvas-node={key}
                data-note-id={note.id}
                onKeyDown={(e) => onNodeKeyDown(e, key)}
                className={`bk-note-card bk-spatial-card${isActive ? ' bk-spatial-card-active' : ''}`}
                style={{
                  width: pos.w,
                  height: pos.h,
                  transform: `translate3d(${pos.x}px, ${pos.y}px, 0)`,
                }}
              >
                {isActive || autoFocus ? (
                  <div
                    className="flex min-h-0 flex-1 flex-col"
                    onPointerDown={(e) => {
                      const target = e.target as HTMLElement | null;
                      if (target?.closest('.bk-note-card-handle')) {
                        startNodeDrag(e, key);
                      }
                    }}
                  >
                    <NoteCardEditor noteId={note.id} autoFocus={autoFocus} fallback={placeholder} />
                  </div>
                ) : (
                  placeholder
                )}
                {RESIZE_EDGES.map((edge) => (
                  <div
                    key={edge}
                    aria-hidden="true"
                    data-canvas-resize={edge}
                    className={`bk-card-edge bk-card-edge-${edge}`}
                    onPointerDown={(e) => startNodeResize(e, key, edge)}
                  />
                ))}
              </div>
            );
          })}

          {visibleTaskCards.map((task) => {
            const key = `task:${task.id}`;
            const pos = positions[key];
            if (!pos) return null;
            const synced = syncState.tasks.get(task.id);
            const completed = synced ? synced.isCompleted : task.completed;
            const project = syncState.projects.get(task.projectId);
            const canEdit = project ? ['owner', 'admin', 'editor'].includes(project.role) : true;
            return (
              <div
                key={key}
                role="article"
                tabIndex={0}
                aria-label={task.content}
                data-canvas-node={key}
                data-task-node={task.id}
                onKeyDown={(e) => onNodeKeyDown(e, key)}
                className="bk-spatial-task-card"
                style={{
                  width: pos.w,
                  height: pos.h,
                  transform: `translate3d(${pos.x}px, ${pos.y}px, 0)`,
                }}
              >
                <div
                  className="flex cursor-grab items-center justify-between gap-2 text-xs text-muted"
                  onPointerDown={(e) => startNodeDrag(e, key)}
                >
                  <span>
                    {project?.name ?? t('notes.canvas.linkedTask', { defaultValue: 'Task' })}
                  </span>
                  <Link
                    to="/projects/$projectId"
                    params={{ projectId: task.projectId }}
                    className="underline hover:text-fg"
                    onClick={(e) => e.stopPropagation()}
                  >
                    {t('notes.canvas.openProject', { defaultValue: 'Open' })}
                  </Link>
                </div>
                <label className="mt-1 flex cursor-pointer items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={completed}
                    disabled={!canEdit}
                    onChange={() => {
                      send(completed ? 'task_uncomplete' : 'task_complete', { id: task.id });
                      void client.invalidateQueries({ queryKey: notesKeys.graph() });
                    }}
                    className="mt-0.5 accent-accent"
                  />
                  <span
                    className={`line-clamp-2 ${completed ? 'text-muted line-through' : 'text-fg'}`}
                  >
                    {task.content}
                  </span>
                </label>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
