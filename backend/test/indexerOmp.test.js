'use strict';
// omp target enumeration: subagent identity (id / task name / spawner / depth) is derived purely from the on-disk
// layout, so a wrong path rule silently mis-nests the subagent tree or breaks call-site links. The full scan and the
// single-file watch path (deriveTarget) must agree on every field, or live-tail would re-key a session.
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const tmpClaude = fs.mkdtempSync(path.join(os.tmpdir(), 'recensa-omp-claude-'));
const tmpOmp = fs.mkdtempSync(path.join(os.tmpdir(), 'recensa-omp-root-'));
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'recensa-omp-data-'));
process.env.RECENSA_PROJECTS_DIR = tmpClaude;
process.env.RECENSA_OMP_DIR = tmpOmp;
process.env.RECENSA_DATA_DIR = tmpData;

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { listJsonlTargets, deriveTarget } = require('../src/ingestion/indexer');
const { sourceOfFile } = require('../src/parsing/sources');

const proj = '--home-u-work--';
const stem = '2026-10-26T14-36-57-087Z_01a178a4-9f7f-7000-9b8e-a049270db7c2';
const mainId = '01a178a4-9f7f-7000-9b8e-a049270db7c2';
const files = {
  main: path.join(tmpOmp, proj, `${stem}.jsonl`),
  direct: path.join(tmpOmp, proj, stem, 'Scan.jsonl'),
  nested: path.join(tmpOmp, proj, stem, 'Scan', 'Scan.Deep.jsonl'),
  artifact: path.join(tmpOmp, proj, stem, '12.bash.log'),
  claude: path.join(tmpClaude, '-home-u-work', 'c1.jsonl'),
};
for (const f of Object.values(files)) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '');
}

after(() => {
  for (const d of [tmpClaude, tmpOmp, tmpData]) fs.rmSync(d, { recursive: true, force: true });
});

const pick = (t) => ({
  sessionId: t.sessionId, kind: t.kind, source: t.source, project: t.project,
  parentSession: t.parentSession, agentName: t.agentName, spawnerSession: t.spawnerSession, spawnDepth: t.spawnDepth,
});

test('omp layout -> main / direct / nested subagent targets; *.log artifacts ignored; Claude untouched', () => {
  const byFile = new Map(listJsonlTargets().map((t) => [t.file, t]));
  assert.equal(byFile.size, 4, 'three omp transcripts + one Claude transcript, no artifacts');
  assert.deepEqual(pick(byFile.get(files.main)), {
    sessionId: mainId, kind: 'main', source: 'omp', project: proj,
    parentSession: null, agentName: undefined, spawnerSession: undefined, spawnDepth: undefined,
  });
  assert.deepEqual(pick(byFile.get(files.direct)), {
    sessionId: `${mainId}:Scan`, kind: 'subagent', source: 'omp', project: proj,
    parentSession: mainId, agentName: 'Scan', spawnerSession: mainId, spawnDepth: 1,
  });
  assert.deepEqual(pick(byFile.get(files.nested)), {
    sessionId: `${mainId}:Scan.Deep`, kind: 'subagent', source: 'omp', project: proj,
    parentSession: mainId, agentName: 'Deep', spawnerSession: `${mainId}:Scan`, spawnDepth: 2,
  });
  assert.equal(byFile.get(files.claude).source, 'claude');
});

test('watch-path derivation matches the full scan for every omp file', () => {
  const byFile = new Map(listJsonlTargets().map((t) => [t.file, t]));
  for (const f of [files.main, files.direct, files.nested, files.claude]) {
    assert.deepEqual(pick(deriveTarget(f)), pick(byFile.get(f)), f);
  }
  assert.equal(deriveTarget(files.artifact), null);
});

test('parser dispatch follows the file location', () => {
  assert.equal(sourceOfFile(files.nested), 'omp');
  assert.equal(sourceOfFile(files.claude), 'claude');
  assert.equal(sourceOfFile(path.join(tmpData, 'reconstruct', 'x.jsonl')), 'claude');
});
