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
