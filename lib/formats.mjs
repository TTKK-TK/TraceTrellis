import { parseTrace } from './trace.mjs';
import { parseSpeedscope, SPEEDSCOPE_SCHEMA } from './speedscope.mjs';

/** Detect a speedscope document or defer to the Chrome/Performance Timeline reader. */
export function parseRecording(input, options) {
  if (input?.$schema === SPEEDSCOPE_SCHEMA ||
      (!Array.isArray(input) && input?.shared && Array.isArray(input.profiles))) {
    return parseSpeedscope(input, options);
  }
  return parseTrace(input, options);
}
