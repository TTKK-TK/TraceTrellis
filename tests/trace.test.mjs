import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { aggregateTrace, EVENT_LIMIT, parseTrace } from '../lib/trace.mjs';

const X = (name, ts, dur, other = {}) => ({ ph: 'X', name, ts, dur, cat: 'work', pid: 1, tid: 2, ...other });
const meta = (name, value, pid = 1, tid = 2) => ({ ph: 'M', name, pid, tid, args: { name: value } });

test('complete and paired spans share a deterministic hierarchy independent of record timestamp order', () => {
  const parsed = parseTrace({ traceEvents: [
    { ph: 'E', ts: 18, pid: 1, tid: 2 }, X('nested X', 12, 4),
    { ph: 'B', name: 'outer', cat: 'b, a,a', ts: 10, pid: 1, tid: 2 },
    meta('thread_name', 'Renderer'), meta('process_name', 'App'),
    { ph: 'i', name: 'click', ts: 14, pid: 1, tid: 2 },
  ] });
  const [lane] = parsed.lanes;
  assert.equal(lane.id, '["1","2"]');
  assert.equal(lane.name, 'App / Renderer');
  assert.equal(lane.maxDepth, 1);
  assert.deepEqual(parsed.bounds, { start: 10, end: 18 });
  assert.deepEqual(lane.events.map(e => [e.name, e.start, e.end, e.self, e.parentId]), [
    ['outer', 10, 18, 4, null], ['nested X', 12, 16, 4, 2],
  ]);
  assert.equal(lane.events[0].category, 'a,b');
  assert.deepEqual(lane.markers.map(m => [m.name, m.time]), [['click', 14]]);
  assert.equal(parsed.diagnostics.paired, 1);
  assert.equal(parsed.diagnostics.complete, 1);
  assert.equal(parsed.diagnostics.metadata, 2);
  assert.equal(parsed.diagnostics.markers, 1);
});

test('blocked, unmatched and unsupported phases are diagnosed individually', () => {
  const batch = [null, { name: 'bad' }, X('invalid', 2, -1), X('invalid', Infinity, 2), X('invalid', 0, '5'),
    { ph: 'B', name: 'open', ts: 1, pid: 1, tid: 1 }, { ph: 'E', ts: 2, pid: 1, tid: 8 },
    { ph: 'M', name: 'process_labels' }, { ph: 'M', name: 'process_name', args: {} },
    { ph: 'b' }, { ph: 'e' }, { ph: 's' }, { ph: 'C' }, { ph: 'P' }, { ph: 'unknown' },
    { entryType: 'resource', name: 'url', startTime: 0, duration: 2 },
  ];
  const { lanes, bounds, diagnostics: d } = parseTrace(batch);
  assert.deepEqual(lanes, []); assert.deepEqual(bounds, { start: 0, end: 0 });
  assert.equal(d.malformed, 6); assert.equal(d.unmatchedBegin, 1); assert.equal(d.unmatchedEnd, 1);
  assert.deepEqual(d.ignored, { async: 2, flow: 1, counter: 1, sample: 1, metadata: 1, performance: 1, other: 1 });
  assert.equal(d.input, batch.length);
  assert.throws(() => parseTrace({ traceEvents: {} }), TypeError);
  assert.throws(() => parseTrace([{}], { maxEvents: 0 }), RangeError);
  assert.throws(() => parseTrace([], { maxEvents: EVENT_LIMIT + 1 }), RangeError);
});

test('self subtracts the union of crossing children exactly once; lane busy is a union', () => {
  const trace = parseTrace([X('p', 0, 10), X('a', 1, 6), X('b', 4, 5)]);
  const [p, a, b] = trace.lanes[0].events;
  assert.deepEqual([p.self, a.self, b.self], [2, 6, 5]);
  assert.deepEqual(p.selfRanges, [0, 1, 9, 10]);
  assert.deepEqual([a.parentId, b.parentId], [p.id, p.id]);
  assert.equal(trace.diagnostics.overlappingSiblings, 1);
  const view = aggregateTrace(structuredClone(trace), { start: 2, end: 8 });
  assert.deepEqual([view.busy, view.total, view.self], [6, 15, 9]);
  assert.equal(view.rows.find(row => row.name === 'p').self, 0);
});

test('finds the enclosing parent across crossing active ends; coincident edges are half-open', () => {
  const batch = [X('outer', 0, 12), X('A', 1, 5), X('B', 3, 5), X('child', 4, 1), X('later', 7, 0.5),
    X('at B end', 8, 0), X('after', 12, 1)];
  const trace = parseTrace(batch);
  const names = new Map(trace.lanes[0].events.map(e => [e.id, e.name]));
  const parents = Object.fromEntries(trace.lanes[0].events.map(e => [e.name, names.get(e.parentId) ?? null]));
  assert.deepEqual(parents, { outer: null, A: 'outer', B: 'outer', child: 'B', later: 'B', 'at B end': 'outer', after: null });
});

test('window clipping preserves exclusive time and thread filtering keeps parallel work distinct', () => {
  const trace = parseTrace([
    X('outer', -4, 12), X('child', 0, 4),
    X('outer', 1, 4, { tid: 9 }), X('zero', 8, 0),
  ]);
  const full = aggregateTrace(trace);
  assert.deepEqual([full.calls, full.total, full.self, full.busy], [4, 20, 16, 16]);
  const main = trace.lanes.find(l => l.tid === '2');
  const clipped = aggregateTrace(trace, { laneIds: [main.id], start: -2, end: 2 });
  assert.deepEqual(clipped.rows.map(r => [r.name, r.total, r.self]), [['outer', 4, 2], ['child', 2, 2]]);
  assert.deepEqual([clipped.calls, clipped.busy, clipped.self, clipped.laneCount], [2, 4, 4, 1]);
  assert.equal(aggregateTrace(trace, { start: 3, end: 3 }).calls, 0);
  assert.equal(aggregateTrace(trace, { laneIds: [] }).calls, 0);
  assert.equal(aggregateTrace(trace, { start: 100 }).calls, 0);
  assert.equal(aggregateTrace(trace, { start: 8 }).calls, 1);
  assert.equal(aggregateTrace(trace, { start: 8, end: 9 }).calls, 1);
  assert.equal(aggregateTrace(trace, { start: 8, end: 8 }).calls, 0);
  assert.throws(() => aggregateTrace(trace, { start: 3, end: 1 }), RangeError);
  assert.throws(() => aggregateTrace(trace, { laneIds: 'one' }), TypeError);
});

test('same-time nested B/E records close in stack order and do not cross threads', () => {
  const lane = (ph, name, ts, tid) => ({ ph, name, ts, tid, pid: 1 });
  const batch = [lane('B', 'left', 0, 1), lane('B', 'right', 0, 1), lane('B', 'side', -0.5, 2),
    lane('E', '', 1.25, 2), lane('E', '', 4, 1), lane('E', '', 4, 1)];
  const trace = parseTrace(batch), [a, b] = trace.lanes;
  assert.deepEqual(a.events.map(e => [e.name, e.self, e.depth]), [['left', 0, 0], ['right', 4, 1]]);
  assert.equal(b.events[0].self, 1.75);
  assert.equal(trace.diagnostics.paired, 3);
  assert.equal(aggregateTrace(trace).self, 5.75);
});

test('p95 is nearest-rank on the clipped per-call durations and can be disabled', () => {
  const trace = parseTrace(Array.from({ length: 20 }, (_, i) => X('call', i * 30, i + 1)));
  assert.equal(aggregateTrace(trace).rows[0].p95, 19);
  assert.equal(aggregateTrace(trace, { start: 29, end: 32 }).rows[0].p95, 2);
  assert.equal(aggregateTrace(trace, { includeP95: false }).rows[0].p95, null);
});

test('emit no args, detail, top-level metadata or slash-bearing names and IDs', () => {
  const secret = 'PRIVATE-SECRET';
  const trace = parseTrace({ secret, traceEvents: [
    { ...X('C:\\some folder\\' + secret, 0, 10), args: { path: secret, password: secret }, pid: '/' + secret },
    { ...X('safe-label', 1, 2), cat: 'project/' + secret, args: { url: 'https://' + secret }, pid: '@private:1' },
    meta('process_name', '/Users/name/' + secret, '/' + secret),
    meta('thread_name', 'apparently-safe', '/' + secret),
    { entryType: 'mark', name: 'hi', startTime: 1, detail: { secret } },
  ] });
  assert.ok(!JSON.stringify(trace).includes(secret));
  assert.ok(!JSON.stringify(trace).includes('"args"'));
  assert.equal(trace.lanes.length, 3);
  assert.ok(trace.diagnostics.redactedFields >= 3);
});

test('actual Node performance entries convert milliseconds to microseconds and keep named marks', () => {
  const name = 'trace-trellis-test';
  try {
    const mark = performance.mark(name, { startTime: 0.125, detail: { secret: 1 } });
    const measure = performance.measure(name, { start: 0.25, duration: 1.5 });
    const trace = parseTrace({ entries: [measure.toJSON(), mark.toJSON()] });
    assert.deepEqual(trace.bounds, { start: 125, end: 1750 });
    assert.equal(trace.lanes[0].markers[0].time, 125);
    assert.equal(trace.lanes[0].events[0].duration, 1500);
    assert.equal(aggregateTrace(trace).self, 1500);
  } finally {
    performance.clearMarks(name); performance.clearMeasures(name);
  }
});

test('ingests a real trace emitted by the running Node binary', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'tracetrellis-test-'));
  try {
    const run = spawnSync(process.execPath, ['--trace-event-categories=node.environment,node.perf',
      '--trace-event-file-pattern=events.json', '-e', 'setTimeout(() => {}, 8)'], { cwd: tmp, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr || String(run.error));
    const trace = parseTrace(JSON.parse(await readFile(join(tmp, 'events.json'), 'utf8')));
    assert.ok(trace.lanes.length > 0 && trace.diagnostics.metadata > 0);
    assert.ok(trace.diagnostics.complete + trace.diagnostics.paired > 0);
    const totals = aggregateTrace(trace);
    assert.ok(totals.busy > 0 && totals.self <= totals.total);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

test('twenty thousand nested intervals finish iteratively and conserve covered time', () => {
  const n = 20_000;
  const rows = Array.from({ length: n }, (_, i) => X('level', i, (n - i) * 2));
  const trace = parseTrace(rows), metrics = aggregateTrace(trace);
  assert.equal(trace.lanes[0].maxDepth, n - 1);
  assert.equal(trace.diagnostics.overlappingSiblings, 0);
  assert.equal(metrics.busy, n * 2);
  assert.equal(metrics.self, metrics.busy);
  assert.equal(metrics.total, n * (n + 1));
  assert.equal(metrics.calls, n);
});

test('random crossing intervals agree with a direct containment search and unit-time coverage oracle', () => {
  let seed = 9217;
  const rand = n => { seed = (1664525 * seed + 1013904223) >>> 0; return seed % n; };
  for (let run = 0; run < 30; run++) {
    const raw = Array.from({ length: 30 }, (_, i) => X('span ' + i, rand(21), 1 + rand(10)));
    const trace = parseTrace(raw);
    const events = trace.lanes[0].events;
    const order = raw.map((r, id) => ({ id, lo: r.ts, hi: r.ts + r.dur }))
      .sort((a, b) => a.lo - b.lo || b.hi - a.hi || a.id - b.id);
    const parents = order.map((span, i) =>
      order.slice(0, i).reverse().find(prev => prev.lo <= span.lo && prev.hi >= span.hi)?.id ?? null);
    const view = aggregateTrace(trace, { start: 3, end: 20 });
    const rows = new Map(view.rows.map(r => [r.name, r]));
    let busy = 0;
    for (let t = 3; t < 20; t++) if (order.some(s => s.lo <= t && t < s.hi)) busy++;
    assert.equal(view.busy, busy);
    for (let i = 0; i < order.length; i++) {
      const s = order[i];
      const children = order.filter((_, j) => parents[j] === s.id);
      let self = 0, clipped = 0;
      for (let t = s.lo; t < s.hi; t++) {
        if (!children.some(c => c.lo <= t && t < c.hi)) { self++; if (t >= 3 && t < 20) clipped++; }
      }
      assert.equal(events[i].parentId, parents[i]);
      assert.equal(events[i].self, self);
      assert.equal(rows.get('span ' + s.id)?.self ?? 0, clipped);
    }
  }
});
