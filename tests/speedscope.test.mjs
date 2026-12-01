import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTraces } from '../lib/compare.mjs';
import { parseRecording } from '../lib/formats.mjs';
import { parseSpeedscope, SPEEDSCOPE_SCHEMA } from '../lib/speedscope.mjs';
import { aggregateTrace, parseTrace } from '../lib/trace.mjs';

const frames = [{ name: 'main', file: 'C:\\users\\private\\app.js', line: 43, col: 16 }, { name: 'render' }, { name: 'scan' }];
const doc = (...profiles) => ({ $schema: SPEEDSCOPE_SCHEMA, shared: { frames }, profiles });
const sampled = overrides => ({
  type: 'sampled', name: 'CPU samples', unit: 'milliseconds', startValue: 10, endValue: 16,
  samples: [[0, 1], [0, 1], [0, 2], [], [0, 1]], weights: [1, 0.25, 1.75, 1, 0.5], ...overrides,
});
const action = (type, at, frame) => ({ type, at, frame });
const evented = overrides => ({
  type: 'evented', name: 'Entered frames', unit: 'microseconds', startValue: 5, endValue: 24,
  events: [action('O', 7, 0), action('O', 8, 1), action('O', 9, 1), action('C', 11, 1),
    action('C', 15, 1), action('O', 16, 2), action('C', 17, 2), action('C', 20, 0)], ...overrides,
});

test('weighted stacks merge their common prefix and represent inferred runs, keeping idle gaps', () => {
  const trace = parseRecording(doc(sampled()));
  assert.equal(trace.format, 'speedscope'); assert.deepEqual(trace.bounds, { start: 10000, end: 16000 });
  const [lane] = trace.lanes;
  assert.equal(lane.profileType, 'sampled'); assert.equal(lane.maxDepth, 1);
  assert.deepEqual(lane.events.map(e => [e.name, e.start, e.end, e.self, e.parentId]), [
    ['main', 10000, 13000, 0, null], ['render', 10000, 11250, 1250, 0], ['scan', 11250, 13000, 1750, 0],
    ['main', 14000, 14500, 0, null], ['render', 14000, 14500, 500, 3],
  ]);
  const all = aggregateTrace(trace);
  assert.equal(all.busy, 3500); assert.equal(all.self, 3500); assert.equal(all.total, 7000);
  const partial = aggregateTrace(trace, { start: 11000, end: 14500 });
  assert.equal(partial.busy, 2500); assert.equal(partial.self, 2500);
  assert.equal(partial.rows.find(r => r.name === 'render').self, 750);
  assert.equal(trace.diagnostics.speedscope.sampledRows, 5);
  assert.equal(trace.diagnostics.speedscope.expandedSpans, 5);
  assert.equal(lane.events.every(e => e.category === 'speedscope:sampled'), true);
  assert.doesNotMatch(JSON.stringify(trace), /app\.js|private|"col"|"line"/);
});

test('evented import keeps exact recursion, ranges and leading/trailing idle', () => {
  const trace = parseRecording(doc(evented()));
  const [lane] = trace.lanes;
  assert.deepEqual(trace.bounds, { start: 5, end: 24 });
  assert.deepEqual(lane.events.map(e => [e.name, e.depth, e.duration, e.self, e.parentId]), [
    ['main', 0, 13, 5, null], ['render', 1, 7, 5, 0], ['render', 2, 2, 2, 1], ['scan', 1, 1, 1, 0],
  ]);
  assert.deepEqual(lane.events[0].selfRanges, [7, 8, 15, 16, 17, 20]);
  assert.equal(aggregateTrace(trace, { start: 9, end: 11 }).rows.find(r => r.name === 'render').self, 2);
  assert.equal(aggregateTrace(trace).busy, 13);
  assert.equal(trace.diagnostics.paired, 4);
});

test('zero-duration opens and closes retain explicit parent identity at equal timestamps', () => {
  const [lane] = parseSpeedscope(doc(evented({ events: [
    action('O', 7, 0), action('O', 7, 1), action('C', 7, 1), action('C', 7, 0),
    action('O', 7, 2), action('C', 7, 2),
  ] }))).lanes;
  assert.deepEqual(lane.events.map(e => [e.parentId, e.duration]), [[null, 0], [0, 0], [null, 0]]);
});

test('all four time units retain sub-microsecond precision; every profile gets its own lane', () => {
  const profiles = [['nanoseconds', 125], ['microseconds', 0.125], ['milliseconds', 0.000125], ['seconds', 0.000000125]]
    .map(([unit, weight]) => sampled({ name: 'same lane name', unit, startValue: 0, endValue: weight * 2,
      samples: [[2], []], weights: [weight, weight] }));
  profiles.push(sampled({ name: 'empty lane', startValue: 0, endValue: 1, samples: [], weights: [] }));
  const trace = parseRecording(doc(...profiles));
  assert.equal(new Set(trace.lanes.map(l => l.id)).size, 5);
  assert.deepEqual(trace.lanes.slice(0, 4).map(l => l.events[0].duration), [0.125, 0.125, 0.125, 0.125]);
  assert.equal(trace.lanes[4].events.length, 0);
  assert.equal(aggregateTrace(trace).self, 0.5);
});

test('zero-weight samples do not split observed runs and excess total weight extends the declared extent', () => {
  const data = sampled({ unit: 'microseconds', startValue: 0, endValue: 1,
    samples: [[0, 1, 1], [], [0, 1, 1]], weights: [2, 0, 3] });
  const trace = parseRecording(doc(data));
  assert.deepEqual(trace.lanes[0].events.map(e => [e.name, e.depth, e.self]), [['main', 0, 0], ['render', 1, 0], ['render', 2, 5]]);
  assert.equal(trace.bounds.end, 5); assert.equal(trace.diagnostics.speedscope.extendedProfiles, 1);
  assert.equal(trace.diagnostics.speedscope.zeroWeightSamples, 1);
});

test('unknown units, malformed stacks, weights, timestamps and event nesting fail explicitly', () => {
  for (const unit of ['none', 'bytes', 'cycles', '__proto__']) {
    assert.throws(() => parseRecording(doc(sampled({ unit }))), /Unsupported.*unit/);
  }
  for (const profile of [
    sampled({ weights: [1] }), sampled({ samples: [[9]], weights: [1] }),
    sampled({ samples: [[1.5]], weights: [1] }), sampled({ samples: [['1']], weights: [1] }),
    sampled({ samples: [[-1]], weights: [0] }), sampled({ samples: ['bad'], weights: [1] }),
    sampled({ weights: [0.1, -1, 1, 1, 1] }), sampled({ weights: [0.1, Infinity, 1, 1, 1] }),
    sampled({ endValue: 2 }), sampled({ startValue: '0' }), { type: 'other' }, null,
    evented({ events: [action('O', 7, 0)] }), evented({ events: [action('C', 7, 0)] }),
    evented({ events: [action('O', 7, 0), action('C', 8, 1)] }),
    evented({ events: [action('O', 8, 0), action('C', 7, 0)] }),
    evented({ events: [action('O', 2, 0), action('C', 7, 0)] }),
    evented({ events: [action('I', 7, 0)] }), evented({ events: [action('O', 8, 2), action('C', 30, 2)] }),
  ]) assert.throws(() => parseRecording(doc(profile)));
});

test('record, stack-reference, profile and expansion bounds prevent unbounded work', () => {
  assert.throws(() => parseRecording(doc(evented() ), { maxEvents: 4 }), /Input.*limit/);
  const deep = sampled({ samples: [[0, 0, 0]], weights: [1] });
  assert.throws(() => parseRecording(doc(deep), { maxEvents: 2 }), /Expanded.*limit/);
  const wide = sampled({ samples: [new Array(2_000_001)], weights: [1] });
  assert.throws(() => parseRecording(doc(wide)), /work limit/);
  assert.throws(() => parseRecording({ ...doc(), profiles: new Array(2049) }), /Too many/);
  assert.throws(() => parseRecording({ ...doc(), shared: { frames: new Array(200001) } }), /Too many/);
  assert.throws(() => parseRecording({ ...doc(), $schema: 'another-schema' }), /Unrecognized/);
});

test('normal recordings still use parseTrace; standard comparisons operate on imported profiles', () => {
  const chrome = { traceEvents: [{ ph: 'X', name: 'a', ts: 0, dur: 3 }] };
  assert.deepEqual(parseRecording(chrome), parseTrace(chrome));
  const base = parseRecording(doc(sampled()));
  const changed = parseRecording(doc(sampled({ weights: [1, 0.25, 2.25, 1, 0.5] })));
  const diff = compareTraces(base, changed);
  assert.equal(diff.rows.find(r => r.name === 'scan').delta.self, 500);
  assert.equal(diff.candidate.busy - diff.baseline.busy, 500);
  const direct = parseRecording(doc({ ...evented(), name: 'D:\\User\\secret' }));
  assert.equal(direct.lanes[0].threadName, '[path]');
  assert.deepEqual(parseRecording({ shared: { frames: [] }, profiles: [] }).bounds, { start: 0, end: 0 });
});
