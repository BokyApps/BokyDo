import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface UseVirtualListOptions {
  count: number;
  estimateSize?: number;
  overscan?: number;
  threshold?: number;
  forceIndices?: ReadonlySet<number>;
  scrollElement?: () => HTMLElement | null;
}

export interface UseVirtualListResult {
  virtualized: boolean;
  indices: number[];
  topPad: number;
  bottomPad: number;
  setListElement: (el: HTMLElement | null) => void;
  measureItem: (index: number) => (el: HTMLElement | null) => void;
  measureElement: (index: number, el: HTMLElement | null) => void;
  scrollToIndex: (index: number) => void;
}

interface VirtualWindow {
  start: number;
  end: number;
  topPad: number;
  bottomPad: number;
  /** Offset sum for each item prior to `start` and after `end`, captured from latest layout pass. */
  countAtMeasure: number;
}

const DEFAULT_VIEWPORT_HEIGHT = 800;

function initialWindow(count: number, estimateSize: number, overscan: number): VirtualWindow {
  if (count <= 0) {
    return { start: 0, end: -1, topPad: 0, bottomPad: 0, countAtMeasure: 0 };
  }
  const visibleCount = Math.ceil(DEFAULT_VIEWPORT_HEIGHT / estimateSize);
  const end = Math.min(count - 1, visibleCount + overscan - 1);
  return {
    start: 0,
    end,
    topPad: 0,
    bottomPad: Math.max(0, count - 1 - end) * estimateSize,
    countAtMeasure: count,
  };
}

function resolveScrollContainer(
  listEl: HTMLElement | null,
  explicit?: () => HTMLElement | null,
): HTMLElement | null {
  if (explicit) {
    const chosen = explicit();
    if (chosen) return chosen;
  }
  if (listEl) {
    const main = listEl.closest('#main');
    if (main instanceof HTMLElement) return main;
  }
  if (typeof document !== 'undefined') {
    const byId = document.getElementById('main');
    if (byId) return byId;
  }
  return null;
}

function sizeAt(heights: Map<number, number>, index: number, estimateSize: number): number {
  return heights.get(index) ?? estimateSize;
}

function offsetBefore(heights: Map<number, number>, index: number, estimateSize: number): number {
  let total = 0;
  for (let i = 0; i < index; i += 1) {
    total += sizeAt(heights, i, estimateSize);
  }
  return total;
}

function getListTopInScroll(listEl: HTMLElement | null, scrollEl: HTMLElement | null): number {
  if (!listEl || !scrollEl || listEl === scrollEl) return 0;
  const listRect = listEl.getBoundingClientRect();
  const scrollRect = scrollEl.getBoundingClientRect();
  // Headless DOM engines (happy-dom/jsdom) report zero-sized rects without shifting for scrollTop.
  if (listRect.width === 0 && listRect.height === 0) return 0;
  return Math.max(0, listRect.top - scrollRect.top + scrollEl.scrollTop);
}

function computeWindow(
  count: number,
  estimateSize: number,
  overscan: number,
  heights: Map<number, number>,
  listEl: HTMLElement | null,
  scrollEl: HTMLElement | null,
): VirtualWindow {
  if (count <= 0) {
    return { start: 0, end: -1, topPad: 0, bottomPad: 0, countAtMeasure: 0 };
  }

  const scrollTop = scrollEl ? scrollEl.scrollTop : 0;
  const viewHeight =
    scrollEl && scrollEl.clientHeight > 0 ? scrollEl.clientHeight : DEFAULT_VIEWPORT_HEIGHT;

  const listTopInScroll = getListTopInScroll(listEl, scrollEl);

  const visibleTop = Math.max(0, scrollTop - listTopInScroll);
  const visibleBottom = Math.max(visibleTop + viewHeight, viewHeight);

  let y = 0;
  let firstVisible = 0;
  let foundFirst = false;
  let lastVisible = count - 1;

  for (let i = 0; i < count; i += 1) {
    const h = sizeAt(heights, i, estimateSize);
    const nextY = y + h;
    if (!foundFirst && nextY > visibleTop) {
      firstVisible = i;
      foundFirst = true;
    }
    if (y >= visibleBottom) {
      lastVisible = Math.max(firstVisible, i - 1);
      break;
    }
    y = nextY;
  }
  if (!foundFirst) {
    firstVisible = Math.max(0, count - 1);
    lastVisible = Math.max(0, count - 1);
  }

  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(count - 1, lastVisible + overscan);

  let topPad = 0;
  for (let i = 0; i < start; i += 1) {
    topPad += sizeAt(heights, i, estimateSize);
  }
  let bottomPad = 0;
  for (let i = end + 1; i < count; i += 1) {
    bottomPad += sizeAt(heights, i, estimateSize);
  }

  return { start, end, topPad, bottomPad, countAtMeasure: count };
}

/**
 * Windowed virtual list hook for long flat or top-level task lists scrolling inside `#main`.
 * Renders all rows untouched when `count < threshold`, preserving nested drag-and-drop and layout
 * for normal-sized projects.
 */
export function useVirtualList(options: UseVirtualListOptions): UseVirtualListResult {
  const {
    count,
    estimateSize = 44,
    overscan = 8,
    threshold = 80,
    forceIndices,
    scrollElement,
  } = options;

  const virtualized = count >= threshold;
  const [listEl, setListEl] = useState<HTMLElement | null>(null);
  const [windowState, setWindowState] = useState<VirtualWindow>(() =>
    initialWindow(count, estimateSize, overscan),
  );

  const heightsRef = useRef<Map<number, number>>(new Map());
  const listElRef = useRef<HTMLElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const rowCleanupRef = useRef<Map<number, () => void>>(new Map());

  const setListElement = useCallback((el: HTMLElement | null) => {
    listElRef.current = el;
    setListEl(el);
  }, []);

  const recalc = useCallback(() => {
    if (!virtualized) return;
    const container = resolveScrollContainer(listElRef.current, scrollElement);
    const next = computeWindow(
      count,
      estimateSize,
      overscan,
      heightsRef.current,
      listElRef.current,
      container,
    );
    setWindowState((prev) =>
      prev.start === next.start &&
      prev.end === next.end &&
      prev.topPad === next.topPad &&
      prev.bottomPad === next.bottomPad &&
      prev.countAtMeasure === next.countAtMeasure
        ? prev
        : next,
    );
  }, [count, estimateSize, overscan, scrollElement, virtualized]);

  const scheduleRecalc = useCallback(() => {
    if (!virtualized) return;
    if (rafRef.current !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        recalc();
      });
    } else {
      recalc();
    }
  }, [recalc, virtualized]);

  useEffect(() => {
    if (!virtualized) return;
    const container = resolveScrollContainer(listEl, scrollElement);
    const frameId =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => recalc()) : null;
    if (frameId === null) {
      // Non-DOM fallback environments without rAF
      const t = setTimeout(recalc, 0);
      return () => clearTimeout(t);
    }

    const onScroll = () => recalc();
    container?.addEventListener('scroll', onScroll, { passive: true });
    let ro: ResizeObserver | null = null;
    if (container && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => recalc());
      ro.observe(container);
    }

    return () => {
      cancelAnimationFrame(frameId);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      container?.removeEventListener('scroll', onScroll);
      ro?.disconnect();
    };
  }, [listEl, recalc, scrollElement, virtualized]);

  const measureElement = useCallback(
    (index: number, el: HTMLElement | null) => {
      const prevCleanup = rowCleanupRef.current.get(index);
      if (prevCleanup) {
        prevCleanup();
        rowCleanupRef.current.delete(index);
      }
      if (!el || !virtualized) return;

      const record = (height: number) => {
        if (height <= 0) return;
        const prev = heightsRef.current.get(index);
        if (prev !== undefined && Math.abs(prev - height) < 1) return;
        heightsRef.current.set(index, Math.round(height));
        scheduleRecalc();
      };

      const rectHeight = el.getBoundingClientRect().height || el.offsetHeight;
      record(rectHeight);

      if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver((entries) => {
          const entry = entries[0];
          const h = entry ? entry.contentRect.height : el.getBoundingClientRect().height;
          record(h);
        });
        ro.observe(el);
        rowCleanupRef.current.set(index, () => ro.disconnect());
      }
    },
    [scheduleRecalc, virtualized],
  );

  const measureItem = useCallback(
    (index: number) => (el: HTMLElement | null) => measureElement(index, el),
    [measureElement],
  );

  useEffect(() => {
    const cleanups = rowCleanupRef.current;
    return () => {
      for (const cleanup of cleanups.values()) cleanup();
      cleanups.clear();
    };
  }, []);

  const scrollToIndex = useCallback(
    (index: number) => {
      if (index < 0 || index >= count) return;
      const container = resolveScrollContainer(listElRef.current, scrollElement);
      if (!container) return;

      const listTopInScroll = getListTopInScroll(listElRef.current, container);

      const itemOffset = offsetBefore(heightsRef.current, index, estimateSize);
      const itemSize = sizeAt(heightsRef.current, index, estimateSize);
      const itemTop = listTopInScroll + itemOffset;
      const itemBottom = itemTop + itemSize;
      const viewHeight =
        container.clientHeight > 0 ? container.clientHeight : DEFAULT_VIEWPORT_HEIGHT;
      const viewTop = container.scrollTop;
      const viewBottom = viewTop + viewHeight;

      if (itemTop < viewTop) {
        container.scrollTop = Math.max(0, itemTop);
      } else if (itemBottom > viewBottom) {
        container.scrollTop = Math.max(0, itemBottom - viewHeight);
      }
      recalc();
    },
    [count, estimateSize, recalc, scrollElement],
  );

  return useMemo(() => {
    if (!virtualized) {
      return {
        virtualized: false,
        indices: Array.from({ length: count }, (_, i) => i),
        topPad: 0,
        bottomPad: 0,
        setListElement,
        measureItem,
        measureElement,
        scrollToIndex,
      };
    }

    const staleCount = windowState.countAtMeasure !== count;
    const uninitialized = staleCount && windowState.end < 0 && count > 0;
    const defaultEnd = Math.min(
      count - 1,
      Math.ceil(DEFAULT_VIEWPORT_HEIGHT / estimateSize) + overscan - 1,
    );
    const clampedEnd = uninitialized ? defaultEnd : Math.min(count - 1, windowState.end);
    const clampedStart = uninitialized ? 0 : Math.min(windowState.start, Math.max(0, clampedEnd));

    const indexSet = new Set<number>();
    for (let i = clampedStart; i <= clampedEnd; i += 1) {
      indexSet.add(i);
    }

    let forcedBefore = 0;
    let forcedAfter = 0;
    if (forceIndices) {
      for (const idx of forceIndices) {
        if (idx >= 0 && idx < count && !indexSet.has(idx)) {
          indexSet.add(idx);
          if (idx < clampedStart) forcedBefore += 1;
          else if (idx > clampedEnd) forcedAfter += 1;
        }
      }
    }

    const indices = [...indexSet].sort((a, b) => a - b);
    const rawTopPad = staleCount ? clampedStart * estimateSize : windowState.topPad;
    const rawBottomPad = staleCount
      ? Math.max(0, count - 1 - clampedEnd) * estimateSize
      : windowState.bottomPad;

    return {
      virtualized: true,
      indices,
      topPad: Math.max(0, rawTopPad - forcedBefore * estimateSize),
      bottomPad: Math.max(0, rawBottomPad - forcedAfter * estimateSize),
      setListElement,
      measureItem,
      measureElement,
      scrollToIndex,
    };
  }, [
    count,
    estimateSize,
    forceIndices,
    measureElement,
    measureItem,
    overscan,
    scrollToIndex,
    setListElement,
    virtualized,
    windowState,
  ]);
}
