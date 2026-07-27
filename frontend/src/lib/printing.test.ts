import { describe, expect, it } from 'vitest';

import { applyPrintTheme, messagesForPrint, restoreTheme } from './printing';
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
