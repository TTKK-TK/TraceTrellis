import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTrace } from '../lib/trace.mjs';
import { compareTraces } from '../lib/compare.mjs';

const X = (name, ts, dur, cat = 'render', tid = 1) => ({ ph: 'X', name, ts, dur, cat, pid: 1, tid });

test('group by category and name independent of PID/TID; sign is candidate minus baseline', () => {
  const a = parseTrace([X('paint', 0, 4), X('paint', 10, 6), X('upload', 20, 1, 'net')]);
  const b = parseTrace([X('paint', 0, 15, 'render', 9), X('paint', 18, 2, 'new'), X('wait', 22, 4)]);
  const diff = compareTraces(a, b), paint = diff.rows.find(r => r.name === 'paint' && r.category === 'render');
  assert.deepEqual(paint.baseline, { calls: 2, total: 10, self: 10, p95: 6 });
  assert.deepEqual(paint.candidate, { calls: 1, total: 15, self: 15, p95: 15 });
  assert.deepEqual(paint.delta, { calls: -1, total: 5, self: 5, p95: 9 });
  assert.equal(paint.selfChangePercent, 50);
  assert.equal(diff.rows.find(r => r.name === 'wait').selfChangePercent, null);
  assert.equal(diff.rows.find(r => r.name === 'upload').selfChangePercent, -100);
  assert.equal(diff.rows.find(r => r.category === 'new').baseline.p95, null);
  assert.deepEqual(diff.rows.map(r => Math.abs(r.delta.self)), [5, 4, 2, 1]);
});

test('baseline and candidate filters use their own time origins and selected lanes', () => {
  const a = parseTrace([X('work', 100, 10), X('hidden', 100, 6, 'render', 2)]);
  const b = parseTrace([X('work', 5, 12, 'render', 9)]);
  const diff = compareTraces(a, b, {
    baseline: { laneIds: [a.lanes[0].id], start: 101, end: 106, includeP95: false },
    candidate: { start: 6, end: 13 },
  });
  assert.equal(diff.rows.length, 1);
  assert.deepEqual(diff.rows[0].delta, { calls: 0, total: 2, self: 2, p95: null });
  assert.equal(diff.rows[0].selfChangePercent, 40);
  assert.equal(diff.baseline.busy, 5); assert.equal(diff.candidate.busy, 7);
});

test('unchanged traces yield zero differences; empty windows keep missing p95 null', () => {
  const trace = parseTrace([X('outer', 0, 10), X('inner', 1, 4)]);
  const same = compareTraces(trace, structuredClone(trace));
  for (const row of same.rows) assert.deepEqual(row.delta, { calls: 0, total: 0, self: 0, p95: 0 });
  const empty = compareTraces(parseTrace([]), parseTrace([]));
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.baseline.calls, 0); assert.equal(empty.candidate.busy, 0);
});
