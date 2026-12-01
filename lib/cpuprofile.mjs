import { EVENT_LIMIT } from './trace.mjs';

const validTime = t => Number.isFinite(t) && Math.abs(t) <= Number.MAX_SAFE_INTEGER;

/** Import a DevTools Protocol Profiler.Profile without retaining source locations. */
export function parseCPUProfile(profile, { maxEvents = EVENT_LIMIT, maxSampleGapUs } = {}) {
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 0 || maxEvents > EVENT_LIMIT) throw RangeError('Invalid event limit.');
  if (maxSampleGapUs !== undefined && !(maxSampleGapUs === Infinity || validTime(maxSampleGapUs) && maxSampleGapUs > 0)) {
    throw RangeError('maxSampleGapUs must be positive.');
  }
  const { nodes, samples, timeDeltas, startTime, endTime } = profile ?? {};
  if (!Array.isArray(nodes) || !nodes.length || nodes.length > EVENT_LIMIT) throw RangeError('Expected 1–200000 V8 profile nodes.');
  if (!Array.isArray(samples) || !Array.isArray(timeDeltas) || samples.length !== timeDeltas.length) {
    throw TypeError('A V8 CPU timeline requires one timeDelta per sampled node ID.');
  }
  if (samples.length > maxEvents) throw RangeError('V8 samples exceed the event limit.');
  if (!validTime(startTime) || !validTime(endTime) || endTime < startTime || !validTime(endTime - startTime)) {
    throw RangeError('Invalid V8 profile time extent.');
  }
  const stats = { nodes: nodes.length, samples: samples.length, simultaneousSamples: 0, reordered: false,
    leadingUs: 0, trailingUs: 0, longGaps: 0, longGapUs: 0, unknownRootUs: 0, idleUs: 0, attributedUs: 0 };
  const diagnostics = { input: samples.length, complete: 0, paired: 0, markers: 0, metadata: 0, malformed: 0,
    unmatchedBegin: 0, unmatchedEnd: 0, overlappingSiblings: 0, redactedFields: 0,
    ignored: { async: 0, flow: 0, counter: 0, sample: 0, metadata: 0, performance: 0, other: 0 }, v8: stats };
  const byId = new Map(), names = [];
  for (const [i, node] of nodes.entries()) {
    if (!Number.isSafeInteger(node?.id) || node.id < 0 || byId.has(node.id)) throw TypeError('Invalid or duplicate V8 node ID.');
    const label = node.callFrame?.functionName;
    if (typeof label !== 'string') throw TypeError('A V8 node needs a function name.');
    if (/[\\/]/u.test(label)) { names.push('[path]'); diagnostics.redactedFields++; }
    else names.push(label.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 512) || '(anonymous)');
    byId.set(node.id, i);
  }
  const parent = new Int32Array(nodes.length).fill(-1);
  let edges = 0;
  for (const [i, node] of nodes.entries()) {
    if (node.children === undefined) continue;
    if (!Array.isArray(node.children) || (edges += node.children.length) >= nodes.length) throw Error('Invalid V8 call tree edge count.');
    for (const id of node.children) {
      const child = byId.get(id);
      if (child === undefined || child === 0 || parent[child] !== -1) throw Error('Invalid V8 child reference or multiple parents.');
      parent[child] = i;
    }
  }
  // Unique incoming edges alone do not exclude an isolated cycle.
  let reachable = 0;
  const visit = [0];
  while (visit.length) {
    const index = visit.pop(); reachable++;
    for (const id of nodes[index].children ?? []) visit.push(byId.get(id));
  }
  if (reachable !== nodes.length) throw Error('V8 call tree contains disconnected nodes or a cycle.');

  let timestamp = startTime;
  const observations = samples.map((id, i) => {
    const index = byId.get(id), delta = timeDeltas[i];
    if (index === undefined) throw RangeError('Unknown V8 sampled node ID.');
    if (!Number.isSafeInteger(delta)) throw RangeError('Invalid V8 sampling delta.');
    timestamp += delta;
    if (!validTime(timestamp) || timestamp < startTime || timestamp > endTime) throw RangeError('V8 sample lies outside the declared profile.');
    if (delta < 0) stats.reordered = true;
    return { time: timestamp, index };
  });
  if (stats.reordered) observations.sort((a, b) => a.time - b.time);
  const intervals = [];
  for (let i = 1; i < observations.length; i++) {
    const delta = observations[i].time - observations[i - 1].time;
    if (delta === 0) stats.simultaneousSamples++;
    else intervals.push(delta);
  }
  intervals.sort((a, b) => a - b);
  // Lower median resists a single large pause when very few samples exist.
  const typical = intervals.length ? intervals[(intervals.length - 1) >> 1] : null;
  const cutoff = maxSampleGapUs ?? (typical === null ? Infinity : 4 * typical);
  stats.medianIntervalUs = typical;
  stats.gapThresholdUs = Number.isFinite(cutoff) ? cutoff : null;
  stats.leadingUs = observations.length ? observations[0].time - startTime : endTime - startTime;
  stats.trailingUs = observations.length ? endTime - observations.at(-1).time : 0;

  const lane = { id: '["0","1"]', pid: '0', tid: '1', processName: 'V8', threadName: 'CPU samples',
    name: 'V8 / CPU samples', profileType: 'sampled', valueUnit: 'microseconds', start: startTime, end: endTime,
    maxDepth: 0, events: [], markers: [] };
  const active = new Int32Array(nodes.length).fill(-1), stack = [], toOpen = [];
  const syntheticRoot = names[0] === '(root)' ? 0 : -1;
  function select(index, time) {
    toOpen.length = 0;
    while (index !== -1 && index !== syntheticRoot && active[index] < 0) {
      toOpen.push(index);
      index = parent[index];
    }
    const common = index === -1 || index === syntheticRoot ? 0 : active[index] + 1;
    while (stack.length > common) {
      const { event, cursor, frame } = stack.pop();
      active[frame] = -1;
      event.end = time;
      event.duration = time - event.start;
      if (!event.selfRanges) event.self = event.duration;
      else if (time > cursor) {
        event.selfRanges.push(cursor, time);
        event.self += time - cursor;
      }
      if (stack.length) stack.at(-1).cursor = time;
    }
    while (toOpen.length) {
      if (lane.events.length >= maxEvents) throw RangeError('Expanded V8 spans exceed the event limit.');
      const frame = toOpen.pop(), caller = stack.at(-1);
      if (caller) {
        const ranges = caller.event.selfRanges ??= [];
        if (time > caller.cursor) {
          ranges.push(caller.cursor, time);
          caller.event.self += time - caller.cursor;
        }
      }
      const event = { id: lane.events.length, name: names[frame], category: 'v8:sampled',
        start: time, end: time, duration: 0, self: 0, parentId: caller?.event.id ?? null, depth: stack.length };
      active[frame] = stack.length;
      lane.maxDepth = Math.max(lane.maxDepth, stack.length);
      stack.push({ event, cursor: time, frame });
      lane.events.push(event);
    }
  }
  for (let i = 0; i + 1 < observations.length; i++) {
    const { time, index } = observations[i];
    const duration = observations[i + 1].time - time;
    if (!duration) continue; // Last observation at this timestamp determines the next interval.
    let next = -1;
    if (duration > cutoff) { stats.longGaps++; stats.longGapUs += duration; }
    else if (index === syntheticRoot) stats.unknownRootUs += duration;
    else if (names[index] === '(idle)' && parent[index] === syntheticRoot) stats.idleUs += duration;
    else { next = index; stats.attributedUs += duration; }
    select(next, time);
  }
  if (observations.length) select(-1, observations.at(-1).time);
  diagnostics.complete = lane.events.length;
  return { format: 'v8-cpuprofile', lanes: [lane], bounds: { start: startTime, end: endTime }, diagnostics };
}
