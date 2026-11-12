'use strict';
// Transcript source dispatch: which parser owns a JSONL file. A file under OMP_DIR is an omp session; everything else
// (the Claude projects root, the reconstruct cache) is Claude Code. Path-based, so the read layer keyed by `file`
// needs no extra plumbing and the indexer and reader can never disagree about a file's format.
const path = require('node:path');
const { OMP_DIR } = require('../config');
const claude = require('./parse');
const omp = require('./parseOmp');

const OMP_ROOT = OMP_DIR ? path.resolve(OMP_DIR) + path.sep : null;

/** 'omp' | 'claude' */
function sourceOfFile(file) {
  return OMP_ROOT && path.resolve(file).startsWith(OMP_ROOT) ? 'omp' : 'claude';
}

/** { toMessage, countsAsMessage, forIndex } for a source name */
function parserForSource(source) {
  return source === 'omp' ? omp : claude;
}

function parserForFile(file) {
  return parserForSource(sourceOfFile(file));
}

module.exports = { sourceOfFile, parserForSource, parserForFile };
