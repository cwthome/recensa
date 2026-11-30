# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Recensa is a self-hosted viewer for Claude Code session transcripts. It indexes the raw JSONL
under `~/.claude/projects/` into local SQLite and serves a three-pane reader on
`http://localhost:7788`. Node 22+ backend (CommonJS, `node:sqlite`, zero native deps) + React 19 /
TypeScript / Tailwind v4 frontend, shipped as a single Docker image.

## Commands

All operational tasks go through one entry point — don't hand-run the underlying docker commands:

```bash
node backend/scripts/ops.js up          # docker compose up -d --build, then wait for health
node backend/scripts/ops.js check       # BE type-check + BE lint + BE tests + FE type-check + FE lint
node backend/scripts/ops.js smoke       # end-to-end against the running container (health/list/paging/Host allowlist)
node backend/scripts/ops.js logs|status|down|restart
node backend/scripts/ops.js backfill-chain   # recompute derived session columns (delegates into the container)
node backend/scripts/ops.js vacuum           # shrink viewer.db (delegates into the container)
```

Per-package (from `backend/` or `frontend/`):

```bash
npm run check          # BE: type-check + lint + test | FE: type-check + lint + vitest
npm test               # BE: node --test  | FE: vitest run
npm run dev            # FE only: Vite on 5178, proxies /api and /ws to 127.0.0.1:7788
npm start              # BE only: node src/server.js
```

Single test:

```bash
cd backend  && node --test test/parse.test.js
cd backend  && node --test --test-name-pattern "compact_boundary"
cd frontend && npx vitest run src/lib/pricing.test.ts
```

**`ops.js check` does not run the frontend vitest suite** (it runs FE type-check + lint only). CI
runs `npm run check` in `frontend/`, which does. Run `cd frontend && npm test` yourself when you
touch `src/lib/*`.

Backend "type-check" is not TypeScript — `scripts/check.js` runs `node -c` over every `src/**/*.js`.
The backend is plain JS; only the frontend is typed.

## Architecture

Backend layering is single-direction and enforced by convention:

```
routes/ → services/ → {repositories/, ingestion/} → {parsing/, storage/}
```

- **All read SQL lives in `repositories/`**; write-path SQL lives in `ingestion/indexer.js`; DDL and
  migrations live in `storage/db.js`. Routes contain no SQL.
- `repositories/sessionMappers.js` is the HTTP contract layer — a DB row is not a DTO. The internal
  `file` column (absolute on-disk path) is deliberately withheld; `ops.js smoke` asserts this.

### Two databases, deliberately separate

- `viewer.db` — fully derived from the JSONL. Disposable; deleting it triggers a full rebuild. A
  corruption error on open auto-deletes and rebuilds it.
- `flags.db` — pins, tags, notes, custom titles, user settings. Not recomputable. Attached as
  `flagsdb`. **Nothing in the rebuild/corruption path may ever reference it.**

Both live in `DATA_DIR` (`backend/data`, the Docker named volume `recensa-data`).

### Threading model

- Main thread: HTTP + WebSocket. Opens the DB with `migrate: true` and runs all schema migration
  **before** spawning anything else.
- `ingestion/index-worker.js`: the **sole writer** of `viewer.db`. Connects with `migrate: false`
  and runs no DDL — this is what makes concurrent destructive migrations structurally impossible.
  Jobs are serial; live-tail and delete jobs jump the queue ahead of a full scan.
- `adapters/claude-session-worker.js`: a 2-worker pool for `@recensa/claude-session` reconstruct
  calls, so a long fork-chain merge never freezes the event loop.

WAL mode: worker writes, main thread reads, in parallel.

### Ingestion

`ingestion/watcher.js` picks a strategy via `RECENSA_WATCH_MODE` (`auto` default): `events`
(chokidar) natively, `tick` (polling) inside a container or when `RECENSA_PROJECTS_DIR` is set,
because bind-mount fs events don't propagate. Tick mode is three layers: hot tick (700ms, active
files only), discovery (6s readdir diff), full-scan safety net (5min).

`ingestion/indexer.js` is byte-offset incremental — it digests only newly appended bytes, streams
in 4MB chunks, and on truncation/full re-read clears the session's FTS rows and counts first so
nothing double-counts. Any change to count logic must keep `files.offset` and the count columns
advancing together (see the transaction in `ops.js backfillChain`).

### Session-JSONL engine

Parsing/verification/reconstruction of transcript structure is delegated to the
[`@recensa/claude-session`](https://www.npmjs.com/package/@recensa/claude-session) npm package.
`adapters/intel.js` is the single chokepoint to it — do not require it elsewhere.
`parsing/parse.js` is Recensa's own record → message shaping (origin classification, injected-text
detection, landmark typing).

### Three transcript sources

Claude Code (`PROJECTS_DIR`), omp / oh-my-pi (`OMP_DIR`, optional, `~/.omp/agent/sessions`) and
opencode (`OPENCODE_DB`, optional, `~/.local/share/opencode/opencode.db`).
`parsing/sources.js` picks the parser **by file location** (`parserForFile`): `parsing/parseOmp.js`
maps omp records onto exactly the message / index shapes `parse.js` produces, so the indexer, read
layer and frontend stay source-agnostic. Both parsers obey the same msg_count alignment contract
(`test/parse.test.js`, `test/parseOmp.test.js`). omp subagent identity (id, task name, spawner,
depth) comes from the on-disk layout (`indexer.js` omp targets → `sessions.spawner_session`), and
`sessions.source` / `cost_usd` carry the source and the recorded spend.

opencode stores sessions in SQLite, not JSONL. `ingestion/opencodeMirror.js` (run by the index worker's
polled `opencode` job) reads `opencode.db` read-only and writes each session as an **append-only**
JSONL mirror in omp's record shapes under `DATA_DIR/opencode/<project>/<rootId>[/<childId>…].jsonl`,
so parseOmp reads it. Only finished turns are written; a revert rewrites the file under a new inode
(tmp + rename) and the indexer re-reads it from 0 (`syncOpencode`, `test/opencodeMirror.test.js`).
The mirror is derived and disposable like `viewer.db`. Reconstruction (`@recensa/claude-session`)
is Claude-only; its routes refuse omp and opencode sessions, and delete refuses opencode sessions.

### Frontend

- Hash routing in `App.tsx` as a discriminated union: `#/session/<mainId>/<agentFile>/…`,
  `#/reconstructed/<id>`, `#/segment/<id>/<k>`. Adding a view mode touches `parseRoute` + the mode
  derivation only. A subagent's full id is `<mainId>:<agentFilename>`; the URL keeps only the
  filename segment.
- `components/session/Reader.tsx` renders a virtualized stream (`@tanstack/react-virtual`).
  `MessageParts.tsx` / `LandmarkCards.tsx` hold the per-message-type rendering.
- Data fetching goes through `services/api.ts` (typed against `types.ts`) and the `hooks/use*`
  wrappers; live updates arrive over the `/ws` WebSocket.
- Vite builds to `../public`, which the backend serves statically.
- **Theme is injected server-side.** `app.js:renderIndex()` stamps `data-theme` / `data-scheme` /
  `data-font-size` onto `<html>` from the DB to avoid FOUC. Its `DARK_THEMES` set must stay in sync
  with the frontend `Settings` THEMES list and `index.html`'s pre-paint script — three places.

## Invariants

- **Transcripts are read-only.** The indexer, parser, and reconstruction paths only read. The single
  exception is `DELETE /api/session/:id`, which removes the JSONL and subagent dir from disk and is
  guarded (pinned sessions, fork/resume chain members, and individual subagents are refused).
- **`flags.db` survives every rebuild.** Never widen a delete/reset path to touch it.
- `msg_count` alignment between the index and an independent recompute is locked by unit tests. Add
  or update tests in `backend/test/` when changing parsing, indexing, or any counting rule.
- The Host/Origin allowlist in `security.js` is the single shared gate for HTTP middleware and the
  WebSocket upgrade. Mutating methods require a present, allowlisted `Origin` (CSRF write-gate);
  GET/HEAD keep it optional. It is rebinding/CSRF defense, not authentication — don't describe or
  treat it as access control.
- Errors reaching the client are generic; internal detail goes to the server log only
  (`app.js` error middleware, `log.js` scoped loggers).

## Contributing conventions

- `node backend/scripts/ops.js check` must be green — zero type errors, zero lint warnings.
- [Conventional Commits](https://www.conventionalcommits.org/) subjects (`feat(scope):`, `fix(scope):`, …).
  Keep unit tests in their own `test(scope): …` commit, separate from the implementation.
- Sign off commits (`git commit -s`) — DCO is required.
- Node floor is 22 (`node:sqlite`); CI matrix is Node 22/24 on Linux + Windows, plus a Docker build.
- The git tag `v<version>` is the release source of truth; the tag push publishes the Docker image.
