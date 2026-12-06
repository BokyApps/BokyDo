// @vitest-environment happy-dom
import type { NoteGraphResponse, NoteSummary } from '@bokydo/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoLayoutPositions, readCanvasPositions } from '../../lib/note-layout.js';
import NotesCanvas, {
  clampZoom,
  edgePath,
  isRectInViewport,
  screenToWorld,
} from './NotesCanvas.js';

const mockSend = vi.fn();
let mockGraph: NoteGraphResponse = {
  notes: [],
  noteLinks: [],
  tasks: [],
  taskLinks: [],
  truncated: false,
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _key,
  }),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, className }: { children: ReactNode; className?: string }) => (
    <a className={className} href="#mock">
      {children}
    </a>
  ),
}));

vi.mock('../../lib/notes-offline.js', () => ({
  noteGraphQueryOffline: () => ({
    queryKey: ['notes', 'graph'],
    queryFn: async () => mockGraph,
  }),
}));

vi.mock('../../lib/sync.js', () => ({
  useSyncState: () => ({
    tasks: new Map(),
    projects: new Map([['p1', { id: 'p1', name: 'Work', role: 'owner' }]]),
  }),
  useSend: () => mockSend,
}));

vi.mock('./NoteDetail.js', () => ({
  NoteCardEditor: ({ noteId, fallback }: { noteId: string; fallback: unknown }) => (
    <>
      <span hidden data-canvas-editor-mounted={noteId} />
      {fallback}
    </>
  ),
}));

const noteSummary = (id: string, title: string): NoteSummary =>
  ({
    id,
    title,
    snippet: `${title} body`,
    preview: [],
    tags: ['work'],
    state: 'active',
    pinned: false,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
  }) as NoteSummary;

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  mockSend.mockReset();
  localStorage.clear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  queryClient.clear();
  localStorage.clear();
});

describe('NotesCanvas pure geometry helpers', () => {
  it('clamps zoom bounds and transforms screen coordinates to world space', () => {
    expect(clampZoom(0.1)).toBe(0.25);
    expect(clampZoom(5)).toBe(2);
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(screenToWorld(232, 132, { left: 0, top: 0 }, { x: 32, y: 32, zoom: 2 })).toEqual({
      x: 100,
      y: 50,
    });
  });

  it('culls out-of-viewport rectangles and produces smooth SVG Bezier edge paths', () => {
    const vp = { x: 0, y: 0, zoom: 1 };
    expect(isRectInViewport({ x: 50, y: 50, w: 300, h: 240 }, vp, 800, 600)).toBe(true);
    expect(isRectInViewport({ x: 5000, y: 5000, w: 300, h: 240 }, vp, 800, 600)).toBe(false);
    const d = edgePath({ x: 0, y: 0, w: 100, h: 100 }, { x: 400, y: 0, w: 100, h: 100 });
    expect(d.startsWith('M 50 50 C ')).toBe(true);
    expect(d.endsWith('450 50')).toBe(true);
  });

  it('computes non-overlapping autoLayoutPositions preserving existing nodes', () => {
    const pos = autoLayoutPositions(
      ['n1', 'n2'],
      [{ fromNoteId: 'n1', toNoteId: 'n2' }],
      ['t1'],
      [{ noteId: 'n1', taskId: 't1' }],
      { 'note:n1': { x: 40, y: 40, w: 300, h: 240 } },
    );
    expect(pos['note:n1']).toEqual({ x: 40, y: 40, w: 300, h: 240 });
    expect(pos['note:n2']).toBeDefined();
    expect(pos['task:t1']).toBeDefined();
    expect(pos['note:n2']).not.toEqual(pos['note:n1']);
  });
});

describe('NotesCanvas component', () => {
  async function renderCanvas(activeId: string | null = null, onActivate = vi.fn()) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <NotesCanvas
            userId="u1"
            q=""
            tag={null}
            focusId={null}
            activeId={activeId}
            onActivate={onActivate}
          />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    return onActivate;
  }

  it('renders note cards, SVG edges, interactive task cards, zoom controls, arrow nudge, and truncated notice', async () => {
    mockGraph = {
      notes: [noteSummary('n1', 'Design Doc'), noteSummary('n2', 'API Notes')],
      noteLinks: [{ fromNoteId: 'n1', toNoteId: 'n2' }],
      tasks: [{ id: 't1', content: 'Ship spatial view', projectId: 'p1', completed: false }],
      taskLinks: [{ noteId: 'n1', taskId: 't1', sources: ['body'] }],
      truncated: true,
    };
    const onActivate = await renderCanvas('n1');

    expect(container.querySelector('[role="status"], [role="alert"]')?.textContent).toContain(
      'first 500 active notes',
    );
    expect(container.querySelectorAll('[data-canvas-edge], [data-edge-kind]').length).toBe(2);
    expect(container.querySelectorAll('[data-canvas-editor-mounted="n1"]').length).toBe(1);
    expect(container.querySelectorAll('[data-canvas-editor-mounted="n2"]').length).toBe(0);

    // Click second note preview triggers activation callback
    const preview2 = container.querySelector<HTMLElement>('[data-note-preview="n2"]');
    await act(async () => {
      preview2?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onActivate).toHaveBeenCalledWith('n2');

    // Toggle task card completion dispatches task_complete command
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox).not.toBeNull();
    await act(async () => {
      checkbox?.click();
    });
    expect(mockSend).toHaveBeenCalledWith('task_complete', { id: 't1' });

    // Zoom in button updates zoom readout
    const zoomIn = container.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]');
    await act(async () => {
      zoomIn?.click();
    });
    expect(container.querySelector('[data-canvas-zoom]')?.textContent).toBe('115%');

    // Keyboard ArrowRight nudges the focused canvas node and saves position
    const node1 = container.querySelector<HTMLElement>('[data-canvas-node="note:n1"]');
    expect(node1).not.toBeNull();
    const beforeX = readCanvasPositions()['note:n1']?.x ?? 40;
    await act(async () => {
      node1?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(readCanvasPositions()['note:n1']?.x).toBe(beforeX + 16);
  });

  it('activates an inactive note via its Edit note button and pans the stage on background drag', async () => {
    mockGraph = {
      notes: [noteSummary('n1', 'First'), noteSummary('n2', 'Second')],
      noteLinks: [],
      tasks: [],
      taskLinks: [],
      truncated: false,
    };
    const onActivate = await renderCanvas('n1');

    const editBtn = container.querySelector<HTMLButtonElement>(
      '[data-canvas-node="note:n2"] button[aria-label="Edit note"]',
    );
    expect(editBtn).not.toBeNull();
    await act(async () => {
      editBtn?.click();
    });
    expect(onActivate).toHaveBeenCalledWith('n2');

    const canvas = container.querySelector<HTMLElement>('.bk-spatial-canvas');
    const stage = container.querySelector<HTMLElement>('.bk-spatial-stage');
    expect(canvas).not.toBeNull();
    expect(stage).not.toBeNull();
    const initialTransform = stage?.style.transform ?? '';
    const PointerCtor = globalThis.PointerEvent ?? MouseEvent;

    await act(async () => {
      canvas?.dispatchEvent(
        new PointerCtor('pointerdown', { bubbles: true, button: 0, clientX: 100, clientY: 120 }),
      );
      canvas?.dispatchEvent(
        new PointerCtor('pointermove', { bubbles: true, button: 0, clientX: 165, clientY: 195 }),
      );
      canvas?.dispatchEvent(
        new PointerCtor('pointerup', { bubbles: true, button: 0, clientX: 165, clientY: 195 }),
      );
    });

    expect(stage?.style.transform).not.toBe(initialTransform);
    expect(stage?.style.transform).toContain('translate3d(');
  });
});
