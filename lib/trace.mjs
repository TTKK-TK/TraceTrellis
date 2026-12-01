export const EVENT_LIMIT = 200_000;

const safeTime = time => typeof time === 'number' && Number.isFinite(time) && Math.abs(time) <= Number.MAX_SAFE_INTEGER;
const orderText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function text(value, fallback, diagnostics) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  if (/[\\/]/u.test(value)) { diagnostics.redactedFields++; return '[path]'; }
  return value.trim().replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 512);
}

function category(value, diagnostics) {
  const name = text(value, 'uncategorized', diagnostics);
  return [...new Set(name.split(',').map(s => s.trim()).filter(Boolean))].sort().join(',') || 'uncategorized';
}

function kindOfIgnored(phase) {
  if (['b', 'e', 'n', 'S', 'T', 'p', 'F'].includes(phase)) return 'async';
  if (['s', 't', 'f'].includes(phase)) return 'flow';
  if (phase === 'C') return 'counter';
  if (['P', 'v', 'V'].includes(phase)) return 'sample';
  return 'other';
}

function hierarchy(lane, diagnostics) {
  const events = lane.events;
  // Equal starts put enclosing intervals first. For equal spans, input order
  // provides a deterministic parent (including nested same-timestamp B/E).
  events.sort((a, b) => a.start - b.start || b.end - a.end || a.id - b.id);
  lane.markers.sort((a, b) => a.time - b.time || a.id - b.id);
  lane.maxDepth = 0;
  if (!events.length) return;
  let base = 1;
  while (base < events.length) base *= 2;
  const tree = new Float64Array(base * 2).fill(-Infinity);
  const children = new Map();
  const roots = [];
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    // A max-end segment tree finds the most recent enclosing interval even
    // when some still-active siblings cross. Zero-length spans cannot enclose.
    const fits = end => event.duration === 0 ? end > event.start : end >= event.end;
    if (fits(tree[1])) {
      let node = 1;
      while (node < base) node = fits(tree[node * 2 + 1]) ? node * 2 + 1 : node * 2;
      const parentIndex = node - base;
      const parent = events[parentIndex];
      event.parentId = parent.id;
      event.depth = parent.depth + 1;
      if (!children.has(parentIndex)) children.set(parentIndex, []);
      children.get(parentIndex).push(event);
    } else {
      roots.push(event);
    }
    lane.maxDepth = Math.max(lane.maxDepth, event.depth);
    if (event.duration > 0) {
      for (let node = base + i; node >= 1 && tree[node] < event.end; node = Math.floor(node / 2)) tree[node] = event.end;
    }
  }

  function uncovered(start, end, nested) {
    const segments = [];
    let cursor = start;
    for (const child of nested) {
      if (child.duration === 0) continue;
      if (child.start < cursor) diagnostics.overlappingSiblings++;
      if (child.start > cursor) segments.push(cursor, child.start);
      cursor = Math.max(cursor, child.end);
    }
    if (cursor < end) segments.push(cursor, end);
    return segments;
  }
  for (const [i, nested] of children) {
    const parent = events[i];
    parent.selfRanges = uncovered(parent.start, parent.end, nested);
    parent.self = 0;
    for (let j = 0; j < parent.selfRanges.length; j += 2) parent.self += parent.selfRanges[j + 1] - parent.selfRanges[j];
  }
  // Root siblings have no parent whose self ranges need constructing.
  let lastEnd = -Infinity;
  for (const root of roots) {
    if (!root.duration) continue;
    if (root.start < lastEnd) diagnostics.overlappingSiblings++;
    lastEnd = Math.max(lastEnd, root.end);
  }
}

/**
 * Parse Chrome Trace Events or Performance Timeline entries. All returned times
 * are microseconds. The result is plain structured-cloneable data, with no args.
 */
export function parseTrace(input, { maxEvents = EVENT_LIMIT } = {}) {
  const records = Array.isArray(input) ? input : input?.traceEvents ?? input?.entries;
  if (!Array.isArray(records)) throw new TypeError('Expected a traceEvents array, an entries array, or a raw event array.');
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 0 || maxEvents > EVENT_LIMIT) throw new RangeError('Invalid event limit.');
  if (records.length > maxEvents) throw new RangeError('This trace exceeds the limit of ' + maxEvents + ' input records.');
  const diagnostics = {
    input: records.length, complete: 0, paired: 0, markers: 0, metadata: 0,
    malformed: 0, unmatchedBegin: 0, unmatchedEnd: 0, overlappingSiblings: 0, redactedFields: 0,
    ignored: { async: 0, flow: 0, counter: 0, sample: 0, metadata: 0, performance: 0, other: 0 },
  };
  const processes = new Map(), threads = new Map(), lanes = new Map(), pending = new Map();
  const privateIds = new Map();
  let first = Infinity, last = -Infinity;
  function identifier(value) {
    if (value === undefined || value === null) return '0';
    if (typeof value !== 'string' && typeof value !== 'number') return 'unknown';
    const raw = String(value);
    // Reserve @ for our aliases. Escaping normal @ identifiers prevents a
    // literal user ID from colliding with a redacted path or oversized ID.
    if (raw.length <= 128 && !/[\\/\u0000-\u001f\u007f]/u.test(raw)) return raw.startsWith('@') ? '@' + raw : raw;
    if (!privateIds.has(raw)) privateIds.set(raw, '@private:' + (privateIds.size + 1));
    diagnostics.redactedFields++;
    return privateIds.get(raw);
  }
  function laneFor(pid, tid, id) {
    if (!lanes.has(id)) lanes.set(id, { id, pid, tid, events: [], markers: [] });
    return lanes.get(id);
  }
  function span(lane, id, name, cat, start, end) {
    lane.events.push({ id, name, category: cat, start, end, duration: end - start, self: end - start, parentId: null, depth: 0 });
    first = Math.min(first, start); last = Math.max(last, end);
  }
  function marker(lane, id, name, cat, time) {
    lane.markers.push({ id, name, category: cat, time });
    first = Math.min(first, time); last = Math.max(last, time); diagnostics.markers++;
  }
  for (let id = 0; id < records.length; id++) {
    const r = records[id];
    if (!r || typeof r !== 'object' || Array.isArray(r)) { diagnostics.malformed++; continue; }
    const pid = identifier(r.pid), tid = identifier(r.tid);
    const key = JSON.stringify([pid, tid]);
    if (r.ph === undefined && typeof r.entryType === 'string') {
      if (r.entryType !== 'mark' && r.entryType !== 'measure') { diagnostics.ignored.performance++; continue; }
      const start = typeof r.startTime === 'number' ? r.startTime * 1000 : NaN;
      const duration = typeof r.duration === 'number' ? r.duration * 1000 : NaN;
      if (!safeTime(start) || (r.entryType === 'measure' && (!safeTime(duration) || duration < 0 || !safeTime(start + duration)))) {
        diagnostics.malformed++; continue;
      }
      const lane = laneFor(pid, tid, key), name = text(r.name, '(unnamed)', diagnostics);
      if (r.entryType === 'mark') marker(lane, id, name, 'performance', start);
      else { span(lane, id, name, 'performance', start, start + duration); diagnostics.complete++; }
      continue;
    }
    const phase = r.ph;
    if (typeof phase !== 'string') { diagnostics.malformed++; continue; }
    if (phase === 'M') {
      if (r.name !== 'process_name' && r.name !== 'thread_name') { diagnostics.ignored.metadata++; continue; }
      if (typeof r.args?.name !== 'string') { diagnostics.malformed++; continue; }
      const value = text(r.args.name, '(unnamed)', diagnostics);
      if (r.name === 'process_name') processes.set(pid, value);
      else threads.set(key, value);
      diagnostics.metadata++; continue;
    }
    if (!['X', 'B', 'E', 'i', 'I', 'R'].includes(phase)) { diagnostics.ignored[kindOfIgnored(phase)]++; continue; }
    if (!safeTime(r.ts) || (phase === 'X' && (!safeTime(r.dur) || r.dur < 0 || !safeTime(r.ts + r.dur)))) {
      diagnostics.malformed++; continue;
    }
    const lane = laneFor(pid, tid, key);
    if (phase === 'E') {
      if (!pending.has(key)) pending.set(key, []);
      pending.get(key).push({ id, phase, time: r.ts }); continue;
    }
    const name = text(r.name, '(unnamed)', diagnostics), cat = category(r.cat, diagnostics);
    if (phase === 'X') { span(lane, id, name, cat, r.ts, r.ts + r.dur); diagnostics.complete++; }
    else if (phase === 'B') {
      if (!pending.has(key)) pending.set(key, []);
      pending.get(key).push({ id, phase, name, category: cat, time: r.ts });
    } else marker(lane, id, name, cat, r.ts);
  }
  for (const [key, entries] of pending) {
    entries.sort((a, b) => a.time - b.time || a.id - b.id);
    const stack = [];
    for (const entry of entries) {
      if (entry.phase === 'B') stack.push(entry);
      else if (!stack.length) diagnostics.unmatchedEnd++;
      else {
        const begin = stack.pop();
        if (!safeTime(entry.time - begin.time)) { diagnostics.malformed++; continue; }
        span(lanes.get(key), begin.id, begin.name, begin.category, begin.time, entry.time);
        diagnostics.paired++;
      }
    }
    diagnostics.unmatchedBegin += stack.length;
  }
  const output = [...lanes.values()].filter(lane => lane.events.length || lane.markers.length);
  output.sort((a, b) => orderText(a.pid, b.pid) || orderText(a.tid, b.tid));
  for (const lane of output) {
    lane.processName = processes.get(lane.pid) ?? 'Process ' + lane.pid;
    lane.threadName = threads.get(lane.id) ?? 'Thread ' + lane.tid;
    lane.name = lane.processName + ' / ' + lane.threadName;
    hierarchy(lane, diagnostics);
  }
  return { lanes: output, bounds: { start: first === Infinity ? 0 : first, end: last === -Infinity ? 0 : last }, diagnostics };
}

/** Aggregate clipped event durations. Lane busy time is a union per thread, summed over selected lanes. */
export function aggregateTrace(trace, { laneIds, start, end, includeP95 = true } = {}) {
  if (!trace || !Array.isArray(trace.lanes) || !trace.bounds) throw new TypeError('Expected a parsed trace.');
  if (laneIds !== undefined && !Array.isArray(laneIds)) throw new TypeError('laneIds must be an array.');
  if ((start !== undefined && !safeTime(start)) || (end !== undefined && !safeTime(end)) ||
      (start !== undefined && end !== undefined && start > end)) throw new RangeError('Invalid time window.');
  const clamp = time => Math.min(trace.bounds.end, Math.max(trace.bounds.start, time));
  const lo = clamp(start ?? trace.bounds.start), hi = clamp(end ?? trace.bounds.end);
  const selected = laneIds === undefined ? null : new Set(laneIds);
  const groups = new Map();
  let busy = 0, total = 0, self = 0, calls = 0, laneCount = 0;
  for (const lane of trace.lanes) {
    if (selected && !selected.has(lane.id)) continue;
    laneCount++;
    let lastEnd = lo;
    for (const event of lane.events) {
      const left = Math.max(lo, event.start), right = Math.min(hi, event.end);
      const point = event.duration === 0 && (start === undefined || start <= event.start) &&
        (end === undefined || event.start < end);
      if (right <= left && !point) continue;
      const inclusive = Math.max(0, right - left);
      let exclusive = inclusive;
      if (event.selfRanges) {
        exclusive = 0;
        for (let k = 0; k < event.selfRanges.length; k += 2) {
          exclusive += Math.max(0, Math.min(right, event.selfRanges[k + 1]) - Math.max(left, event.selfRanges[k]));
        }
      }
      if (inclusive > 0) { busy += Math.max(0, right - Math.max(left, lastEnd)); lastEnd = Math.max(lastEnd, right); }
      const key = JSON.stringify([event.category, event.name]);
      if (!groups.has(key)) groups.set(key, { name: event.name, category: event.category, calls: 0, total: 0, self: 0, values: [] });
      const group = groups.get(key);
      group.calls++; group.total += inclusive; group.self += exclusive;
      if (includeP95) group.values.push(inclusive);
      total += inclusive; self += exclusive; calls++;
    }
  }
  const rows = [...groups.values()].map(({ values, ...row }) => {
    if (includeP95) values.sort((a, b) => a - b);
    return { ...row, p95: includeP95 ? values[Math.ceil(values.length * 0.95) - 1] : null };
  });
  rows.sort((a, b) => b.self - a.self || b.total - a.total || orderText(a.category, b.category) || orderText(a.name, b.name));
  return { rows, start: lo, end: hi, calls, busy, total, self, laneCount };
}
