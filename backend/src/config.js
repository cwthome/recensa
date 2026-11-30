'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveProjectsDir } = require('@recensa/claude-session');

// resolveProjectsDir({validate:true}) only checks existence; a path that exists but is a
// FILE (a botched volume mount) would pass it and then die much later as a bare ENOTDIR
// in the index worker while /api/health stays green. Fail fast here with the fix in hand.
function resolveProjectsDirStrict() {
  const dir = resolveProjectsDir({ validate: true });
  if (!fs.statSync(dir).isDirectory()) {
    throw new Error(`Session JSONL root is not a directory: ${dir}\n  → the volume mount is wrong (-v .../.claude:/data/claude) or RECENSA_PROJECTS_DIR points at a file`);
  }
  return dir;
}

// omp (oh-my-pi) session root. Precedence: RECENSA_OMP_DIR (empty string = disabled) -> ~/.omp/agent/sessions when it exists.
// An explicitly configured path that exists but is not a directory is a botched mount -> fail fast. One that does not
// exist yet is kept (omp creates it on its first session; the indexer treats a missing root as "no omp sessions yet").
// The implicit default is only used when present, so a machine without omp keeps working unchanged. null = omp support off.
function resolveOmpDir() {
  const configured = process.env.RECENSA_OMP_DIR;
  if (configured === '') return null;
  if (configured) {
    if (fs.existsSync(configured) && !fs.statSync(configured).isDirectory()) {
      throw new Error(`omp session root is not a directory: ${configured}\n  → fix the volume mount (-v .../.omp:/data/omp) or set RECENSA_OMP_DIR= (empty) to disable omp support`);
    }
    return configured;
  }
  const fallback = path.join(os.homedir(), '.omp', 'agent', 'sessions');
  try {
    return fs.statSync(fallback).isDirectory() ? fallback : null;
  } catch {
    return null;
  }
}

// opencode session store (a SQLite DB, not JSONL). Precedence: RECENSA_OPENCODE_DB (empty string = disabled) ->
// $XDG_DATA_HOME/opencode/opencode.db (default ~/.local/share) when it exists. A configured path that does not exist
// yet is kept (opencode creates it on first run); the mirror treats a missing DB as "no opencode sessions yet".
function resolveOpencodeDb() {
  const configured = process.env.RECENSA_OPENCODE_DB;
  if (configured === '') return null;
  if (configured) return configured;
  const fallback = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode', 'opencode.db');
  return fs.existsSync(fallback) ? fallback : null;
}

const DATA_DIR = process.env.RECENSA_DATA_DIR || path.join(__dirname, '..', 'data');

module.exports = {
  PORT: Number(process.env.SESSION_VIEWER_PORT || 7788),
  // Binds loopback only by default (a local service); inside a container, set SESSION_VIEWER_HOST=0.0.0.0 so a published port can reach it.
  // security.js's Host/Origin allowlist is a browser-trust / DNS-rebinding defense (it stops a malicious web page from scripting this
  // origin) -- it is NOT network access control and does not authenticate callers. Binding 0.0.0.0 for LAN/hosted use exposes the API to
  // anyone who can reach the port, so front it with an added credential or an authenticating reverse proxy.
  HOST: process.env.SESSION_VIEWER_HOST || '127.0.0.1',
  // Root directory of the session JSONL files (single source of truth: resolveProjectsDir in claude-session/lib/resolver)
  // Precedence: RECENSA_PROJECTS_DIR -> CLAUDE_CONFIG_DIR/projects -> ~/.claude/projects; fail-fast at startup if missing or not a directory
  PROJECTS_DIR: resolveProjectsDirStrict(),
  // omp session JSONL root, or null when omp support is off (see resolveOmpDir)
  OMP_DIR: resolveOmpDir(),
  // opencode.db path, or null when opencode support is off (see resolveOpencodeDb)
  OPENCODE_DB: resolveOpencodeDb(),
  // viewer.db + flags.db live here. Overridable (RECENSA_DATA_DIR) for container volume placement and hermetic tests;
  // default unchanged (backend/data, the path the Docker volume mounts), so leaving the env unset is a no-op.
  DATA_DIR,
  // Derived JSONL mirror of opencode.db (one file per session, append-only), indexed and read like any transcript.
  // Disposable like viewer.db: deleting it just re-mirrors.
  OPENCODE_MIRROR_DIR: path.join(DATA_DIR, 'opencode'),
  // public (the frontend build output) stays at the package root, shared by backend/ and frontend/; backend/src -> two levels up
  PUBLIC_DIR: path.join(__dirname, '..', '..', 'public'),
  PAGE_SIZE_MAX: 500,
  TITLE_MAX: 160,
  FTS_TEXT_MAX: 2000, // per-message character cap for FTS (huge tool outputs are only indexed at the head, trading completeness for size and build speed)
  INTEL_TIMEOUT_MS: 60_000,
  INTEL_MAX_BUFFER: 32 * 1024 * 1024,
  WATCH_STABILITY_MS: 400,
};
