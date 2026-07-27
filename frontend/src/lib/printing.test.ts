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
