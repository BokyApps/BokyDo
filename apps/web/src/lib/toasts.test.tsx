// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider, useToast } from './toasts.js';

function Harness({ onUndo }: { onUndo: () => void }) {
  const show = useToast();
  return (
    <div>
      <button
        type="button"
        data-testid="trigger"
        onClick={() => show({ message: 'Deleted', action: { label: 'Undo', onClick: onUndo } })}
      >
        Show
      </button>
      <div data-testid="editor" contentEditable suppressContentEditableWarning>
        hello
      </div>
      <div data-testid="plain" tabIndex={0}>
        outside
      </div>
    </div>
  );
}

describe('ToastProvider Ctrl/Cmd+Z undo shortcut', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    host?.remove();
    root = null;
    host = null;
  });

  it('ignores Ctrl+Z inside contentEditable editors but triggers undo outside them', () => {
    const undo = vi.fn();
    host = document.createElement('div');
    document.body.appendChild(host);
    const createdRoot = createRoot(host);
    root = createdRoot;
    act(() => {
      createdRoot.render(
        <ToastProvider>
          <Harness onUndo={undo} />
        </ToastProvider>,
      );
    });

    const trigger = host.querySelector('[data-testid="trigger"]') as HTMLButtonElement;
    act(() => trigger.click());

    const editor = host.querySelector('[data-testid="editor"]') as HTMLDivElement;
    // happy-dom implements isContentEditable from attribute/property; ensure true in both.
    Object.defineProperty(editor, 'isContentEditable', { configurable: true, value: true });
    act(() => {
      editor.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }),
      );
    });
    expect(undo).not.toHaveBeenCalled();

    const plain = host.querySelector('[data-testid="plain"]') as HTMLDivElement;
    act(() => {
      plain.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    });
    expect(undo).toHaveBeenCalledTimes(1);
  });
});
