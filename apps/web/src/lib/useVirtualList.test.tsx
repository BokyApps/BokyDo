// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useVirtualList } from './useVirtualList.js';

let container: HTMLDivElement;
let scroller: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  scroller = document.createElement('div');
  scroller.id = 'main';
  Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
  vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
    top: 0,
    left: 0,
    bottom: 400,
    right: 600,
    width: 600,
    height: 400,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  container = document.createElement('div');
  scroller.appendChild(container);
  document.body.appendChild(scroller);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  scroller.remove();
  vi.restoreAllMocks();
});

function TestList({
  count,
  estimateSize = 50,
  overscan = 4,
  threshold = 80,
  forceIndices,
  onReady,
}: {
  count: number;
  estimateSize?: number;
  overscan?: number;
  threshold?: number;
  forceIndices?: ReadonlySet<number>;
  onReady?: (scrollToIndex: (index: number) => void) => void;
}) {
  const { virtualized, indices, topPad, bottomPad, setListElement, measureItem, scrollToIndex } =
    useVirtualList({
      count,
      estimateSize,
      overscan,
      threshold,
      ...(forceIndices ? { forceIndices } : {}),
    });
  onReady?.(scrollToIndex);
  return (
    <ul
      ref={setListElement}
      data-virtualized={virtualized ? 'true' : 'false'}
      data-top-pad={topPad}
      data-bottom-pad={bottomPad}
    >
      {indices.map((idx) => (
        <li key={idx} ref={measureItem(idx)} data-row-index={idx}>
          Row {idx}
        </li>
      ))}
    </ul>
  );
}

describe('useVirtualList', () => {
  it('renders every row untouched below threshold', async () => {
    await act(async () => root.render(<TestList count={25} threshold={80} />));
    const ul = container.querySelector('ul');
    expect(ul?.dataset.virtualized).toBe('false');
    expect(container.querySelectorAll('[data-row-index]').length).toBe(25);
    expect(ul?.dataset.topPad).toBe('0');
    expect(ul?.dataset.bottomPad).toBe('0');
  });

  it('mounts only visible + overscan rows above threshold and updates on scroll', async () => {
    await act(async () => root.render(<TestList count={200} estimateSize={50} overscan={4} />));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const ul = container.querySelector('ul');
    expect(ul?.dataset.virtualized).toBe('true');
    const initialIndices = [...container.querySelectorAll<HTMLElement>('[data-row-index]')].map(
      (el) => Number(el.dataset.rowIndex),
    );
    expect(initialIndices.length).toBeLessThan(30);
    expect(initialIndices[0]).toBe(0);
    expect(Number(ul?.dataset.bottomPad)).toBeGreaterThan(0);

    await act(async () => {
      scroller.scrollTop = 2500; // index ~50
      scroller.dispatchEvent(new Event('scroll'));
    });

    const scrolledIndices = [...container.querySelectorAll<HTMLElement>('[data-row-index]')].map(
      (el) => Number(el.dataset.rowIndex),
    );
    expect(scrolledIndices[0]).toBeGreaterThan(35);
    expect(scrolledIndices).toContain(50);
    expect(Number(ul?.dataset.topPad)).toBeGreaterThan(0);
  });

  it('keeps forced indices mounted when scrolled away and scrolls to index on demand', async () => {
    let scrollTo: (idx: number) => void = () => {};
    await act(async () =>
      root.render(
        <TestList
          count={200}
          estimateSize={50}
          overscan={2}
          forceIndices={new Set([180])}
          onReady={(fn) => {
            scrollTo = fn;
          }}
        />,
      ),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    const indicesWithForced = [...container.querySelectorAll<HTMLElement>('[data-row-index]')].map(
      (el) => Number(el.dataset.rowIndex),
    );
    expect(indicesWithForced).toContain(180);

    await act(async () => {
      scrollTo(120);
    });
    expect(scroller.scrollTop).toBe(120 * 50 + 50 - 400);
    const afterJump = [...container.querySelectorAll<HTMLElement>('[data-row-index]')].map((el) =>
      Number(el.dataset.rowIndex),
    );
    expect(afterJump).toContain(120);
  });
});
