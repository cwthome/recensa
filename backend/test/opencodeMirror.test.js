'use strict';
// opencode.db -> JSONL mirror -> index. The mirror must stay append-only (the indexer and the reader's byte cursors
// both resume from old offsets), only write finished turns, rewrite under a new inode when opencode deletes messages
// (revert), and nest child sessions so the subagent tree and the task-call link resolve.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const tmpClaude = fs.mkdtempSync(path.join(os.tmpdir(), 'recensa-oc-claude-'));
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'recensa-oc-data-'));
const ocDb = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'recensa-oc-src-')), 'opencode.db');
process.env.RECENSA_PROJECTS_DIR = tmpClaude;
process.env.RECENSA_OMP_DIR = '';
process.env.RECENSA_DATA_DIR = tmpData;
process.env.RECENSA_OPENCODE_DB = ocDb;

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../src/storage/db');
const { syncOpencode } = require('../src/ingestion/indexer');
const { parserForFile } = require('../src/parsing/sources');

const src = new DatabaseSync(ocDb);
src.exec(`
  CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT, agent TEXT, model TEXT, version TEXT NOT NULL);
  CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL,
    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
`);
const now = Date.now();
const addSession = (id, parent, title) =>
  src.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, parent, '/home/u/work', title, parent ? 'explore' : 'build', '{"id":"m1"}', '2.4.2');
const addMessage = (sid, id, type, seq, data) =>
  src.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, sid, type, seq, now, now, JSON.stringify(data));
const addPart = (sid, mid, ordinal, data) =>
  src.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?)').run(mid, sid, ordinal, data.type, now, now, JSON.stringify(data));
const done = (extra = {}) => ({ model: { id: 'm1' }, cost: 0.5, tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } }, time: { created: now, completed: now }, ...extra });

const mainFile = path.join(tmpData, 'opencode', '-home-u-work', 'ses_main.jsonl');
const childFile = path.join(tmpData, 'opencode', '-home-u-work', 'ses_main', 'ses_child.jsonl');
const db = open();
const row = (id) => db.prepare('SELECT * FROM sessions WHERE id = ?').get(id);
const messagesOf = (file) =>
  fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => parserForFile(file).toMessage(JSON.parse(l))).filter(Boolean);

after(() => {
  src.close();
  for (const d of [tmpClaude, tmpData, path.dirname(ocDb)]) fs.rmSync(d, { recursive: true, force: true });
});

test('sessions mirror into nested JSONL and index as source opencode; idle and unfinished turns are not written', () => {
  addSession('ses_main', null, 'New session - 2026-11-29T03:01:46.000Z');
  addSession('ses_child', 'ses_main', 'Explore (@explore subagent)');
  addMessage('ses_main', 'msg_u1', 'user', 0, { text: 'check the repo', time: { created: now } });
  addMessage('ses_main', 'msg_a1', 'assistant', 1, done());
  addPart('ses_main', 'msg_a1', 0, { type: 'reasoning', text: 'thinking' });
  addPart('ses_main', 'msg_a1', 1, { type: 'tool', id: 'call_1', name: 'task', state: { status: 'completed', input: { description: 'Explore' }, content: [{ type: 'text', text: 'ok' }], metadata: { sessionId: 'ses_child' } } });
  addPart('ses_main', 'msg_a1', 2, { type: 'text', text: 'done' });
  addMessage('ses_main', 'msg_i1', 'idle', 2, { outcome: 'succeeded' });
  addMessage('ses_main', 'msg_a2', 'assistant', 3, { model: { id: 'm1' }, time: { created: now } }); // still streaming
  addMessage('ses_child', 'msg_cu', 'user', 0, { text: 'explore it' });

  const res = syncOpencode();
  assert.deepEqual(res.updated.map((u) => u.sessionId).sort(), ['ses_main', 'ses_main:ses_child']);

  const msgs = messagesOf(mainFile);
  assert.deepEqual(msgs.map((m) => m.origin), ['human', 'assistant', 'tool'], 'user, assistant, its tool result; idle and the streaming turn skipped');
  const call = msgs[1].blocks.find((b) => b.kind === 'tool_use');
  assert.equal(call.agentLinks[0].sessionId, 'ses_main:ses_child', 'task call links straight to the child session');

  const main = row('ses_main');
  assert.equal(main.source, 'opencode');
  assert.equal(main.kind, 'main');
  assert.equal(main.msg_count, msgs.length, 'index count matches what the reader renders');
  assert.equal(main.title, 'check the repo', 'placeholder title falls back to the first prompt');
  assert.equal(main.cwd, '/home/u/work');
  assert.equal(main.cost_usd, 0.5);
  assert.equal(main.tokens_out, 7, 'reasoning tokens count as output');

  const child = row('ses_main:ses_child');
  assert.equal(child.kind, 'subagent');
  assert.equal(child.parent_session, 'ses_main');
  assert.equal(child.spawner_session, 'ses_main');
  assert.equal(child.agent_type, 'explore');
});

test('a finished turn and a new title are appended without touching written bytes', () => {
  const before = fs.readFileSync(mainFile);
  const ino = fs.statSync(mainFile).ino;
  src.prepare('UPDATE session_message SET data = ?, time_updated = ? WHERE id = ?').run(JSON.stringify(done()), now + 1, 'msg_a2');
  src.prepare("UPDATE session_v2 SET title = 'Repo audit' WHERE id = 'ses_main'").run();

  syncOpencode();
  const after = fs.readFileSync(mainFile);
  assert.ok(after.subarray(0, before.length).equals(before), 'append-only');
  assert.equal(fs.statSync(mainFile).ino, ino);
  const main = row('ses_main');
  assert.equal(main.msg_count, messagesOf(mainFile).length);
  assert.equal(main.title, 'Repo audit');
});

test('a revert (deleted messages) rewrites the file under a new inode and re-indexes from scratch', () => {
  const ino = fs.statSync(mainFile).ino;
  src.prepare("DELETE FROM session_message WHERE id = 'msg_a2'").run();

  syncOpencode();
  assert.notEqual(fs.statSync(mainFile).ino, ino);
  const msgs = messagesOf(mainFile);
  assert.deepEqual(msgs.map((m) => m.origin), ['human', 'assistant', 'tool']);
  assert.equal(row('ses_main').msg_count, msgs.length, 'no double counting after the rewrite');
});

test('a session deleted in opencode disappears from the mirror and the index', () => {
  src.prepare("DELETE FROM session_v2 WHERE id = 'ses_child'").run();
  const res = syncOpencode();
  assert.deepEqual(res.removed, ['ses_main:ses_child']);
  assert.equal(fs.existsSync(childFile), false);
  assert.equal(row('ses_main:ses_child'), undefined);
});
