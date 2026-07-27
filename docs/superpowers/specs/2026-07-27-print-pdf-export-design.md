# Print / PDF export of a full conversation

**Date:** 2026-07-27
**Status:** Approved, ready for implementation planning

## Problem

`Ctrl+P` on a session page produces a PDF containing only the handful of messages
currently on screen. The reader stream is virtualized (`@tanstack/react-virtual` in
`frontend/src/components/session/Reader.tsx`), so at any moment only about 300 rows exist
in the DOM regardless of session length. The repository contains no `@media print` rules
at all, so even those rows print with the full app chrome (session list, info panel,
header, breadcrumb) wrapped around them.

Users need the whole conversation as a printable document / PDF.

## Goals

- A full-conversation print that yields a usable PDF through the browser's own
  "Save as PDF", including every message the reader would show.
- Output matches what the reader currently displays: the same `focusMode` ("Main")
  state, the same markdown, diff, syntax-highlighting, and tool-card rendering.
- No new runtime dependency.

## Non-goals

- Server-side rendering or a backend export endpoint. Message rendering lives in the
  frontend; duplicating it in the backend would create two renderers to keep in sync.
- A generated PDF file via jsPDF/pdfmake. That means reimplementing layout and embedding
  CJK fonts (several MB of bundle), for output worse than the browser's.
- Intercepting `Ctrl+P`. See "Accepted consequences".

## Design

### 1. Entry point

Add a printer button to the reader toolbar row that already holds **Load all**
(`Reader.tsx`, the `data-chrome` metadata row under the header), and register `p` as a
hotkey. `p` is currently unbound — existing bindings are `j`, `k`, `g`, `Shift+G`, `/`,
`?`.

Wiring follows the existing pattern in `frontend/src/lib/hotkeys.ts`: add a
`print: () => void` member to `HotkeyContext` (alongside `goTop` / `goBottom`), handle
the key in `handleActionKeys`, and add `{ key: 'p', desc: 'Print conversation' }` to
`KEYBINDINGS` so it appears in the `?` help overlay.

### 2. Print sequence

```
handlePrint()
  1. if (hasOlder || hasMore)                    // conversation is only partially loaded
       if (total > LOAD_ALL_CONFIRM_THRESHOLD)   // 10000, existing constant
         → show the existing Load-all confirmation dialog
       await loadAll(onProgress)
  2. save the root element's data-theme / data-scheme, then swap to a light theme
  3. setPrintMode(true)
  4. await two requestAnimationFrame ticks       // let React flush and the browser lay out
  5. window.print()
  6. on 'afterprint' → setPrintMode(false), restore the saved theme attributes
```

Step 6 must key off the `afterprint` event rather than resuming after `window.print()`
returns. `window.print()` blocks synchronously in Chrome, but returns immediately in
Safari and Firefox; restoring state synchronously there would swap the virtualized view
back in before the print preview captures the page.

Step 2 exists because overriding the theme CSS custom properties inside `@media print`
is not sufficient. Ten of the fourteen themes are dark, and dark-mode styling is not
expressed through tokens alone: `styles.css:6` binds Tailwind's `dark:` variant to the
attribute selector `[data-scheme='dark'] &`, and components use it directly — the diff
renderer at `MessageItem.tsx:139-149` picks `dark:text-red-400` / `dark:text-green-400`,
which are light-on-white and barely legible on paper. An attribute selector cannot be
neutralized by redefining variables. Swapping `data-theme` / `data-scheme` on the root
element for the duration of the print settles every dark-theme consequence at once
instead of chasing them rule by rule. Use `githublight`, whose token values are already
tuned for a white background.

This causes a brief flash of the light theme on screen while the print dialog is open.
That is acceptable: the page sits behind a modal print preview at that moment, and the
original theme is restored on `afterprint`.

The existing Load-all confirmation dialog currently hardcodes `doLoadAll` as its
confirm action. It needs a pending-action field so the same dialog can serve both "Load
all" and "Print". The dialog copy must reflect which action was requested.

### 3. Render branch

`Reader.tsx` gains a `printMode` state. The stream body branches on it:

- **Virtualized path (unchanged):** wrapper with `height: virtualizer.getTotalSize()`,
  rows absolutely positioned with `transform: translateY(...)`.
- **Print path (new):** wrapper with no fixed height, `messages.map(...)` in normal
  document flow — no absolute positioning, no transform.

`focusMode` continues to apply. In the print path, rows where `isHiddenInFocus(m)` is
true are not rendered at all, rather than rendered as the zero-height placeholders the
virtualized path uses (the placeholders exist only to keep the virtualizer's measurement
honest).

`MessageItem` is reused unchanged, so markdown, diffs, syntax highlighting, and tool
cards render identically in both paths.

Extract the selection rule as a pure function in `frontend/src/lib/`:

```ts
export function messagesForPrint(messages: Message[], focusMode: boolean): Message[]
```

This keeps the branch testable without component-test infrastructure.

### 4. Print stylesheet

A new `@media print` block in `frontend/src/styles.css`. Each rule is load-bearing:

| Rule | Why it is required |
|---|---|
| `[data-chrome] { display: none }` | Reuses the marker zen mode already relies on (`[data-zen] [data-chrome]` at `styles.css:618`), hiding the session list, info panel, mobile top bar, breadcrumb, and tag row in one rule. |
| Neutralize the height/overflow chain: `html`, `body`, the app root, the reader column, and the scroll container (`Reader.tsx:368`, `min-h-0 flex-1 overflow-y-auto`) all get `height: auto; overflow: visible` | **Critical.** An `overflow` container is clipped to one page when printing. Without this the output is a single page regardless of content. The whole `h-full` ancestor chain must be neutralized, not just the scroll container. |
| Message rows: `break-inside: avoid` | Keeps a single message from being split across a page boundary. |
| Code blocks: `white-space: pre-wrap; word-break: break-word` | Long lines otherwise run past the paper width and are clipped. |
| Diff rows: `print-color-adjust: exact` | The add/remove tint (`bg-green-500/15`, `bg-red-500/15`) is a background color, which browsers drop when printing. The `+` / `−` sign glyphs and text colors survive without this, so a diff stays readable either way, but the tint makes it far easier to scan. |
| `@page { margin: 12mm }` | Page margins. |

Color correctness is handled by the theme swap in step 2 of the print sequence, not by
this stylesheet. Two things need no work: `.hljs` derives its base color from
`var(--foreground)`, and the highlight.js token colors at `styles.css:823-872` are fixed
mid-brightness hexes chosen to be legible on both light and dark backgrounds
(`styles.css:817`), so syntax highlighting prints correctly as-is.

Mark the height/overflow targets with explicit `data-print-*` attributes rather than
matching Tailwind utility class names, following the existing `data-chrome` / `data-zen`
convention — utility classes are not a stable selector surface.

### 5. Accepted consequences

- **Collapsed tool parameters and output do not print.** `MessageParts.tsx:97` uses Radix
  `Collapsible` without `forceMount`, so collapsed content is absent from the DOM. This
  is consistent with the chosen scope ("output matches what the reader displays"), but it
  means a reader who never expanded a tool call gets a PDF without it.
- **`Ctrl+P` behavior is unchanged** — it still prints only the visible window. Taking
  over the browser shortcut is unintuitive, and some browsers do not allow it reliably.
  Making `Ctrl+P` correct is impossible without this design's async `loadAll`: the
  `beforeprint` event cannot await anything, and a React state update dispatched from it
  is not guaranteed to render before the browser captures the page.
- **Very large sessions stall.** Flattening tens of thousands of messages into the DOM
  takes seconds before the print dialog appears. The existing 10 000-message confirmation
  is the only guard.

## Testing

The frontend has no component-test infrastructure — the existing suites (`format.test.ts`,
`md.test.ts`, `pricing.test.ts`) are pure-logic tests under vitest with happy-dom.

- **Unit (vitest):** `messagesForPrint` — focus mode on and off, empty session, a session
  consisting entirely of focus-hidden messages.
- **Manual verification checklist**, since print layout and `afterprint` are browser
  behaviors:
  1. A multi-hundred-message session prints every message, not just the first page.
  2. Print from a dark theme (Dracula) — text is legible on white, and a diff's added
     and removed lines are still distinguishable.
  3. No message is split across a page boundary.
  4. A long code line wraps instead of being clipped at the paper edge.
  5. After the print dialog closes, the reader returns to the virtualized view with the
     original theme and the scroll position intact.
  6. Cancelling the print dialog (rather than saving) also restores theme and view —
     `afterprint` fires on cancel too, and a leaked light theme would be a visible bug.
  7. `focusMode` on → the PDF contains only main-line messages.

## Files touched

| File | Change |
|---|---|
| `frontend/src/components/session/Reader.tsx` | `printMode` state, print sequence, render branch, toolbar button, pending-action field on the Load-all dialog |
| `frontend/src/lib/hotkeys.ts` | `p` binding, `print` member on `HotkeyContext`, `KEYBINDINGS` entry |
| `frontend/src/lib/printing.ts` *(new)* | `messagesForPrint` (pure, unit-tested) plus the theme save/swap/restore helpers (DOM, manually verified) |
| `frontend/src/lib/printing.test.ts` *(new)* | unit tests |
| `frontend/src/styles.css` | `@media print` block |
| `frontend/src/App.tsx` | `data-print-*` markers on the layout height chain |
