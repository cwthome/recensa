# Print / PDF Export Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Print button to the reader that prints or saves the entire conversation as a PDF, instead of only the handful of messages the virtualized stream currently has in the DOM.

**Architecture:** A `printMode` state in `Reader.tsx` replaces the virtualized render branch with a flat render of every loaded message, after `loadAll` fills the window. Print styling is a new `@media print` block driven by `data-print-*` markers; print color correctness comes from temporarily swapping `data-theme` / `data-scheme` on `document.documentElement`, because Tailwind's `dark:` variant is bound to an attribute selector that redefining CSS custom properties cannot undo.

**Tech Stack:** React 19, TypeScript 5.8, Tailwind v4, vitest 4 with happy-dom, lucide-react icons. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-07-27-print-pdf-export-design.md`

## Global Constraints

- No new runtime dependency. The feature uses `window.print()` and CSS only.
- `node backend/scripts/ops.js check` must pass with zero type errors and zero lint warnings. Note it does **not** run the frontend vitest suite — run `cd frontend && npm test` separately.
- Frontend lint config is `frontend/eslint.config.mjs` with `typescript-eslint` and `eslint-plugin-react-hooks`. Hook dependency arrays must be exhaustive.
- Conventional Commits subjects (`feat(scope):`, `test(scope):`, `docs:`). Unit tests go in their own `test(scope):` commit, separate from the implementation.
- Every commit needs a DCO sign-off: use `git commit -s`. Do **not** also write a `Signed-off-by` line into the message body — that produces a duplicate trailer.
- Work happens on the existing branch `feat/print-pdf-export`, which already holds the spec commit.
- Existing code comments in this repo explain *why*, not *what*. Match that register.
- The light theme used for printing is `githublight` (`styles.css:301`), whose `scheme` is `light` per `Settings.tsx:21`.

---

### Task 1: Pure print-selection helper

Extract the "which messages does printing render" rule as a pure function so it can be unit-tested without component-test infrastructure (the repo has none — `format.test.ts`, `md.test.ts`, and `pricing.test.ts` are all pure-logic tests).

The predicate is injected rather than imported. `isHiddenInFocus` lives in `components/session/MessageItem.tsx`, and importing a component module into `lib/` would invert the dependency direction that the rest of `lib/` follows.

**Files:**
- Create: `frontend/src/lib/printing.ts`
- Test: `frontend/src/lib/printing.test.ts`

**Interfaces:**
- Consumes: `Message` from `frontend/src/types.ts`
- Produces: `messagesForPrint(messages: Message[], focusMode: boolean, isHidden: (m: Message) => boolean): Message[]`

- [ ] **Step 1: Write the failing test**

Create `frontend/src/lib/printing.test.ts`:

```ts
import { describe, expect, it } from 'vitest';

import { messagesForPrint } from './printing';
import type { Message } from '../types';

/** Minimal Message stand-in: messagesForPrint only ever reads what the injected predicate reads. */
function msg(uuid: string): Message {
  return { uuid } as unknown as Message;
}

/** Test predicate: treat any message whose uuid starts with 'x' as focus-hidden. */
const isHidden = (m: Message) => m.uuid.startsWith('x');

describe('messagesForPrint', () => {
  it('returns every message untouched when focus mode is off', () => {
    const messages = [msg('a'), msg('x1'), msg('b')];
    expect(messagesForPrint(messages, false, isHidden)).toEqual(messages);
  });

  it('drops focus-hidden messages when focus mode is on', () => {
    const messages = [msg('a'), msg('x1'), msg('b'), msg('x2')];
    expect(messagesForPrint(messages, true, isHidden).map((m) => m.uuid)).toEqual(['a', 'b']);
  });

  it('returns an empty array for an empty session in either mode', () => {
    expect(messagesForPrint([], false, isHidden)).toEqual([]);
    expect(messagesForPrint([], true, isHidden)).toEqual([]);
  });

  it('returns an empty array when every message is focus-hidden', () => {
    expect(messagesForPrint([msg('x1'), msg('x2')], true, isHidden)).toEqual([]);
  });

  it('does not mutate the input array', () => {
    const messages = [msg('a'), msg('x1')];
    messagesForPrint(messages, true, isHidden);
    expect(messages.map((m) => m.uuid)).toEqual(['a', 'x1']);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd frontend && npx vitest run src/lib/printing.test.ts`
Expected: FAIL — `Failed to resolve import "./printing"`.

- [ ] **Step 3: Write the minimal implementation**

Create `frontend/src/lib/printing.ts`:

```ts
import type { Message } from '../types';

/** Messages the print render should emit. Printing mirrors what the reader currently shows, so
 *  focus mode filters the same rows out — but unlike the virtualized path, hidden rows are dropped
 *  entirely rather than kept as zero-height placeholders (those exist only to keep the virtualizer's
 *  measurements honest, and would print as blank gaps).
 *  isHidden is injected instead of imported: it lives in a component module, and lib/ does not depend
 *  on components. */
export function messagesForPrint(
  messages: Message[],
  focusMode: boolean,
  isHidden: (m: Message) => boolean
): Message[] {
  if (!focusMode) return messages;
  return messages.filter((m) => !isHidden(m));
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd frontend && npx vitest run src/lib/printing.test.ts`
Expected: PASS — 5 tests.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/lib/printing.ts
git commit -s -m "feat(print): add messagesForPrint selection helper"
git add frontend/src/lib/printing.test.ts
git commit -s -m "test(print): cover messagesForPrint focus-mode filtering"
```

---

### Task 2: Print theme swap helpers

Overriding theme tokens inside `@media print` cannot fix print color. `styles.css:6` binds Tailwind's `dark:` variant to the attribute selector `[data-scheme='dark'] &`, and `MessageItem.tsx:139-141` uses it directly (`dark:text-red-400`, `dark:text-green-400`) — an attribute selector is not affected by redefining custom properties. Swapping the attributes on the root element for the duration of the print settles every dark-theme consequence at once.

This is safe against the Settings component fighting back: its theme effect (`Settings.tsx:72-77`) has the dependency array `[theme, hydrated]`, so it only runs when the user actually changes the theme. Swapping attributes directly does not touch that state, does not write `localStorage`, and does not call `saveSettings` — the user's stored theme is untouched.

**Files:**
- Modify: `frontend/src/lib/printing.ts`
- Test: `frontend/src/lib/printing.test.ts`

**Interfaces:**
- Consumes: nothing from earlier tasks
- Produces:
  - `interface SavedTheme { theme: string | null; scheme: string | null }`
  - `applyPrintTheme(root: HTMLElement): SavedTheme`
  - `restoreTheme(root: HTMLElement, saved: SavedTheme): void`

- [ ] **Step 1: Write the failing test**

Append to `frontend/src/lib/printing.test.ts` (and extend the import on line 3 to `import { applyPrintTheme, messagesForPrint, restoreTheme } from './printing';`):

```ts
describe('print theme swap', () => {
  it('swaps to the light print theme and reports what was there before', () => {
    const root = document.createElement('html');
    root.setAttribute('data-theme', 'dracula');
    root.setAttribute('data-scheme', 'dark');

    const saved = applyPrintTheme(root);

    expect(saved).toEqual({ theme: 'dracula', scheme: 'dark' });
    expect(root.getAttribute('data-theme')).toBe('githublight');
    expect(root.getAttribute('data-scheme')).toBe('light');
  });

  it('restores the original attributes', () => {
    const root = document.createElement('html');
    root.setAttribute('data-theme', 'nord');
    root.setAttribute('data-scheme', 'dark');

    restoreTheme(root, applyPrintTheme(root));

    expect(root.getAttribute('data-theme')).toBe('nord');
    expect(root.getAttribute('data-scheme')).toBe('dark');
  });

  it('removes the attributes again when none were set (server injected no theme)', () => {
    const root = document.createElement('html');

    const saved = applyPrintTheme(root);
    expect(saved).toEqual({ theme: null, scheme: null });

    restoreTheme(root, saved);
    expect(root.hasAttribute('data-theme')).toBe(false);
    expect(root.hasAttribute('data-scheme')).toBe(false);
  });

  it('leaves unrelated attributes alone', () => {
    const root = document.createElement('html');
    root.setAttribute('data-theme', 'mocha');
    root.setAttribute('data-scheme', 'dark');
    root.setAttribute('data-font-size', 'large');

    restoreTheme(root, applyPrintTheme(root));

    expect(root.getAttribute('data-font-size')).toBe('large');
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd frontend && npx vitest run src/lib/printing.test.ts`
Expected: FAIL — `"applyPrintTheme" is not exported by "src/lib/printing.ts"`.

- [ ] **Step 3: Write the minimal implementation**

Append to `frontend/src/lib/printing.ts`:

```ts
/** The theme printing forces. Ten of the fourteen themes are dark, and browsers drop background
 *  colors when printing — a dark theme's light foreground text would land on white paper and be
 *  effectively invisible. githublight's tokens are already tuned for a white background. */
const PRINT_THEME = 'githublight';
const PRINT_SCHEME = 'light';

/** The root element's theme attributes as they were before printing (null = the attribute was absent). */
export interface SavedTheme {
  theme: string | null;
  scheme: string | null;
}

/** Swap the root element to the print theme and return what to hand back to restoreTheme.
 *  Attributes are set directly rather than through the Settings component's state: its theme effect
 *  is keyed on [theme, hydrated], so it never fires here, and the user's persisted theme is untouched. */
export function applyPrintTheme(root: HTMLElement): SavedTheme {
  const saved: SavedTheme = {
    theme: root.getAttribute('data-theme'),
    scheme: root.getAttribute('data-scheme'),
  };
  root.setAttribute('data-theme', PRINT_THEME);
  root.setAttribute('data-scheme', PRINT_SCHEME);
  return saved;
}

/** Put back what applyPrintTheme found. An attribute that was absent is removed rather than blanked:
 *  a literal data-theme="" would not match any theme selector and would strand the default palette. */
export function restoreTheme(root: HTMLElement, saved: SavedTheme): void {
  if (saved.theme === null) root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', saved.theme);
  if (saved.scheme === null) root.removeAttribute('data-scheme');
  else root.setAttribute('data-scheme', saved.scheme);
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd frontend && npx vitest run src/lib/printing.test.ts`
Expected: PASS — 9 tests.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/lib/printing.ts
git commit -s -m "feat(print): swap to a light theme for the duration of a print"
git add frontend/src/lib/printing.test.ts
git commit -s -m "test(print): cover print theme swap and restore"
```

---

### Task 3: Print stylesheet and DOM markers

The app shell is a fixed-height flex layout (`h-screen` → `flex-1` → `h-full` → `overflow-y-auto`). An `overflow` container is clipped to a single page when printing, so without releasing the whole ancestor chain the output is one page regardless of content. This task adds the markers and the stylesheet; nothing is printable end-to-end until Task 4 wires the button.

Two markers, following the existing `data-chrome` / `data-zen` convention (utility class names are not a stable selector surface):
- `data-print-hide` — floating controls that must vanish in print but must stay visible in zen mode, so they cannot reuse `data-chrome`.
- `data-print-flow` — containers that must collapse into plain document flow.

**Files:**
- Modify: `frontend/src/styles.css` (append after the `[data-zen] [data-chrome]` block at line 618)
- Modify: `frontend/src/App.tsx` (root container, the column row, `#reader-main`, the focus-mode tab)
- Modify: `frontend/src/components/session/Reader.tsx` (root container, scroll container, floating nav pill, diff rows)
- Modify: `frontend/src/components/session/MessageItem.tsx` (diff rows)

**Interfaces:**
- Consumes: nothing
- Produces: the attributes `data-print-root`, `data-print-flow`, `data-print-hide`, `data-print-message`, `data-print-diff-row`, consumed by Task 4's render branch and by this stylesheet.

- [ ] **Step 1: Add the print stylesheet**

Append to `frontend/src/styles.css`, immediately after the `[data-zen] [data-chrome]` rule:

```css
/* Print: the on-screen stream is virtualized, so printing is driven by the reader's Print button
 * (which flattens the list first) rather than by Ctrl+P. These rules turn the app's fixed-height
 * flex shell into a linear document. Color is NOT handled here — see applyPrintTheme in
 * lib/printing.ts: the dark: variant is bound to an attribute selector, which no amount of
 * redefining custom properties inside @media print can undo. */
@media print {
  /* data-chrome is the zen-mode marker (side panels, top bar, breadcrumb, tag row) and is equally
   * unwanted on paper; data-print-hide covers floating controls that must survive zen mode but not
   * printing, and which would otherwise repeat on every page because they are position: fixed. */
  [data-chrome],
  [data-print-hide] {
    display: none !important;
  }

  html,
  body {
    height: auto !important;
    overflow: visible !important;
  }

  /* Release the entire height chain. Missing any one level clips the output to a single page. */
  [data-print-root],
  [data-print-flow] {
    display: block !important;
    height: auto !important;
    max-height: none !important;
    flex: none !important;
    overflow: visible !important;
  }

  /* Any nested scroller (markdown table wrapper, diff container, JSON view) would truncate its own
   * content to its on-screen box; on paper there is no scrolling to reveal the rest. */
  [data-print-root] * {
    overflow: visible !important;
    max-height: none !important;
  }

  [data-print-message] {
    break-inside: avoid;
  }

  /* Long lines run past the paper width and are clipped; on screen they are reachable by scrolling. */
  pre,
  code {
    white-space: pre-wrap !important;
    word-break: break-word !important;
  }

  /* The add/remove tint is a background color, which browsers drop when printing. The +/− sign
   * glyphs keep a diff readable without it, but the tint makes it far easier to scan. */
  [data-print-diff-row] {
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  @page {
    margin: 12mm;
  }
}
```

- [ ] **Step 2: Mark the App layout containers**

In `frontend/src/App.tsx`, add `data-print-root` to the outermost shell (currently `<div data-zen={isZen || undefined} className="relative flex h-screen flex-col overflow-hidden">`):

```tsx
    <div data-zen={isZen || undefined} data-print-root className="relative flex h-screen flex-col overflow-hidden">
```

Add `data-print-flow` to the column row directly inside it (currently `<div className="relative flex min-h-0 flex-1 overflow-hidden">`):

```tsx
      <div data-print-flow className="relative flex min-h-0 flex-1 overflow-hidden">
```

Add `data-print-flow` to the reader column (currently the `<main id="reader-main" ...>` at line 302):

```tsx
      <main id="reader-main" data-print-flow tabIndex={-1} inert={(!isDesktop && mobileDrawer !== 'none') || undefined} className="relative isolate min-h-0 min-w-0 flex-1 overflow-hidden">
```

Add `data-print-hide` to the focus-mode tab button (the `<button type="button" onClick={toggleZen} ...>` at line 335). It is `position: fixed`, so without this it repeats on every printed page:

```tsx
          <button
            type="button"
            data-print-hide
            onClick={toggleZen}
```

- [ ] **Step 3: Mark the Reader containers**

In `frontend/src/components/session/Reader.tsx`, add `data-print-flow` to the component's root (currently `<div className="relative flex h-full flex-col">`):

```tsx
    <div data-print-flow className="relative flex h-full flex-col">
```

Add `data-print-flow` to the scroll container (currently `<div ref={parentRef} className="fade-in min-h-0 flex-1 overflow-y-auto px-4 py-3">`):

```tsx
      <div ref={parentRef} data-print-flow className="fade-in min-h-0 flex-1 overflow-y-auto px-4 py-3">
```

Add `data-print-hide` to the floating go-top / go-latest pill (the `<div className="absolute bottom-4 right-4 flex flex-col overflow-hidden rounded-full ...">` near the end of the component):

```tsx
        <div
          data-print-hide
          className="absolute bottom-4 right-4 flex flex-col overflow-hidden rounded-full border border-border bg-background/70 opacity-50 shadow-lg backdrop-blur-md transition-opacity duration-200 hover:opacity-100 focus-within:opacity-100"
        >
```

- [ ] **Step 4: Mark the diff rows**

In `frontend/src/components/session/MessageItem.tsx`, inside `DiffView` (line 144), add the attribute to the row element:

```tsx
        <div
          key={i}
          data-print-diff-row
          className={cn(
            'flex whitespace-pre-wrap break-all px-2',
            r.type === 'add' && 'bg-green-500/15 dark:bg-green-500/20',
            r.type === 'remove' && 'bg-red-500/15 dark:bg-red-500/20',
            r.type === 'context' && 'bg-code-bg'
          )}
        >
```

- [ ] **Step 5: Verify the build and lint are clean**

Run: `cd frontend && npm run type-check && npm run lint`
Expected: both exit 0, no output beyond the npm banner.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/styles.css frontend/src/App.tsx frontend/src/components/session/Reader.tsx frontend/src/components/session/MessageItem.tsx
git commit -s -m "feat(print): add print stylesheet and layout markers"
```

---

### Task 4: Reader print button and sequence

Wires the pieces together: a Print button, the `loadAll`-then-flatten sequence, and the render branch.

The existing Load-all confirmation dialog hardcodes `doLoadAll` as its confirm action, so it gains a pending-action field to serve both Load all and Print.

Restoration keys off the `afterprint` event, not the return of `window.print()`. `window.print()` blocks synchronously in Chrome but returns immediately in Safari and Firefox, where restoring synchronously would swap the virtualized view back in before the preview captures the page. `afterprint` also fires when the user *cancels* the dialog, which is what keeps a cancelled print from stranding the light theme on screen.

**Files:**
- Modify: `frontend/src/components/session/Reader.tsx`

**Interfaces:**
- Consumes: `messagesForPrint`, `applyPrintTheme`, `restoreTheme`, `SavedTheme` from `frontend/src/lib/printing.ts` (Tasks 1-2); the markers from Task 3
- Produces: a `handlePrint(): Promise<void>` bound to the toolbar button, reused by Task 5's hotkey

- [ ] **Step 1: Add the imports**

In `frontend/src/components/session/Reader.tsx`, add `Printer` to the existing `lucide-react` import (keep the list alphabetical — it goes after `EyeOff`):

```tsx
import {
  ArrowDownToLine,
  ArrowUpToLine,
  ChevronsUp,
  Download,
  Eye,
  EyeOff,
  Printer,
  Scissors,
} from 'lucide-react';
```

Add the printing helpers next to the other `lib` imports:

```tsx
import { applyPrintTheme, messagesForPrint, restoreTheme, type SavedTheme } from '../../lib/printing';
```

- [ ] **Step 2: Add the module-level frame helper**

Add near the other module-level constants in `Reader.tsx` (below `LOAD_ALL_CONFIRM_THRESHOLD`):

```tsx
/** Two frames: the first lets React commit the flat render, the second lets the browser lay it out.
 *  window.print() captures synchronously, so it must not run until both have happened. */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => { requestAnimationFrame(() => resolve()); });
}
```

- [ ] **Step 3: Replace the load-all state and handlers**

Replace the existing block:

```tsx
  const [showLoadAllConfirm, setShowLoadAllConfirm] = useState(false);
  async function handleLoadAll() {
    if (total > LOAD_ALL_CONFIRM_THRESHOLD) { setShowLoadAllConfirm(true); return; }
    await doLoadAll();
  }
  async function doLoadAll() {
    setShowLoadAllConfirm(false);
    await loadAll((loaded, tot) => setLoadAllProgress({ loaded, total: tot }));
    setLoadAllProgress(null);
  }
```

with:

```tsx
  // Which bulk action is waiting on the confirmation dialog (null = the dialog is closed). Both
  // Load all and Print have to pull the whole conversation into memory, so they share one gate.
  const [pendingBulk, setPendingBulk] = useState<'load' | 'print' | null>(null);
  const [printMode, setPrintMode] = useState(false);
  const printThemeRef = useRef<SavedTheme | null>(null);

  async function ensureAllLoaded() {
    await loadAll((loaded, tot) => setLoadAllProgress({ loaded, total: tot }));
    setLoadAllProgress(null);
  }

  async function handleLoadAll() {
    if (total > LOAD_ALL_CONFIRM_THRESHOLD) { setPendingBulk('load'); return; }
    await ensureAllLoaded();
  }

  async function handlePrint() {
    // Only gate on size when there is actually something left to load — a fully loaded 20k-message
    // session needs no confirmation, it is already in memory.
    if ((hasOlder || hasMore) && total > LOAD_ALL_CONFIRM_THRESHOLD) { setPendingBulk('print'); return; }
    await runPrint();
  }

  async function runPrint() {
    if (hasOlder || hasMore) await ensureAllLoaded();
    printThemeRef.current = applyPrintTheme(document.documentElement);
    setPrintMode(true);
    await nextFrame();
    await nextFrame();
    globalThis.print();
  }

  async function confirmPendingBulk() {
    const action = pendingBulk;
    setPendingBulk(null);
    if (action === 'print') await runPrint();
    else if (action === 'load') await ensureAllLoaded();
  }
```

- [ ] **Step 4: Add the afterprint restore effect**

Add alongside the component's other effects:

```tsx
  // Restore on afterprint rather than after window.print() returns: it blocks in Chrome but returns
  // immediately in Safari and Firefox, where an early restore would swap the virtualized view back in
  // before the preview captures the page. afterprint also fires on cancel, so a cancelled print does
  // not strand the light print theme on screen. The cleanup covers unmounting mid-print.
  useEffect(() => {
    function restore() {
      setPrintMode(false);
      if (printThemeRef.current) {
        restoreTheme(document.documentElement, printThemeRef.current);
        printThemeRef.current = null;
      }
    }
    globalThis.addEventListener('afterprint', restore);
    return () => {
      globalThis.removeEventListener('afterprint', restore);
      if (printThemeRef.current) {
        restoreTheme(document.documentElement, printThemeRef.current);
        printThemeRef.current = null;
      }
    };
  }, []);
```

- [ ] **Step 5: Compute the print message list**

Add next to the component's other `useMemo` calls:

```tsx
  // Only computed while printing: on a large session this is a full-length array, and the virtualized
  // path has no use for it.
  const printMessages = useMemo(
    () => (printMode ? messagesForPrint(messages, focusMode, isHiddenInFocus) : []),
    [printMode, messages, focusMode]
  );
```

- [ ] **Step 6: Add the Print button**

In the header, immediately after the closing `</button>` of the `Main` focus toggle:

```tsx
          <button
            type="button"
            className="flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-micro text-muted-foreground transition-colors hover:bg-accent hover:text-foreground [&_svg]:size-3"
            title="Print the whole conversation (choose Save as PDF in the print dialog)"
            aria-label="Print the whole conversation"
            onClick={() => void handlePrint()}
          >
            <Printer />
            Print
          </button>
```

It sits in the header rather than the metadata row below it because the metadata row is `data-chrome` and therefore hidden in zen mode, where printing is still a reasonable thing to want.

- [ ] **Step 7: Add the flat render branch**

Replace the virtualized wrapper:

```tsx
        <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
          {virtualItems.map((vi) => {
```

...through its closing `</div>`, with a branch. The virtualized branch keeps its current body verbatim:

```tsx
        {printMode ? (
          // Flat render: normal document flow, no absolute positioning and no transform, so the
          // printed page can paginate. Focus-hidden rows are dropped outright here rather than kept
          // as zero-height placeholders — those exist only for the virtualizer's measurements.
          <div className="w-full">
            {printMessages.map((m) => (
              <div key={m.uuid} data-print-message className="pb-2.5">
                <MessageItem message={m} onOpenSubagent={onOpenSubagent} focusMode={focusMode} toolNameMap={toolNameMapRef.current} />
              </div>
            ))}
          </div>
        ) : (
          <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {virtualItems.map((vi) => {
              const m = messages[vi.index];
              if (!m) return null;
              // Noise-reduction hidden row: skip content and drop the wrapper padding so the virtualizer measures a true 0 height
              // (otherwise pb-2.5 leaves ~10px per hidden row, and a run of hidden rows accumulates into a large blank).
              const hiddenInFocus = focusMode && isHiddenInFocus(m);
              return (
                <div
                  key={vi.key}
                  data-index={vi.index}
                  ref={virtualizer.measureElement}
                  className={cn('absolute left-0 top-0 w-full', !hiddenInFocus && 'pb-2.5')}
                  style={{ transform: `translateY(${vi.start}px)` }}
                >
                  {/* Apply the flash on the content layer (not the outer layer that carries pb-2.5) → the highlight box hugs the message body, matches hover, and doesn't spill into the row gap */}
                  {!hiddenInFocus && (
                    <div className={cn(vi.index === flashIndex && 'session-flash')}>
                      <MessageItem message={m} onOpenSubagent={onOpenSubagent} focusMode={focusMode} toolNameMap={toolNameMapRef.current} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
```

- [ ] **Step 8: Update the confirmation dialog**

Replace the existing dialog block:

```tsx
      <Dialog open={showLoadAllConfirm} onOpenChange={setShowLoadAllConfirm}>
        <DialogContent title="Load entire conversation">
          <p className="text-sm">This conversation has ~{total.toLocaleString()} messages; loading all will use more memory. Continue?</p>
          <div className="mt-3 flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setShowLoadAllConfirm(false)}>Cancel</Button>
            <Button size="sm" onClick={() => void doLoadAll()}>Load all</Button>
          </div>
        </DialogContent>
      </Dialog>
```

with:

```tsx
      <Dialog open={pendingBulk !== null} onOpenChange={(open) => { if (!open) setPendingBulk(null); }}>
        <DialogContent title={pendingBulk === 'print' ? 'Print entire conversation' : 'Load entire conversation'}>
          <p className="text-sm">
            This conversation has ~{total.toLocaleString()} messages; {pendingBulk === 'print'
              ? 'printing loads all of them and renders every message at once, which will use more memory and may take a while.'
              : 'loading all will use more memory.'} Continue?
          </p>
          <div className="mt-3 flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setPendingBulk(null)}>Cancel</Button>
            <Button size="sm" onClick={() => void confirmPendingBulk()}>{pendingBulk === 'print' ? 'Print' : 'Load all'}</Button>
          </div>
        </DialogContent>
      </Dialog>
```

- [ ] **Step 9: Verify type-check and lint**

Run: `cd frontend && npm run type-check && npm run lint`
Expected: both exit 0. If `react-hooks/exhaustive-deps` flags the `printMessages` memo, do not silence it — `isHiddenInFocus` is a module-level import and is correctly absent from the array.

- [ ] **Step 10: Verify the existing tests still pass**

Run: `cd frontend && npm test`
Expected: PASS — all suites, including the 9 `printing.test.ts` tests.

- [ ] **Step 11: Commit**

```bash
git add frontend/src/components/session/Reader.tsx
git commit -s -m "feat(print): print the whole conversation from the reader toolbar"
```

---

### Task 5: Print hotkey

`p` is currently unbound — the existing bindings are `j`, `k`, `g`, `Shift+G`, `/`, `?`.

`handleActionKeys` currently broadcasts global custom events because search and help live outside the reader. Print belongs to the reader, so it goes on `HotkeyContext` alongside `goTop` / `goBottom`, which means `handleActionKeys` needs the context passed in.

**Files:**
- Modify: `frontend/src/lib/hotkeys.ts`
- Modify: `frontend/src/components/session/Reader.tsx`

**Interfaces:**
- Consumes: `handlePrint` from Task 4
- Produces: `HotkeyContext.print: () => void`

- [ ] **Step 1: Add the binding to the help table**

In `frontend/src/lib/hotkeys.ts`, add an entry to `KEYBINDINGS` after the `Shift+G` line:

```ts
  { key: 'p', desc: 'Print conversation' },
```

- [ ] **Step 2: Add print to the context interface**

Add to `HotkeyContext`, after `goBottom`:

```ts
  /** Print the whole conversation (loads everything first, then opens the browser print dialog) */
  print: () => void;
```

- [ ] **Step 3: Handle the key**

Change `handleActionKeys` to take the context and handle `p`:

```ts
/** / = focus search, ? = toggle the shortcuts help (broadcast to the relevant components via global
 *  custom events), p = print (owned by the reader, so it goes through the context instead) */
function handleActionKeys(e: KeyboardEvent, ctx: HotkeyContext, el: HTMLElement): void {
  if (e.key === '/' && !isEditable(el)) {
    e.preventDefault();
    globalThis.dispatchEvent(new CustomEvent('recensa:focus-search'));
  }
  if (e.key === '?' && !isEditable(el)) {
    e.preventDefault();
    globalThis.dispatchEvent(new CustomEvent('recensa:toggle-help'));
  }
  if (e.key === 'p' && !isEditable(el)) {
    e.preventDefault();
    ctx.print();
  }
}
```

And update its call site in `useHotkeys`:

```ts
      handleMovementKeys(e, ctx, el);
      handleActionKeys(e, ctx, el);
```

Note the existing guard `if (e.ctrlKey || e.metaKey || e.altKey) return;` above these calls already means Ctrl+P / Cmd+P falls through to the browser untouched, which is the intended behavior.

- [ ] **Step 4: Supply print from the Reader**

In `frontend/src/components/session/Reader.tsx`, add `print` to the object assigned to `hotkeyCtxRef.current` (around line 251), as the last member after `goBottom`:

```tsx
  const hotkeyCtxRef = useRef<HotkeyContext | null>(null);
  hotkeyCtxRef.current = {
    scrollToIndex: (i) => virtualizer.scrollToIndex(i, { align: 'start', behavior: 'smooth' }),
    // Use the true top-of-viewport item (same algorithm as the position display), excluding the overscan top-edge offset
    firstVisibleIndex: (virtualItems.find((vi) => vi.start + vi.size > (virtualizer.scrollOffset ?? 0)) ?? virtualItems[0])?.index ?? 0,
    nextIndex: (from, dir) => pickNextIndex(from, dir, focusVisibleIdx, messages.length),
    goTop: handleGoTop,
    goBottom: handleGoBottom,
    print: () => { void handlePrint(); },
  };
```

`handlePrint` is a function declaration inside the component, so it is hoisted and can be referenced here even though it is defined higher up the file.

- [ ] **Step 5: Verify type-check and lint**

Run: `cd frontend && npm run type-check && npm run lint`
Expected: both exit 0. A missing `print` member on the context object is a type error, so a clean run confirms Step 4 landed.

- [ ] **Step 6: Commit**

```bash
git add frontend/src/lib/hotkeys.ts frontend/src/components/session/Reader.tsx
git commit -s -m "feat(print): bind p to print the conversation"
```

---

### Task 6: Documentation and full verification

**Files:**
- Modify: `CHANGELOG.md` (the `## [Unreleased]` section at line 7)
- Modify: `README.md` (the "Everything else" bullet list)

**Interfaces:**
- Consumes: the finished feature from Tasks 1-5
- Produces: nothing consumed by later tasks

- [ ] **Step 1: Add the changelog entry**

Under `## [Unreleased]` in `CHANGELOG.md`:

```markdown
## [Unreleased]

### Added

- **Print / export the whole conversation.** A Print button in the reader toolbar (hotkey `p`)
  loads the full conversation, renders every message at once, and opens the browser print dialog —
  choose "Save as PDF" for a file. The output follows the current **Main** toggle. `Ctrl+P` is
  unchanged and still prints only what is on screen: the reader stream is virtualized, and
  `beforeprint` cannot wait for the load that printing everything requires.
```

- [ ] **Step 2: Add the README bullet**

In `README.md`, in the "Everything else" list, after the "Copy the resume command" bullet:

```markdown
- **Print or save as PDF** — the reader's Print button (or `p`) pulls in the whole conversation
  and hands it to the browser's print dialog, so "Save as PDF" gives you the entire transcript
  rather than the screenful `Ctrl+P` would capture.
```

- [ ] **Step 3: Run the full check suite**

Run: `node backend/scripts/ops.js check`
Expected: `CHECK ALL PASS`.

- [ ] **Step 4: Run the frontend tests**

`ops.js check` covers frontend type-check and lint but not vitest, so run it separately.

Run: `cd frontend && npm test`
Expected: PASS — all suites.

- [ ] **Step 5: Manual verification**

Print layout and `afterprint` are browser behaviors with no test infrastructure here. Start the app (`node backend/scripts/ops.js up`, or `cd frontend && npm run dev` against a running backend) and confirm each of these, using the browser's print preview:

1. A session of several hundred messages prints every message across many pages, not just the first page.
2. Switch to Dracula, then print: text is legible on white, and a diff's added and removed lines are still distinguishable.
3. No single message is split across a page boundary.
4. A long code line wraps instead of being clipped at the paper edge.
5. Saving the PDF returns the reader to the virtualized view with the original theme and scroll position intact.
6. **Cancelling** the print dialog also restores theme and view — `afterprint` fires on cancel, and a leaked light theme would be a visible bug.
7. With **Main** on, the printed output contains only main-line messages.
8. `p` opens the print dialog; typing `p` inside the search box does not.
9. `Ctrl+P` still opens the browser's own dialog and prints only the visible window.

- [ ] **Step 6: Commit**

```bash
git add CHANGELOG.md README.md
git commit -s -m "docs: note print / PDF export in the changelog and README"
```

---

## Notes for the implementer

- **Do not add `forceMount` to the tool-output `Collapsible`** (`MessageParts.tsx:97`). Collapsed tool parameters and output are absent from the DOM and therefore absent from the print — that is the accepted consequence of the approved "output matches what the reader shows" scope, not a bug to fix here.
- **Do not intercept `Ctrl+P`.** `beforeprint` cannot await the async `loadAll` this design depends on, and a React state update dispatched from it is not guaranteed to render before the browser captures the page. The `e.ctrlKey || e.metaKey` guard in `useHotkeys` must stay.
- The backend is untouched by this feature. Nothing in `backend/` should appear in any diff.
