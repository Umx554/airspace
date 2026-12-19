// @airspace/engine — pure library entry point (D12). No I/O, no network, no clock.
// Most clients only need `analyse` and `clearanceFor` (see pipeline.js); the
// individual modules are re-exported for tests, tools and finer-grained use.
export const VERSION = '0.1.0';

export { parseDiff, unquotePath } from './diff.js';
export { fingerprint, locate, normaliseLine, attachFingerprints } from './fingerprint.js';
export {
  DEFAULT_LOCKFILES,
  isLockfile,
  globToRegExp,
  matchGlob,
  isWhitespaceOnly,
  filterNoise,
} from './noise.js';
export { STOP_WORDS, extractIdentifiers, hashIdentifier, attachIdentifiers } from './identifiers.js';
export { SEVERITY, gap, classify, route, findOverlaps } from './overlap.js';
export {
  HOUR_MS,
  STATES,
  CHOICES,
  REASONS,
  normFps,
  decisionId,
  createDecision,
  decide,
  choiceFor,
  checkStale,
  reask,
  close as closeDecision,
  isDone,
  reconcile,
} from './decisions.js';
export { buildPlan, cycleDecisions, mustMergeFirst } from './mergeplan.js';
export { clearance } from './clearance.js';
export {
  METADATA_FIELDS,
  hunkMetadata,
  linesChanged,
  prepareSession,
  fpIndex,
  analyse,
  clearanceFor,
} from './pipeline.js';
export { BRIEF_MAX_TOKENS, estimateTokens, brief } from './brief.js';
