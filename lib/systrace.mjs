import { EVENT_LIMIT, parseTrace } from './trace.mjs';

// comm is discarded. The optional parenthesized TGID, CPU and scheduling flags
// appear between the emitting TID and the decimal-seconds timestamp.
const linePattern = /^.{0,256}?-(\d{1,10})\s+(?:\(\s*(\d{1,10}|-+)\s*\)\s*)?\[\d{1,4}\]\s+(?:[\w.#+!-]{1,16}\s+)?(\d{1,11})(?:\.(\d{1,9}))?:\s+([\w:.-]{1,128}):\s*(.*)$/u;
const markerKinds = new Set(['tracing_mark_write', 'trace_marker', 'print']);
const textLimit = 96 * 1024 * 1024;
const lineLimit = 64 * 1024;
export function looksLikeSystrace(value) {
  if (typeof value !== 'string') return false;
  const prefix = value.slice(0, lineLimit);
  if (/^\s*<(?:!|\/?(?:html|head|body|script)\b|\?xml\b)/iu.test(prefix)) return false;
  return /^(?:# tracer:|TRACE:)\s*/mu.test(prefix) || prefix.split('\n').some(line => linePattern.test(line.trim()));
}

/** Read text ftrace rows carrying synchronous Android userspace annotations. */
export function parseSystrace(text, { maxEvents = EVENT_LIMIT } = {}) {
  if (typeof text !== 'string' || text.length > textLimit) throw RangeError('Expected up to 96 MiB of ftrace text.');
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 0 || maxEvents > EVENT_LIMIT) throw RangeError('Invalid event limit.');
  const counts = { lines: 0, dataRows: 0, kernelRows: 0, unsupportedMarkers: 0, counters: 0, instants: 0,
    asyncMarkers: 0, malformedRows: 0, lossRecords: 0, lostBegins: 0, unmatchedBegin: 0, unmatchedEnd: 0 };
  const records = [], batch = [];
  let inputOrder = 0;
  function finishBatch(lost = false) {
    // Preserve input order for equal timestamps, including zero-length nested work.
    batch.sort((a,b) => a.ts - b.ts || a.order - b.order);
    const stacks = new Map();
    for (const row of batch) {
      const { phase, tid, pid, ts, name, order } = row;
      if (phase === 'B') {
        let stack = stacks.get(tid);
        if (!stack) stacks.set(tid, stack = []);
        // A TID can be reused by a different process; discard that old open context.
        if (stack.length && stack.at(-1).pid !== pid) {
          counts.unmatchedBegin += stack.length; stack.length = 0;
        }
        stack.push(row);
      } else if (phase === 'E') {
        const stack = stacks.get(tid), top = stack?.at(-1);
        if (!top || pid !== null && pid !== top.pid) { counts.unmatchedEnd++; continue; }
        stack.pop();
        records.push({ ph: 'X', cat: 'atrace', pid: top.pid, tid, name: top.name, ts: top.ts, dur: ts - top.ts, order: top.order });
      } else {
        records.push({ ph: 'i', cat: phase === 'C' ? 'atrace:counter' : 'atrace', pid, tid, name, ts, order });
      }
    }
    for (const stack of stacks.values()) {
      counts.unmatchedBegin += stack.length;
      if (lost) counts.lostBegins += stack.length;
    }
    batch.length = 0;
  }
  for (let offset = 0; offset < text.length;) {
    let next = text.indexOf('\n', offset);
    if (next === -1) next = text.length;
    if (next - offset > lineLimit) throw RangeError('A ftrace line exceeds 64 KiB.');
    if (++counts.lines > 1_000_000) throw RangeError('Too many ftrace text lines.');
    const line = text.slice(offset, next).trim(); offset = next + 1;
    if (!line || line.startsWith('#') || line === 'TRACE:' || line === 'capturing trace... done') continue;
    if (++counts.dataRows > maxEvents) throw RangeError('Ftrace data rows exceed the event limit.');
    if (/^CPU:\s*\d+\s+\[LOST\s+\d+\s+EVENTS?\]/iu.test(line)) {
      counts.lossRecords++; finishBatch(true); continue;
    }
    const match = linePattern.exec(line);
    if (!match) { counts.malformedRows++; continue; }
    const [, tid, headerPid, seconds, fraction, kind, payload] = match;
    if (!markerKinds.has(kind)) { counts.kernelRows++; continue; }
    const ts = Number(seconds) * 1_000_000 + Number((fraction || '').padEnd(9,'0')) / 1000;
    if (!Number.isFinite(ts) || ts > Number.MAX_SAFE_INTEGER) { counts.malformedRows++; continue; }
    const phase = payload[0];
    if (!['B','E','I','C'].includes(phase) || payload.length > 1 && payload[1] !== '|') {
      if (/^[SF]\|/u.test(payload)) counts.asyncMarkers++; else counts.unsupportedMarkers++;
      continue;
    }
    const order = inputOrder++;
    if (phase === 'E') {
      const end = /^E(?:\|(\d{1,10})?)?$/u.exec(payload);
      if (!end) { counts.malformedRows++; continue; }
      batch.push({phase, tid, pid: end[1] ?? (headerPid && !headerPid.startsWith('-') ? headerPid : null), ts, order});
      continue;
    }
    const named = /^[BIC]\|(\d{1,10})\|(.+)$/u.exec(payload);
    if (!named) { counts.malformedRows++; continue; }
    const pid = named[1];
    let name = named[2];
    if (phase === 'C') {
      const delimiter = name.lastIndexOf('|'), value = name.slice(delimiter + 1);
      if (delimiter <= 0 || !/^[+-]?\d{1,20}$/u.test(value)) { counts.malformedRows++; continue; }
      name = name.slice(0, delimiter) + ' = ' + value;
      counts.counters++;
    } else if (phase === 'I') counts.instants++;
    batch.push({phase, tid, pid, ts, name, order});
  }
  finishBatch();
  records.sort((a,b) => a.order - b.order);
  const trace = parseTrace(records, {maxEvents});
  const d = trace.diagnostics;
  d.input = counts.dataRows;
  d.paired = d.complete; d.complete = 0;
  d.unmatchedBegin = counts.unmatchedBegin; d.unmatchedEnd = counts.unmatchedEnd;
  d.malformed = counts.malformedRows;
  d.ignored.async = counts.asyncMarkers; d.ignored.other = counts.kernelRows + counts.unsupportedMarkers;
  d.systrace = counts; trace.format = 'systrace-text';
  return trace;
}
