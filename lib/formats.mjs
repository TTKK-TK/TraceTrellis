import { parseTrace } from './trace.mjs';
import { parseSpeedscope, SPEEDSCOPE_SCHEMA } from './speedscope.mjs';
import { parseCPUProfile } from './cpuprofile.mjs';
import { parseSystrace, looksLikeSystrace } from './systrace.mjs';

/** Identify each recording by its document structure, including gzip-decoded files. */
export function parseRecording(input, options) {
  if (typeof input === 'string' && looksLikeSystrace(input)) return parseSystrace(input, options);
  if (input?.$schema === SPEEDSCOPE_SCHEMA ||
      (!Array.isArray(input) && input?.shared && Array.isArray(input.profiles))) {
    return parseSpeedscope(input, options);
  }
  if (Array.isArray(input?.nodes) && ('samples' in input || 'startTime' in input)) {
    return parseCPUProfile(input, options);
  }
  return parseTrace(input, options);
}
