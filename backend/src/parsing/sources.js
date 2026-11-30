'use strict';
// Transcript source dispatch: which parser owns a JSONL file. A file under OMP_DIR is an omp session, one under the
// opencode mirror is an opencode session; everything else (the Claude projects root, the reconstruct cache) is Claude Code.
// Path-based, so the read layer keyed by `file` needs no extra plumbing and the indexer and reader can never disagree
// about a file's format.
const path = require('node:path');
const { OMP_DIR, OPENCODE_MIRROR_DIR } = require('../config');
const claude = require('./parse');
const omp = require('./parseOmp');

const OMP_ROOT = OMP_DIR ? path.resolve(OMP_DIR) + path.sep : null;
const OPENCODE_ROOT = path.resolve(OPENCODE_MIRROR_DIR) + path.sep;

/** 'omp' | 'opencode' | 'claude' */
function sourceOfFile(file) {
  const abs = path.resolve(file);
  if (abs.startsWith(OPENCODE_ROOT)) return 'opencode';
  return OMP_ROOT && abs.startsWith(OMP_ROOT) ? 'omp' : 'claude';
}

/** { toMessage, countsAsMessage, forIndex } for a source name. The opencode mirror is written in omp's record shapes. */
function parserForSource(source) {
  return source === 'claude' ? claude : omp;
}

function parserForFile(file) {
  return parserForSource(sourceOfFile(file));
}

module.exports = { sourceOfFile, parserForSource, parserForFile };
