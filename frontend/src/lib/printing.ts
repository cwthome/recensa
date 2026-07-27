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
