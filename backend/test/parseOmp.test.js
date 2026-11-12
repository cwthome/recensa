'use strict';
// omp transcript parsing: the same msg_count alignment invariant parse.test.js locks for Claude records
// (toMessage shown <=> forIndex counted <=> countsAsMessage), plus the omp -> viewer shape mapping the UI relies on.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { toMessage, countsAsMessage, forIndex } = require('../src/parsing/parseOmp');

/** Mirrors indexer.aggregateLine: meta and title records never count; boundary/systemMsg/user/assistant do */
function countsInMsgCount(idx) {
  if (!idx || idx.meta) return false;
  if (idx.summary || idx.aiTitle || idx.customTitle) return false;
  return Boolean(idx.boundary || idx.systemMsg || idx.mtype === 'user' || idx.mtype === 'assistant');
}

function assertAligned(record, label) {
  const shown = toMessage(record) !== null;
  assert.equal(countsInMsgCount(forIndex(record)), shown, `${label}: forIndex counted != toMessage shown`);
  assert.equal(countsAsMessage(record), shown, `${label}: countsAsMessage != toMessage shown`);
  return shown;
}

const base = { id: 'a1b2c3d4', parentId: null, timestamp: '2026-11-01T00:00:00.000Z' };
const msg = (message) => ({ ...base, type: 'message', message });

test('every message role and rendered entry is shown and counted; state entries are neither', () => {
  const shownRecords = {
    user: msg({ role: 'user', content: [{ type: 'text', text: 'hi' }], attribution: 'user' }),
    assistant: msg({ role: 'assistant', content: [{ type: 'text', text: 'yo' }], usage: { input: 1, output: 2 } }),
    toolResult: msg({ role: 'toolResult', toolCallId: 't1', toolName: 'read', content: [{ type: 'text', text: 'x' }] }),
    developer: msg({ role: 'developer', content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }] }),
    fileMention: msg({ role: 'fileMention', files: [{ path: 'a.md' }] }),
    bashExecution: msg({ role: 'bashExecution', command: 'ls', output: 'a' }),
    unknownRole: msg({ role: 'somethingNew' }),
    custom_message: { ...base, type: 'custom_message', customType: 'async-result', content: 'done', display: true },
    compaction: { ...base, type: 'compaction', summary: 'S', firstKeptEntryId: 'x', tokensBefore: 1 },
    model_change: { ...base, type: 'model_change', model: 'anthropic/claude-opus-5-5' },
    branch_summary: { ...base, type: 'branch_summary', fromId: 'x', summary: 'B' },
    reset_boundary: { ...base, type: 'reset_boundary' },
  };
  for (const [label, rec] of Object.entries(shownRecords)) assert.equal(assertAligned(rec, label), true, `${label} should be shown`);

  const hiddenRecords = {
    session: { type: 'session', version: 3, id: 's', timestamp: base.timestamp, cwd: '/w' },
    title: { type: 'title', v: 1, title: 'T', source: 'auto', updatedAt: base.timestamp, pad: ' ' },
    emptyTitle: { type: 'title', v: 1, title: '', updatedAt: base.timestamp, pad: ' ' },
    title_change: { ...base, type: 'title_change', title: 'T2', source: 'user' },
    session_init: { ...base, type: 'session_init', agent: 'scout', task: 't', tools: [] },
    model_usage: { ...base, type: 'model_usage', purpose: 'title', usage: { cost: { total: 0.01 } } },
    mode_change: { ...base, type: 'mode_change', mode: 'plan' },
    thinking_level_change: { ...base, type: 'thinking_level_change', thinkingLevel: 'high' },
    custom: { ...base, type: 'custom', customType: 'session_exit' },
    credential_pin: { ...base, type: 'credential_pin', provider: 'anthropic', hash: 'h' },
  };
  for (const [label, rec] of Object.entries(hiddenRecords)) assert.equal(assertAligned(rec, label), false, `${label} should be hidden`);
});

test('malformed input: no throw, nothing counted', () => {
  for (const bad of [null, undefined, {}, { type: 'message' }, { type: 'message', message: null }, 'x', 42]) {
    assert.doesNotThrow(() => { toMessage(bad); forIndex(bad); countsAsMessage(bad); });
    assertAligned(bad, JSON.stringify(bad));
  }
});

test('user origin: typed prompt is human and a prompt; agent-attributed and tag-wrapped text are injected; slash command keeps its args', () => {
  const human = msg({ role: 'user', content: [{ type: 'text', text: 'fix the bug' }], attribution: 'user' });
  assert.equal(toMessage(human).origin, 'human');
  assert.equal(forIndex(human).isUserPrompt, true);

  const agent = msg({ role: 'user', content: [{ type: 'text', text: 'continue' }], attribution: 'agent' });
  assert.equal(toMessage(agent).origin, 'injected');
  assert.equal(forIndex(agent).isUserPrompt, false);

  const reminder = msg({ role: 'user', content: '<task-notification>done</task-notification>' });
  assert.equal(toMessage(reminder).origin, 'injected');

  const goal = msg({ role: 'user', content: '<command-name>/goal</command-name><command-args>ship it</command-args>' });
  const m = toMessage(goal);
  assert.equal(m.origin, 'command');
  assert.equal(m.command, '/goal');
  assert.equal(m.commandArgs, 'ship it');
});

test('skill-prompt custom_message: the user\'s /skill:<name> invocation is a command row with the typed args; other custom messages stay injected', () => {
  const skill = (details) => ({
    ...base, type: 'custom_message', customType: 'skill-prompt', attribution: 'user', display: true,
    content: '# Skill body\n\nUser: fix it', details,
  });
  const m = toMessage(skill({ name: 'study_model', args: 'https://x/y', prompt: '/skill:study_model https://x/y' }));
  assert.equal(m.origin, 'command');
  assert.equal(m.command, '/skill:study_model');
  assert.equal(m.commandArgs, 'https://x/y');
  assertAligned(skill({ name: 'study_model', args: 'a', prompt: '/skill:study_model a' }), 'skill-prompt');

  assert.equal(toMessage(skill({ name: 'faq', args: '', prompt: '/skill:faq' })).commandArgs, null);
  assert.equal(toMessage(skill(undefined)).origin, 'injected');

  const nudge = { ...base, type: 'custom_message', customType: 'mid-run-todo-nudge', attribution: 'agent', content: 'x' };
  assert.equal(toMessage(nudge).origin, 'injected');
});

test('assistant: toolCall becomes tool_use with Claude-shaped usage; a task call links one agent per task', () => {
  const rec = msg({
    role: 'assistant',
    model: 'claude-opus-5-5',
    stopReason: 'toolUse',
    usage: { input: 3, output: 7, cacheRead: 11, cacheWrite: 13, cost: { total: 0.25 } },
    content: [
      { type: 'thinking', thinking: 'plan' },
      { type: 'toolCall', id: 'toolu_1', name: 'task', arguments: { tasks: [{ name: 'Scan', agent: 'scout', task: 'a' }, { name: 'Fix', task: 'b' }] } },
    ],
  });
  const m = toMessage(rec);
  assert.deepEqual(m.usage, { input_tokens: 3, output_tokens: 7, cache_read_input_tokens: 11, cache_creation_input_tokens: 13 });
  const call = m.blocks.find((b) => b.kind === 'tool_use');
  assert.equal(call.name, 'task');
  assert.deepEqual(call.agentLinks.map((l) => [l.toolUseId, l.name, l.subagentType]), [['toolu_1', 'Scan', 'scout'], ['toolu_1', 'Fix', null]]);

  const idx = forIndex(rec);
  assert.equal(idx.toolCalls, 1);
  assert.equal(idx.costUsd, 0.25);
  assert.equal(idx.cacheCreation, 13);
});

test('assistant error and truncation map onto the viewer flags', () => {
  const err = toMessage(msg({ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'overloaded' }));
  assert.equal(err.isApiError, true);
  assert.equal(err.errorDetail.message, 'overloaded');
  assert.equal(toMessage(msg({ role: 'assistant', content: [], stopReason: 'length' })).truncated, true);
});

test('titles: a user-set title ranks as custom, an auto one as ai-title; state entries feed session meta', () => {
  assert.deepEqual(forIndex({ type: 'title_change', title: 'Mine', source: 'user' }), { customTitle: 'Mine' });
  assert.deepEqual(forIndex({ type: 'title', title: 'Auto', source: 'auto' }), { aiTitle: 'Auto' });
  assert.deepEqual(forIndex({ type: 'session', id: 's', cwd: '/w' }).meta, { cwd: '/w' });
  assert.deepEqual(forIndex({ type: 'session_init', agent: 'scout', resolvedModel: 'm' }).meta, { agentType: 'scout', agentModel: 'm' });
  assert.equal(forIndex({ type: 'model_usage', usage: { cost: { total: 0.5 } } }).meta.costUsd, 0.5);
});

test('compaction renders as a system summary card and counts as a compaction', () => {
  const rec = { ...base, type: 'compaction', summary: 'condensed', firstKeptEntryId: 'x', tokensBefore: 9 };
  const m = toMessage(rec);
  assert.equal(m.type, 'system');
  assert.equal(m.origin, 'compact');
  assert.equal(m.blocks[0].text, 'condensed');
  assert.equal(forIndex(rec).boundary, true);
});
