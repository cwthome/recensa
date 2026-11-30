'use strict';
// opencode keeps its sessions in a SQLite DB (opencode.db: session_v2 / session_message / session_part), not JSONL.
// This mirror writes each session as a JSONL file in omp's record shapes under OPENCODE_MIRROR_DIR, so the byte-offset
// indexer, the cursor-cached read layer and parseOmp handle it like any other transcript.
//
// Layout: <mirror>/<project>/<rootId>.jsonl for a top-level session; a child (task subagent) lives in the directory
// named after its parent: <rootId>/<childId>.jsonl, <rootId>/<childId>/<grandchildId>.jsonl.
//
// Append-only: a message is written once it is final (an assistant turn completed or errored, or untouched for
// STALE_MS), in seq order, and never changed afterwards. When already-written bytes would change (a revert deleted
// messages), the file is rewritten under a new inode (tmp + rename) and reported as `rewritten` so the caller re-indexes
// it from offset 0. Read-only towards opencode: the DB is opened readOnly and only SELECTed.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { OPENCODE_DB, OPENCODE_MIRROR_DIR } = require('../config');
const log = require('../log').scope('opencode');

const MAX_DEPTH = 8; // child-session nesting cap (also guards a parent_id cycle)
const STALE_MS = 10 * 60_000; // an unfinished message untouched this long is written as-is (opencode died mid-turn)
const EMITTED_TYPES = ['user', 'assistant', 'system', 'synthetic', 'compaction', 'model-switched']; // types that become a line
const EMITTED_SQL = EMITTED_TYPES.map((t) => `'${t}'`).join(',');
const PLACEHOLDER_TITLE = /^(New session|Child session) - \d{4}-\d\d-\d\dT/; // opencode's default until it auto-titles

const str = (v) => (typeof v === 'string' ? v : '');
const iso = (ms) => (typeof ms === 'number' ? new Date(ms).toISOString() : null);
const parseJson = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};
const modelId = (m) => (m && typeof m === 'object' ? str(m.id) || str(m.modelID) : str(m)) || null;

/** Claude's project-dir encoding of a cwd, so an opencode session groups with Claude sessions of the same directory */
const projectName = (dir) => str(dir).replace(/[^a-zA-Z0-9]/g, '-') || '-';

// ---------- record conversion (opencode -> omp shapes) ----------

function errorText(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  return str(err.message) || str(err.data?.message) || str(err.name) || str(err.type);
}

function toolResultContent(state) {
  if (state.status === 'error') return errorText(state.error);
  return state.content ?? state.output ?? ''; // v2: [{type:'text',text}]; older opencode: output string
}

/** One assistant message + its parts -> [assistant line, ...one toolResult line per tool call] */
function assistantLines(row, data, parts, fullIdOf) {
  const timestamp = iso(data.time?.created ?? row.time_created);
  const content = [];
  const results = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    if (p.type === 'text') content.push({ type: 'text', text: str(p.text) });
    else if (p.type === 'reasoning') content.push({ type: 'thinking', thinking: str(p.text) });
    else if (p.type === 'tool') {
      const state = p.state && typeof p.state === 'object' ? p.state : {};
      const id = str(p.id) || str(p.callID);
      const call = { type: 'toolCall', id, name: str(p.name) || str(p.tool), arguments: state.input ?? {} };
      const child = fullIdOf(str(state.metadata?.sessionId));
      if (child) call.sessionId = child;
      content.push(call);
      results.push({
        type: 'message',
        id: `${row.id}/${id}`,
        timestamp: iso(state.time?.completed ?? p.time?.completed) || timestamp,
        message: { role: 'toolResult', toolCallId: id, isError: state.status === 'error', content: toolResultContent(state) },
      });
    }
    // step-start / step-finish / snapshot / patch parts are bookkeeping, not conversation
  }
  const t = data.tokens || {};
  const error = errorText(data.error);
  const line = {
    type: 'message',
    id: row.id,
    ocSeq: row.seq,
    timestamp,
    message: {
      role: 'assistant',
      content,
      model: modelId(data.model) || str(data.modelID) || null,
      usage: {
        input: t.input || 0,
        output: (t.output || 0) + (t.reasoning || 0),
        cacheRead: t.cache?.read || 0,
        cacheWrite: t.cache?.write || 0,
        cost: { total: Number(data.cost) || 0 },
      },
      stopReason: error ? 'error' : str(data.finish) || null,
      errorMessage: error || null,
    },
  };
  return [line, ...results];
}

/** One session_message row (+ its parts) -> mirror lines; [] for types that render nothing (idle, unknown) */
function messageLines(row, parts, fullIdOf) {
  const data = parseJson(row.data) || {};
  const base = { id: row.id, ocSeq: row.seq, timestamp: iso(data.time?.created ?? row.time_created) };
  switch (row.type) {
    case 'assistant':
      return assistantLines(row, data, Array.isArray(data.content) && data.content.length ? data.content : parts, fullIdOf);
    case 'user': {
      const text = str(data.text) || parts.filter((p) => p?.type === 'text').map((p) => str(p.text)).join('\n');
      return [{ type: 'message', ...base, message: { role: 'user', content: text } }];
    }
    case 'system':
    case 'synthetic':
      return [{ type: 'custom_message', ...base, content: str(data.text) }];
    case 'compaction':
      return [{ type: 'compaction', ...base, summary: str(data.summary) }];
    case 'model-switched':
      return [{ type: 'model_change', ...base, model: modelId(data.model) }];
    default:
      return [];
  }
}

function isFinal(row, now) {
  if (now - row.time_updated > STALE_MS) return true;
  if (row.type !== 'assistant' && row.type !== 'compaction') return true;
  const data = parseJson(row.data) || {};
  if (row.type === 'assistant') return Boolean(data.time?.completed || data.error);
  return typeof data.summary === 'string' || /^(completed|failed|error|aborted)$/.test(str(data.status));
}

// ---------- per-session state ----------

const state = new Map(); // sessionId -> { file, size, lastSeq (scan cursor), idSeq + lastId (last written row), emitted, title, sig, broken }
let lastStamp = null;
let anyPending = false;
let warnedSchema = false;

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

function emptyState(file) {
  return { file, size: -1, lastSeq: -1, idSeq: -1, lastId: null, emitted: 0, title: null, sig: null, broken: false };
}

/** Rebuild a session's state from its mirror file (worker restart / file changed underneath) */
function recover(file) {
  const st = emptyState(file);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return st;
  }
  st.size = Buffer.byteLength(text);
  st.broken = text.length > 0 && !text.endsWith('\n'); // torn append: rewrite rather than glue the next line onto it
  for (const line of text.split('\n')) {
    const r = line ? parseJson(line) : null;
    if (!r) continue;
    if (typeof r.ocSeq === 'number') {
      st.lastSeq = st.idSeq = r.ocSeq;
      st.lastId = r.id;
      st.emitted++;
    } else if (r.type === 'title') st.title = r.title;
  }
  return st;
}

/** Already-mirrored messages still match the DB (same row at the last written seq, same count up to it); false after a revert */
function prefixIntact(q, id, st) {
  if (st.idSeq < 0) return true;
  const at = q.atSeq.get(id, st.idSeq);
  return Boolean(at) && at.id === st.lastId && q.countUpTo.get(id, st.idSeq).n === st.emitted;
}

function partsByMessage(q, id, afterSeq) {
  const map = new Map();
  for (const p of q.parts.all(id, id, afterSeq)) {
    const data = parseJson(p.data);
    if (!map.has(p.message_id)) map.set(p.message_id, []);
    if (data) map.get(p.message_id).push(data);
  }
  return map;
}

function headerLines(s) {
  const lines = [{ type: 'session', id: s.id, cwd: s.directory, opencodeVersion: s.version }];
  if (s.parent_id) lines.push({ type: 'session_init', agent: s.agent || null, resolvedModel: modelId(parseJson(s.model)) });
  return lines;
}

function writeFile(file, chunk, rewrite) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (rewrite) {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, chunk);
    fs.renameSync(tmp, file); // new inode: readers' byte cursors on the old file are invalidated
  } else {
    fs.appendFileSync(file, chunk);
  }
}

/** Bring one session's mirror file up to date; returns 'written' | 'rewritten' | null */
function mirrorSession(q, s, file, fullIdOf, now) {
  const size = fileSize(file);
  let st = state.get(s.id);
  if (!st || st.file !== file || st.size !== size) st = recover(file);
  const sig = `${s.n}|${s.upd}|${s.title}`;
  if (st.sig === sig) return null;

  const existed = size >= 0;
  const rewrite = existed && (st.broken || !prefixIntact(q, s.id, st));
  if (rewrite) st = emptyState(file);

  const lines = st.size > 0 ? [] : headerLines(s);
  const parts = partsByMessage(q, s.id, st.lastSeq);
  let pending = false;
  for (const row of q.after.all(s.id, st.lastSeq)) {
    if (!isFinal(row, now)) {
      pending = true; // keep seq order: nothing after an unfinished message is written yet
      break;
    }
    const out = messageLines(row, parts.get(row.id) || [], fullIdOf);
    if (out.length) {
      lines.push(...out);
      st.idSeq = row.seq;
      st.lastId = row.id;
      st.emitted++;
    }
    st.lastSeq = row.seq;
  }
  const title = str(s.title).trim();
  if (title && !PLACEHOLDER_TITLE.test(title) && title !== st.title) {
    lines.push({ type: 'title', title, source: 'auto' });
    st.title = title;
  }

  if (lines.length) writeFile(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''), rewrite);
  st.size = fileSize(file);
  st.broken = false;
  st.sig = pending ? null : sig; // pending: re-check every pass until it finishes or goes stale
  if (pending) anyPending = true;
  state.set(s.id, st);
  if (!lines.length) return null;
  return rewrite ? 'rewritten' : 'written';
}

// ---------- DB access ----------

function dbStamp() {
  const parts = [];
  for (const f of [OPENCODE_DB, `${OPENCODE_DB}-wal`]) {
    try {
      const st = fs.statSync(f);
      parts.push(`${st.size}:${st.mtimeMs}`);
    } catch {
      if (f === OPENCODE_DB) return null;
      parts.push('-');
    }
  }
  return parts.join('|');
}

function prepare(db) {
  const eligible = `session_id = ? AND type IN (${EMITTED_SQL})`;
  return {
    sessions: db.prepare(`
      SELECT s.id, s.parent_id, s.directory, s.title, s.agent, s.model, s.version,
        (SELECT COUNT(*) FROM session_message m WHERE m.session_id = s.id) AS n,
        (SELECT MAX(time_updated) FROM session_message m WHERE m.session_id = s.id) AS upd
      FROM session_v2 s`),
    after: db.prepare('SELECT id, type, seq, time_created, time_updated, data FROM session_message WHERE session_id = ? AND seq > ? ORDER BY seq'),
    parts: db.prepare(`
      SELECT message_id, data FROM session_part
      WHERE session_id = ? AND message_id IN (SELECT id FROM session_message WHERE session_id = ? AND seq > ?)
      ORDER BY message_id, ordinal`),
    atSeq: db.prepare('SELECT id FROM session_message WHERE session_id = ? AND seq = ?'),
    countUpTo: db.prepare(`SELECT COUNT(*) AS n FROM session_message WHERE ${eligible} AND seq <= ?`),
  };
}

/** session id -> mirror file (+ the id the index uses: <rootId> or <rootId>:<id>) */
function layout(sessions) {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const out = new Map();
  const place = (s, depth) => {
    if (out.has(s.id)) return out.get(s.id);
    const parent = s.parent_id ? byId.get(s.parent_id) : null;
    let r;
    if (!parent || depth >= MAX_DEPTH) {
      r = { file: path.join(OPENCODE_MIRROR_DIR, projectName(s.directory), `${s.id}.jsonl`), indexId: s.id };
    } else {
      const p = place(parent, depth + 1);
      const rootId = p.indexId.split(':')[0];
      r = { file: path.join(p.file.slice(0, -'.jsonl'.length), `${s.id}.jsonl`), indexId: `${rootId}:${s.id}` };
    }
    out.set(s.id, r);
    return r;
  };
  for (const s of sessions) place(s, 0);
  return out;
}

/** Every *.jsonl under the mirror root (absolute paths) */
function listMirrorFiles() {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > MAX_DEPTH + 1) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
    }
  };
  if (OPENCODE_DB) walk(OPENCODE_MIRROR_DIR, 0);
  return out;
}

/**
 * Sync the mirror with opencode.db. Cheap when nothing changed (two stats). Returns absolute mirror paths:
 * { written: appended or created, rewritten: replaced (re-index from 0), removed: session gone from opencode }.
 */
function mirrorOpencode() {
  const res = { written: [], rewritten: [], removed: [] };
  if (!OPENCODE_DB) return res;
  const stamp = dbStamp();
  if (!stamp) return res; // no DB (yet): leave any existing mirror alone rather than wiping it on a transient mount issue
  if (stamp === lastStamp && !anyPending) return res;

  const db = new DatabaseSync(OPENCODE_DB, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 2000');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'").get()) {
      if (!warnedSchema) log.warn(`${OPENCODE_DB} has no session_v2 table (opencode older than 1.15?) — opencode sessions not indexed`);
      warnedSchema = true;
      lastStamp = stamp;
      return res;
    }
    const q = prepare(db);
    const sessions = q.sessions.all();
    const files = layout(sessions);
    const fullIdOf = (id) => (id && files.has(id) ? files.get(id).indexId : null);
    const now = Date.now();
    anyPending = false;
    for (const s of sessions) {
      const { file } = files.get(s.id);
      const kind = mirrorSession(q, s, file, fullIdOf, now);
      if (kind) res[kind].push(file);
    }
    const expected = new Set([...files.values()].map((f) => f.file));
    for (const f of listMirrorFiles()) {
      if (expected.has(f)) continue;
      fs.rmSync(f, { force: true });
      res.removed.push(f);
    }
    for (const id of state.keys()) if (!files.has(id)) state.delete(id);
    lastStamp = stamp;
  } finally {
    db.close();
  }
  return res;
}

module.exports = { mirrorOpencode, listMirrorFiles, MAX_DEPTH };
