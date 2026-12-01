// Two Chrome metadata records fit alongside this many data events in the reader.
export const MAX_RECORDED_EVENTS = 199_998;
const emptyHandle = Object.freeze({ end: () => false });

function label(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(field + ' must be a nonempty string.');
  if (/[\\/]/u.test(value)) return '[path]';
  return value.trim().replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, 256);
}

function id(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(field + ' must be a nonnegative safe integer.');
  return value;
}

/**
 * Instrument elapsed wall time. clock() returns milliseconds; Chrome output
 * uses integer microseconds from creation, or from the most recent reset().
 * Slots for open spans are reserved up front so abandoned handles stay bounded.
 */
export function createRecorder({
  processName = 'Application', threadName = 'Main', pid = 1, tid = 1,
  clock = () => globalThis.performance.now(), maxEvents = 10_000,
} = {}) {
  const process = label(processName, 'processName'), thread = label(threadName, 'threadName');
  id(pid, 'pid'); id(tid, 'tid');
  if (typeof clock !== 'function') throw new TypeError('clock must be a function returning milliseconds.');
  if (!Number.isInteger(maxEvents) || maxEvents < 0 || maxEvents > MAX_RECORDED_EVENTS) {
    throw new RangeError('maxEvents must be an integer between 0 and ' + MAX_RECORDED_EVENTS + '.');
  }
  const active = new Map();
  let readingClock = false;
  let events = [], dropped = 0, clockErrors = 0, clockAdjustments = 0;
  let origin = readClock(), last = -1;

  function readClock() {
    if (readingClock) throw new Error('clock cannot recursively read the recorder clock.');
    readingClock = true;
    try {
      const now = clock();
      if (typeof now !== 'number' || !Number.isFinite(now)) throw new RangeError('clock must return finite milliseconds.');
      return now;
    } finally { readingClock = false; }
  }
  function tick() {
    let us;
    try {
      us = Math.round((readClock() - origin) * 1000);
    } catch {
      clockErrors++;
      return null;
    }
    if (!Number.isSafeInteger(us) || last === Number.MAX_SAFE_INTEGER) {
      clockErrors++;
      return null;
    }
    if (us <= last) {
      us = last + 1; clockAdjustments++;
    }
    last = us;
    return us;
  }
  function eventStart(name, cat) {
    const title = label(name, 'name'), category = label(cat, 'category');
    if (events.length + active.size >= maxEvents) { dropped++; return null; }
    const ts = tick();
    if (ts === null) { dropped++; return null; }
    return { name: title, cat: category, ts, pid, tid };
  }
  function end(handle) {
    const start = active.get(handle);
    if (!start) return false;
    active.delete(handle);
    const finish = tick();
    if (finish === null) { dropped++; return false; }
    events.push({ ...start, ph: 'X', dur: finish - start.ts });
    return true;
  }
  function begin(name, { category = 'app' } = {}) {
    const start = eventStart(name, category);
    if (!start) return emptyHandle;
    const handle = Object.freeze({ end: () => end(handle) });
    active.set(handle, start);
    return handle;
  }
  function instant(name, { category = 'app' } = {}) {
    const point = eventStart(name, category);
    if (!point) return false;
    events.push({ ...point, ph: 'i', s: 't' });
    return true;
  }
  function measure(name, fn, options) {
    if (typeof fn !== 'function') throw new TypeError('measure requires a function.');
    const handle = begin(name, options);
    if (handle === emptyHandle) return fn();
    let result, then;
    try { result = fn(); }
    catch (error) { end(handle); throw error; }
    try {
      if (result !== null && (typeof result === 'object' || typeof result === 'function')) then = result.then;
    } catch (error) {
      // Match normal promise assimilation on a thenable with a throwing getter.
      end(handle); return Promise.reject(error);
    }
    if (typeof then !== 'function') { end(handle); return result; }
    // Read a foreign thenable's getter once and call it with its original receiver.
    // Native promise resolution handles nested thenables and multiple settlements.
    const settled = new Promise((resolve, reject) => {
      queueMicrotask(() => {
        try { Reflect.apply(then, result, [resolve, reject]); }
        catch (error) { reject(error); }
      });
    });
    return settled.then(
      value => { end(handle); return value; },
      error => { end(handle); throw error; },
    );
  }
  function clear() {
    if (readingClock) throw new Error('clock cannot clear its own recorder.');
    events = []; active.clear();
    dropped = 0; clockErrors = 0; clockAdjustments = 0;
  }
  function reset() {
    // A reset with an unusable clock leaves the previous recording intact.
    const nextOrigin = readClock();
    clear(); origin = nextOrigin; last = -1;
  }
  function diagnostics() {
    return { capacity: maxEvents, recorded: events.length, open: active.size, dropped, clockErrors, clockAdjustments };
  }
  function snapshot() {
    const spans = events.map(event => ({ ...event })).sort((a, b) => a.ts - b.ts);
    return {
      displayTimeUnit: 'ms',
      traceEvents: [
        { ph: 'M', name: 'process_name', pid, tid: 0, ts: 0, args: { name: process } },
        { ph: 'M', name: 'thread_name', pid, tid, ts: 0, args: { name: thread } },
        ...spans,
      ],
      recorder: diagnostics(),
    };
  }
  return Object.freeze({ begin, end, instant, measure, clear, reset, snapshot, get diagnostics() { return diagnostics(); } });
}
