import { getSchema, type Editor, type JSONContent } from '@tiptap/core';
import Blockquote from '@tiptap/extension-blockquote';
import Bold from '@tiptap/extension-bold';
import Code from '@tiptap/extension-code';
import CodeBlock from '@tiptap/extension-code-block';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import Heading from '@tiptap/extension-heading';
import HorizontalRule from '@tiptap/extension-horizontal-rule';
import Italic from '@tiptap/extension-italic';
import { BulletList, ListItem, ListKeymap, OrderedList } from '@tiptap/extension-list';
import Paragraph from '@tiptap/extension-paragraph';
import Strike from '@tiptap/extension-strike';
import TaskItem from '@tiptap/extension-task-item';
import TaskList from '@tiptap/extension-task-list';
import Text from '@tiptap/extension-text';
import { Dropcursor, Gapcursor, UndoRedo } from '@tiptap/extensions';
import { EditorContent, useEditor } from '@tiptap/react';
import { closeHistory } from '@tiptap/pm/history';
import { DOMSerializer, type Fragment, type Slice } from '@tiptap/pm/model';
import { EditorState, type NodeSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  EMPTY_CALLBACKS,
  getCallbacks,
  registerCallbacks,
  type CensorSettledOutcome,
  type NoteCallbacks,
  type RemoveCensorFailure,
  type RevealAnchor,
  type SerializedNoteBody,
} from './callbacks.js';
import {
  clipboardTextSerializer,
  createDragCopyController,
  refuseCutIfCensored,
  type DragCopyController,
} from './clipboard.js';
import { CensoredRemovalTracker, type CensorSaveResult } from './censor-command.js';
import {
  docToMarkdown,
  markdownToDoc,
  sanitizeClipboardHtml,
  verifyDocMarkdown,
} from './markdown.js';
import { noteNodes } from './nodes.js';
import {
  SourceMeta,
  stripPrivateAttrsFromFragment,
  stripTransientAttrsFromSlice,
} from './source-meta.js';
import { safeTableExtensions } from './table.js';
import { Toolbar } from './Toolbar.js';
import { RevealOverlay, type RevealState } from './RevealOverlay.js';

export interface NoteEditorProps {
  markdown: string;
  onChange: (markdown: string) => void;
  editable?: boolean;
  /**
   * Bumped when the page adopts a whole new document from the server (Load their version, a
   * live-sync adoption). The next external Markdown application then rebuilds the
   * editor state with a fresh history — the same mechanism a local censor commit uses — so Undo
   * can never step back to a body the server replaced, including plaintext another tab censored.
   */
  historyResetKey?: number;
  /** Upload a pasted/dropped/picked file; resolves to its note-file id. */
  onUploadFile?: (file: File) => Promise<{ id: string; filename: string; contentType: string }>;
  /** Navigate to an internal target (bokydo:note/<id> or bokydo:task/<id>). */
  onOpenInternal?: (kind: 'note' | 'task', id: string) => void;
  /** Search callbacks for the link picker. */
  searchNotes?: (q: string) => Promise<{ id: string; title: string }[]>;
  searchTasks?: (q: string) => Promise<{ id: string; content: string }[]>;
  /** Censor hooks (crypto is supplied by the caller; the editor never stores passwords). */
  onCensor?: (plaintextMarkdown: string) => Promise<string | null>;
  /** The verified token body is saved directly by the page; the editor stays read-only until it
   *  resolves and only a successful save restores editing. */
  onCensoredBody?: (body: string, token: string) => Promise<CensorSaveResult>;
  /** CONTRACT CHANGE: Reveal is fire-and-forget; the page owns the plaintext overlay. */
  onReveal?: (token: string, anchor: RevealAnchor) => void;
  onUncensor?: (token: string) => Promise<string | null>;
  /** Called when a Cut is refused because the selection contains a censored node. */
  onProtectedCut?: () => void;
  /** The editor's verdict after a censor attempt (the page releases the body pause here). */
  onCensorSettled?: (outcome: CensorSettledOutcome) => void;
  /** A Remove-censor result could not be applied safely; nothing was changed. */
  onRemoveCensorFailed?: (reason: RemoveCensorFailure) => void;
  /**
   * The Markdown just emitted, plus a verifier the page can call off the keystroke path (on the
   * autosave debounce, before a keepalive PATCH). The closure keeps markdown-it inside the lazy
   * editor chunk: the page never imports the Markdown module.
   */
  onSerialized?: (snapshot: SerializedNoteBody) => void;
  /** CONTRACT CHANGE: the page owns the reveal lifecycle and passes its state down. The overlay
   *  is rendered here (in the lazy editor chunk) via a portal to document.body — outside the
   *  editor root DOM. Keeping it in the lazy chunk avoids pulling react-dom into the entry. */
  revealState?: RevealState | null;
  onCloseReveal?: () => void;
}

function toCallbacks(props: NoteEditorProps): NoteCallbacks {
  return {
    onUploadFile: props.onUploadFile,
    onOpenInternal: props.onOpenInternal,
    searchNotes: props.searchNotes,
    searchTasks: props.searchTasks,
    onCensor: props.onCensor,
    onCensoredBody: props.onCensoredBody,
    onReveal: props.onReveal,
    onUncensor: props.onUncensor,
    onProtectedCut: props.onProtectedCut,
    onCensorSettled: props.onCensorSettled,
    onRemoveCensorFailed: props.onRemoveCensorFailed,
  };
}

export function buildExtensions() {
  // Explicit extension imports avoid bundling unused StarterKit helpers (Link, Underline,
  // TrailingNode) — strict URL handling is done by SafeLink, and TrailingNode would inject an
  // empty paragraph that breaks markdown round-trips.
  return [
    Document,
    Paragraph,
    Text,
    HardBreak,
    Heading.configure({ levels: [1, 2, 3, 4, 5, 6] }),
    Blockquote,
    BulletList,
    OrderedList,
    ListItem,
    ListKeymap,
    CodeBlock,
    HorizontalRule,
    Bold,
    Italic,
    Strike,
    Code,
    Dropcursor,
    Gapcursor,
    UndoRedo,
    ...safeTableExtensions,
    TaskList,
    TaskItem.configure({ nested: true }),
    SourceMeta,
    CensoredRemovalTracker,
    ...noteNodes,
  ];
}

const editorSchema = getSchema(buildExtensions());
const EMPTY_DOC: JSONContent = { type: 'doc', content: [{ type: 'paragraph', content: [] }] };

/**
 * Close the current undo group before applying an edit made in the Markdown source view, so Undo
 * after leaving the source view returns to the state before that whole edit (E7). Exported for the
 * regression test that exercises real history.
 */
export function closeHistoryBeforeSourceApply(editor: Editor): void {
  editor.view.dispatch(closeHistory(editor.state.tr));
}

/**
 * Replace the undo history with an empty one, keeping the current document, selection and
 * plugins. Adopting a remote body must use this: the document before the adoption can hold
 * plaintext that another tab has since censored, and an undoable document replacement would let
 * Undo put it back (and emit it through onChange, which the autosave would PATCH).
 */
export function resetEditorHistory(editor: Editor): void {
  if (editor.isDestroyed) return;
  const state = editor.state;
  editor.view.updateState(
    EditorState.create({
      doc: state.doc,
      plugins: state.plugins,
      selection: state.selection,
    }),
  );
}

/**
 * E5: `transformCopied` always censors the slice ProseMirror serialises into the DataTransfer, so
 * a drag can never carry a token. ProseMirror also stores that transformed slice in
 * `view.dragging`, which an in-editor drop would insert as `█████`; one microtask after the
 * dragstart event, put the REAL slice ProseMirror passed to `transformCopied` back (N1: the exact
 * slice, including its openStart/openEnd node-selection metadata — never a fresh selection read).
 * Its `node` NodeSelection is restored too: a node drag (an image or censored atom) must keep the
 * "move this node" semantics of ProseMirror's own dragging state.
 */
export function retainRealDragSlice(editor: Editor, controller: DragCopyController): void {
  queueMicrotask(() => {
    const original = controller.originalSlice;
    const dragging = editor.view.dragging as {
      slice: Slice;
      move: boolean;
      node?: NodeSelection | null;
    } | null;
    if (dragging && original) {
      editor.view.dragging = {
        slice: original,
        move: dragging.move,
        node: dragging.node ?? null,
      } as typeof editor.view.dragging;
    }
  });
}

/**
 * H1(c): belt and braces for the HTML clipboard. `transformCopied` already returns a stripped
 * slice, but the serializer itself also drops every source-meta attribute before ProseMirror
 * builds `data-pm-slice`: a retained `src` holds the block's pre-censor source. A DOMSerializer
 * instance (not a callback) is what `editorProps.clipboardSerializer` accepts.
 */
function makeNoteClipboardSerializer(schema: ReturnType<typeof getSchema>): DOMSerializer {
  const base = DOMSerializer.fromSchema(schema);
  class StrippedClipboardSerializer extends DOMSerializer {
    override serializeFragment(
      fragment: Fragment,
      options: Parameters<DOMSerializer['serializeFragment']>[1] = {},
      // ProseMirror passes the element that receives nested content as a THIRD argument. Dropping
      // it made every recursive call create a detached document fragment, so nested nodes (a bold
      // run, a list, a table cell) serialised to empty HTML and a cut/paste lost its text.
      target?: Parameters<DOMSerializer['serializeFragment']>[2],
    ): ReturnType<DOMSerializer['serializeFragment']> {
      return super.serializeFragment(stripPrivateAttrsFromFragment(fragment), options, target);
    }
  }
  return new StrippedClipboardSerializer(base.nodes, base.marks);
}

// Built on first use (the editor is constructed after every module has finished evaluating):
// `extends DOMSerializer` at module top level hit a TDZ under the test runner's module graph.
let clipboardSerializerInstance: DOMSerializer | null = null;
function noteClipboardSerializer(): DOMSerializer {
  clipboardSerializerInstance ??= makeNoteClipboardSerializer(editorSchema);
  return clipboardSerializerInstance;
}

/**
 * The clipboard hooks shared by the component and its tests: outbound copies/drags are censored
 * and stripped of private attrs (H1), and incoming pastes/drops lose every transient attr (H3).
 */
export function noteClipboardProps(controller: DragCopyController) {
  return {
    clipboardTextSerializer: (slice: Slice) => clipboardTextSerializer(slice),
    clipboardSerializer: noteClipboardSerializer(),
    transformCopied: (slice: Slice, view: EditorView) =>
      controller.transformCopied(slice, view.state.schema),
    transformPasted: (slice: Slice) => stripTransientAttrsFromSlice(slice),
    transformPastedHTML: (html: string) => sanitizeClipboardHtml(html),
  };
}

export interface ParsedNote {
  doc: JSONContent;
  valid: boolean;
}

/**
 * Review fix (valid Markdown opens blank): validate the produced JSON against the real schema with
 * nodeFromJSON. On failure the page shows the raw Markdown in a read-only source view and blocks
 * saving from the WYSIWYG view. Empty text nodes are already stripped by markdownToDoc.
 */
export function parseForEditor(markdown: string): ParsedNote {
  try {
    const doc = markdownToDoc(markdown);
    editorSchema.nodeFromJSON(doc); // throws on any structure the editor would reject
    return { doc, valid: true };
  } catch {
    return { doc: EMPTY_DOC, valid: false };
  }
}

// ---------------------------------------------------------------------------------------------
// File upload helpers (paste / drop / picker). A transient inline placeholder shows progress and
// is replaced with an image or file chip once onUploadFile resolves.
// ---------------------------------------------------------------------------------------------

type UploadResult = { id: string; filename: string; contentType: string };

function findUploadPos(editor: Editor, uploadId: string): number | null {
  let pos: number | null = null;
  editor.state.doc.descendants((node, p) => {
    if (node.type.name === 'noteUpload' && node.attrs.uploadId === uploadId) {
      pos = p;
      return false;
    }
    return true;
  });
  return pos;
}

function replaceUploadWithFile(editor: Editor, uploadId: string, res: UploadResult): void {
  const pos = findUploadPos(editor, uploadId);
  if (pos === null) return;
  const node = editor.state.doc.nodeAt(pos);
  if (!node) return;
  const content = res.contentType.startsWith('image/')
    ? { type: 'noteImage', attrs: { id: res.id, alt: res.filename } }
    : { type: 'fileChip', attrs: { id: res.id, name: res.filename } };
  editor
    .chain()
    .insertContentAt({ from: pos, to: pos + node.nodeSize }, content)
    .run();
}

function setUploadFailed(editor: Editor, uploadId: string): void {
  const pos = findUploadPos(editor, uploadId);
  if (pos === null) return;
  const node = editor.state.doc.nodeAt(pos);
  if (!node) return;
  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, status: 'failed' }),
  );
}

async function insertFiles(files: File[], editor: Editor, callbacks: NoteCallbacks): Promise<void> {
  if (!callbacks.onUploadFile) return;
  for (const file of files) {
    const uploadId = `u-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    editor
      .chain()
      .focus()
      .insertContent({
        type: 'noteUpload',
        attrs: { uploadId, filename: file.name, status: 'uploading' },
      })
      .run();
    try {
      const res = await callbacks.onUploadFile(file);
      replaceUploadWithFile(editor, uploadId, res);
    } catch {
      setUploadFailed(editor, uploadId);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------------------------

/**
 * WYSIWYG Markdown note editor. `markdown` is the source of truth: on every document change the
 * editor emits canonical Markdown (never HTML). A small toggle reveals a monospace textarea with
 * the exact Markdown; edits in either view sync through the parent's `markdown` value.
 *
 * The editor is only ever imported from the notes page (via React.lazy), so TipTap, ProseMirror
 * and markdown-it land in their own lazy chunk and never bloat the entry bundle.
 */
export function NoteEditor(props: NoteEditorProps) {
  const { markdown, editable = true, historyResetKey = 0, revealState, onCloseReveal } = props;
  const { t } = useTranslation();
  const [markdownMode, setMarkdownMode] = useState(false);

  // The overlay is portaled to document.body, so its DOM is outside the editor root entirely.
  const overlay = revealState ? (
    <RevealOverlay
      plaintext={revealState.plaintext}
      anchor={revealState.anchor}
      onClose={onCloseReveal ?? (() => {})}
    />
  ) : null;

  // Refs are only written/read in effects and event handlers (never during render), which the
  // React 19 `react-hooks/refs` rule requires. TipTap refreshes its options on every render, so
  // the editor's onUpdate/handlePaste closures always see the latest ref values.
  const onChangeRef = useRef(props.onChange);
  const serializedRef = useRef(props.onSerialized);
  const callbacksRef = useRef<NoteCallbacks>(EMPTY_CALLBACKS);
  const editorRef = useRef<Editor | null>(null);
  const lastEmitted = useRef<string | null>(null);
  const applyingExternal = useRef(false);
  // A textarea edit is a distinct history entry: applying it must not merge into earlier steps.
  const sourceEdit = useRef(false);
  // The page's adoption counter as last seen. A change asks for an external application with a
  // fresh history; it stays pending across the Markdown source view (applied on leaving it).
  const appliedHistoryKey = useRef(historyResetKey);
  const historyResetPending = useRef(false);
  // A state object (not a ref) because editorProps is built during render with its controller.
  const [drag] = useState<DragCopyController>(createDragCopyController);

  // A fresh callbacks object for the Toolbar each render (it is used in event handlers there).
  const callbacks = toCallbacks(props);

  // Parse once on init (and only on genuine external changes in the effect below) — never on every
  // render/echo, which used to re-parse a 500 KB table on each keystroke (~480 ms).
  const [initial] = useState<ParsedNote>(() => parseForEditor(markdown));
  const [safeMode, setSafeMode] = useState(!initial.valid);
  const safeModeRef = useRef(safeMode);
  const [extensions] = useState(buildExtensions);

  const editor = useEditor(
    {
      extensions,
      content: initial.doc,
      editable: initial.valid && editable,
      injectCSS: false, // strict CSP: no injected <style>; all editor CSS lives in index.css
      editorProps: {
        attributes: { class: 'bk-note-prosemirror', spellcheck: 'true' },
        ...noteClipboardProps(drag),
        handlePaste: (_view, event) => {
          const current = editorRef.current;
          const files = event.clipboardData?.files;
          if (!current || !files || files.length === 0) return false;
          void insertFiles(Array.from(files), current, getCallbacks(current));
          return true;
        },
        handleDrop: (view, event) => {
          const current = editorRef.current;
          const dropEvent = event as DragEvent;
          const files = dropEvent.dataTransfer?.files;
          if (!current || !files || files.length === 0) return false;
          event.preventDefault();
          const coords = view.posAtCoords({ left: dropEvent.clientX, top: dropEvent.clientY });
          if (coords) current.chain().setTextSelection(coords.pos).run();
          void insertFiles(Array.from(files), current, getCallbacks(current));
          return true;
        },
        handleDOMEvents: {
          // The DataTransfer only ever carries █████ (transformCopied). The in-memory drag slice
          // ProseMirror uses for an in-editor drop gets the real atom back one microtask later,
          // so moving a censored span inside the note still moves the token. Return false so
          // ProseMirror's own drag handling (and DataTransfer writing) still runs.
          dragstart: () => {
            drag.markDragStart();
            const current = editorRef.current;
            if (current) retainRealDragSlice(current, drag);
            return false;
          },
          dragend: () => {
            drag.markDragEnd();
            return false;
          },
          // A Cut of a selection containing a censored node is refused: prevent default, notify,
          // and do NOT delete (so the atom/token survives).
          cut: (_view, event) => {
            const current = editorRef.current;
            if (!current) return false;
            const refused = refuseCutIfCensored(current.state.selection.content(), () =>
              callbacksRef.current.onProtectedCut?.(),
            );
            if (!refused) return false;
            event.preventDefault();
            return true; // handled: ProseMirror must not delete the selection
          },
        },
      },
      onUpdate: ({ editor: instance }) => {
        if (applyingExternal.current) return;
        if (safeModeRef.current) return; // safe mode: block WYSIWYG onChange entirely
        const doc = instance.getJSON();
        const md = docToMarkdown(doc);
        lastEmitted.current = md;
        // The verifier runs only when the page is about to save: verifying on every keystroke
        // would re-parse the whole note for each character typed.
        serializedRef.current?.({
          markdown: md,
          verified: () => verifyDocMarkdown(doc, md),
        });
        onChangeRef.current(md);
      },
    },
    [],
  );

  // Keep all refs current after every render and register the callbacks bridge with the editor.
  useEffect(() => {
    onChangeRef.current = props.onChange;
    serializedRef.current = props.onSerialized;
    callbacksRef.current = callbacks;
    editorRef.current = editor;
    safeModeRef.current = safeMode;
    if (editor) registerCallbacks(editor, callbacksRef);
  });

  // External changes to `markdown` (or edits made in the textarea) flow into the editor without
  // emitting a change event, so typing in WYSIWYG never resets the cursor. Echoes of our own
  // onChange are skipped, so a genuine re-parse happens only for real external updates. While the
  // Markdown source view is open we do not reload on each keystroke; leaving it applies the whole
  // edit as a single undo boundary.
  useEffect(() => {
    if (!editor) return;
    if (historyResetKey !== appliedHistoryKey.current) {
      appliedHistoryKey.current = historyResetKey;
      historyResetPending.current = true;
    }
    if (markdown === lastEmitted.current) {
      // The document already matches (an adoption that changed no visible text, e.g. only the
      // revision). A requested reset still has to drop the Undo steps that preceded it.
      if (historyResetPending.current) {
        historyResetPending.current = false;
        resetEditorHistory(editor);
      }
      return;
    }
    if (markdownMode) return;
    const parsed = parseForEditor(markdown);
    const invalid = !parsed.valid;
    if (invalid !== safeMode) {
      // A genuine external change flips safe mode once; guarded, so it is not a cascading render.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setSafeMode(invalid);
      safeModeRef.current = invalid;
    }
    if (invalid) return;
    if (docToMarkdown(editor.getJSON()) === markdown) {
      if (historyResetPending.current) {
        historyResetPending.current = false;
        resetEditorHistory(editor);
      }
      return;
    }
    applyingExternal.current = true;
    try {
      // Review fix (undo): an edit made in the Markdown source view is a whole-document change.
      // Close the current history group first so Undo returns to the state before the source
      // edit instead of merging it into the last WYSIWYG keystrokes.
      if (sourceEdit.current) {
        sourceEdit.current = false;
        closeHistoryBeforeSourceApply(editor);
      }
      const resetHistory = historyResetPending.current;
      historyResetPending.current = false;
      editor.commands.setContent(parsed.doc, { emitUpdate: false });
      // A remote adoption is not undoable: history is wiped AFTER the replacement, so there is
      // no step left that could restore the pre-adoption body (plaintext another tab censored).
      if (resetHistory) resetEditorHistory(editor);
    } finally {
      applyingExternal.current = false;
    }
    lastEmitted.current = markdown;
  }, [markdown, editor, historyResetKey, markdownMode, safeMode]);

  useEffect(() => {
    if (editor) editor.setEditable(editable && !safeMode, false);
  }, [editable, safeMode, editor]);

  const pickFiles = (files: File[]) => {
    const current = editorRef.current;
    if (current) void insertFiles(files, current, callbacks);
  };

  // Markdown source edits are applied as one undoable step when the view is left (E7).
  const onSourceChange = (value: string) => {
    sourceEdit.current = true;
    onChangeRef.current(value);
  };

  // Safe mode: the produced JSON failed schema validation. Show the raw Markdown in the source
  // view, keep the WYSIWYG editor read-only and hidden, and block WYSIWYG saving with a notice.
  if (safeMode) {
    return (
      <>
        <div className="bk-note-editor">
          <p className="bk-toolbar-error" role="alert">
            {t('notes.editor.invalidSource', {
              defaultValue:
                "This note's Markdown can't be shown in the editor. Fix it in the source view below.",
            })}
          </p>
          <textarea
            className="bk-note-textarea"
            aria-label={t('notes.editor.markdownViewLabel', { defaultValue: 'Markdown source' })}
            value={markdown}
            readOnly={!editable}
            spellCheck={false}
            onChange={(e) => onSourceChange(e.target.value)}
          />
        </div>
        {overlay}
      </>
    );
  }

  return (
    <>
      <div className="bk-note-editor">
        <Toolbar
          editor={editor}
          editable={editable}
          markdownMode={markdownMode}
          onToggleMarkdown={() => setMarkdownMode((mode) => !mode)}
          onPickFiles={pickFiles}
          callbacks={callbacks}
        />
        <div
          hidden={markdownMode}
          className="bk-wysiwyg-wrap"
          aria-label={t('notes.editor.editorLabel', { defaultValue: 'Note editor' })}
        >
          <EditorContent editor={editor} />
        </div>
        {markdownMode && (
          <textarea
            className="bk-note-textarea"
            aria-label={t('notes.editor.markdownViewLabel', { defaultValue: 'Markdown source' })}
            value={markdown}
            readOnly={!editable}
            spellCheck={false}
            onChange={(e) => onSourceChange(e.target.value)}
          />
        )}
      </div>
      {overlay}
    </>
  );
}

export default NoteEditor;
