import { EVENT_LIMIT } from './trace.mjs';

export const SPEEDSCOPE_SCHEMA = 'https://www.speedscope.app/file-format-schema.json';
const units = new Map([['nanoseconds', 0.001], ['microseconds', 1], ['milliseconds', 1000], ['seconds', 1_000_000]]);
const profileLimit = 2048;
const referenceLimit = 2_000_000;

function label(value, field, diagnostics) {
  if (typeof value !== 'string') throw new TypeError(field + ' must be a string.');
  if (/[\\/]/u.test(value)) { diagnostics.redactedFields++; return '[path]'; }
  return value.trim().replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 512) || '(unnamed)';
}

function convert(value, scale, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isFinite(value * scale) ||
      Math.abs(value * scale) > Number.MAX_SAFE_INTEGER) throw new RangeError(field + ' exceeds the finite microsecond range.');
  return value * scale;
}

/** Import the time-based subset of the speedscope file format into TraceTrellis lanes. */
export function parseSpeedscope(input, { maxEvents = EVENT_LIMIT } = {}) {
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 0 || maxEvents > EVENT_LIMIT) throw new RangeError('Invalid event limit.');
  if (input?.$schema !== undefined && input.$schema !== SPEEDSCOPE_SCHEMA) throw new TypeError('Unrecognized speedscope schema.');
  if (!Array.isArray(input?.profiles) || !Array.isArray(input.shared?.frames)) {
    throw new TypeError('A speedscope file requires profiles and shared.frames arrays.');
  }
  if (input.profiles.length > profileLimit || input.shared.frames.length > EVENT_LIMIT) {
    throw new RangeError('Too many speedscope profiles or shared frames.');
  }
  const diagnostics = {
    input: 0, complete: 0, paired: 0, markers: 0, metadata: 0, malformed: 0,
    unmatchedBegin: 0, unmatchedEnd: 0, overlappingSiblings: 0, redactedFields: 0,
    ignored: { async: 0, flow: 0, counter: 0, sample: 0, metadata: 0, performance: 0, other: 0 },
    speedscope: { eventedProfiles: 0, sampledProfiles: 0, sampledRows: 0, zeroWeightSamples: 0,
      stackReferences: 0, expandedSpans: 0, extendedProfiles: 0 },
  };
  const detail = diagnostics.speedscope;
  const names = Array.from(input.shared.frames, item => label(item?.name, 'Frame name', diagnostics));
  let startBound = Infinity, endBound = -Infinity;
  const lanes = [];

  for (const [index, profile] of input.profiles.entries()) {
    if (!profile || !['evented', 'sampled'].includes(profile.type)) throw new TypeError('Unknown speedscope profile type.');
    const scale = units.get(profile.unit);
    if (!scale) throw new RangeError('Unsupported speedscope unit; use nanoseconds, microseconds, milliseconds, or seconds.');
    const start = convert(profile.startValue, scale, 'startValue');
    const declaredEnd = convert(profile.endValue, scale, 'endValue');
    if (profile.endValue < profile.startValue || !Number.isFinite(declaredEnd - start) ||
        declaredEnd - start > Number.MAX_SAFE_INTEGER) throw new RangeError('Invalid speedscope profile extent.');
    const profileName = label(profile.name, 'Profile name', diagnostics);
    const tid = String(index + 1);
    const lane = { id: JSON.stringify(['0', tid]), pid: '0', tid, processName: 'speedscope', threadName: profileName,
      name: 'speedscope / ' + profileName, profileType: profile.type, valueUnit: profile.unit,
      start, end: declaredEnd, maxDepth: 0, events: [], markers: [] };
    const stack = [];
    function checkFrame(frame) {
      if (!Number.isSafeInteger(frame) || frame < 0 || frame >= names.length) throw new RangeError('Invalid shared frame index.');
    }
    function open(frame, time) {
      if (detail.expandedSpans >= maxEvents) throw new RangeError('Expanded speedscope spans exceed the event limit.');
      const parent = stack.at(-1);
      if (parent) {
        const ranges = parent.event.selfRanges ?? (parent.event.selfRanges = []);
        if (time > parent.cursor) ranges.push(parent.cursor, time);
      }
      const event = { id: detail.expandedSpans++, frameIndex: frame, name: names[frame],
        category: 'speedscope:' + profile.type, start: time, end: time, duration: 0, self: 0,
        parentId: parent?.event.id ?? null, depth: stack.length };
      lane.maxDepth = Math.max(lane.maxDepth, event.depth);
      lane.events.push(event);
      stack.push({ frame, cursor: time, event });
    }
    function close(time) {
      const { cursor, event } = stack.pop();
      event.end = time; event.duration = time - event.start;
      if (event.selfRanges) {
        if (time > cursor) event.selfRanges.push(cursor, time);
        for (let i = 0; i < event.selfRanges.length; i += 2) event.self += event.selfRanges[i + 1] - event.selfRanges[i];
      } else event.self = event.duration;
      if (stack.length) stack.at(-1).cursor = time;
      if (profile.type === 'evented') diagnostics.paired++;
      else diagnostics.complete++;
    }
    function countRecords(count) {
      diagnostics.input += count;
      if (diagnostics.input > maxEvents) throw new RangeError('Input speedscope records exceed the event limit.');
    }

    if (profile.type === 'evented') {
      detail.eventedProfiles++;
      if (!Array.isArray(profile.events)) throw new TypeError('An evented profile needs an events array.');
      countRecords(profile.events.length);
      let previous = profile.startValue;
      for (const event of profile.events) {
        if (!event || (event.type !== 'O' && event.type !== 'C')) throw new TypeError('Expected a speedscope O or C event.');
        checkFrame(event.frame);
        const time = convert(event.at, scale, 'Event timestamp');
        if (event.at < previous || event.at > profile.endValue) throw new RangeError('Event time is out of sequence or outside the profile.');
        previous = event.at;
        if (event.type === 'O') open(event.frame, time);
        else {
          if (stack.at(-1)?.frame !== event.frame) throw new Error('Close frame does not match the active speedscope stack.');
          close(time);
        }
      }
      if (stack.length) throw new Error('The speedscope profile ended with unclosed frames.');
    } else {
      detail.sampledProfiles++;
      if (!Array.isArray(profile.samples) || !Array.isArray(profile.weights) || profile.samples.length !== profile.weights.length) {
        throw new TypeError('Expected one speedscope weight for each sample stack.');
      }
      countRecords(profile.samples.length);
      detail.sampledRows += profile.samples.length;
      let weightSum = 0, correction = 0, cursor = start;
      for (let i = 0; i < profile.samples.length; i++) {
        const sample = profile.samples[i], weight = profile.weights[i];
        if (!Array.isArray(sample)) throw new TypeError('A sample stack must be an array of frame indices.');
        if ((detail.stackReferences += sample.length) > referenceLimit) throw new RangeError('Sampled stack references exceed the work limit.');
        for (const frame of sample) checkFrame(frame);
        convert(weight, scale, 'Sample weight');
        if (weight < 0) throw new RangeError('Negative speedscope sample weight.');
        if (weight === 0) { detail.zeroWeightSamples++; continue; }
        let common = 0;
        while (common < stack.length && common < sample.length && stack[common].frame === sample[common]) common++;
        while (stack.length > common) close(cursor);
        for (let depth = common; depth < sample.length; depth++) open(sample[depth], cursor);
        // Sum weights in their native unit using compensated addition before
        // converting. Never round nanosecond observations to whole microseconds.
        const adjusted = weight - correction;
        const next = weightSum + adjusted;
        correction = (next - weightSum) - adjusted; weightSum = next;
        cursor = convert(profile.startValue + weightSum, scale, 'Cumulative sample time');
        if (cursor - start > Number.MAX_SAFE_INTEGER) throw new RangeError('Cumulative sample duration is too large.');
      }
      while (stack.length) close(cursor);
      if (cursor > declaredEnd) {
        // Native speedscope also uses the larger of declared weight and sum of samples.
        lane.end = cursor;
        detail.extendedProfiles++;
      }
    }
    startBound = Math.min(startBound, lane.start); endBound = Math.max(endBound, lane.end);
    lanes.push(lane);
  }
  return { format: 'speedscope', lanes, bounds: { start: lanes.length ? startBound : 0, end: lanes.length ? endBound : 0 }, diagnostics };
}
