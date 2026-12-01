import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecorder, MAX_RECORDED_EVENTS } from '../lib/recorder.mjs';
import { aggregateTrace, EVENT_LIMIT, parseTrace } from '../lib/trace.mjs';

function fixture(options = {}) {
  let ms = 10;
  const rec = createRecorder({ clock: () => ms, processName: 'Viewer', threadName: 'UI', pid: 8, tid: 3, ...options });
  return { rec, at(value) { ms = 10 + value; } };
}
const spans = rec => rec.snapshot().traceEvents.filter(e => e.ph === 'X');

test('nested measurements and markers round-trip through the parser; output is in microseconds', () => {
  const { rec, at } = fixture();
  const outer = rec.begin('paint', { category: 'frame' });
  at(1.25); const identity = { data: 'PRIVATE_RESULT' };
  const returned = rec.measure('layout', () => { at(3.75); return identity; }, { category: 'view' });
  assert.equal(returned, identity);
  at(4); assert.equal(rec.instant('before composite'), true);
  at(5); assert.equal(rec.end(outer), true);
  const snap = rec.snapshot();
  assert.equal(JSON.stringify(snap).includes('PRIVATE_RESULT'), false);
  assert.deepEqual(snap.traceEvents.filter(e => e.ph !== 'M').map(e => [e.name, e.ts, e.dur]),
    [['paint', 0, 5000], ['layout', 1250, 2500], ['before composite', 4000, undefined]]);
  const trace = parseTrace(snap);
  assert.equal(trace.lanes[0].name, 'Viewer / UI');
  assert.equal(trace.diagnostics.markers, 1);
  assert.deepEqual(trace.lanes[0].events.map(e => e.self), [2500, 2500]);
  assert.equal(aggregateTrace(trace).busy, 5000);
});

test('sync throws and async rejections are the exact application error and close their spans', async () => {
  const { rec, at } = fixture();
  const failure = Error('PRIVATE_ERROR');
  assert.throws(() => rec.measure('sync', () => { at(2); throw failure; }), e => e === failure);
  const completion = rec.measure('async', async () => { await Promise.resolve(); at(8); throw failure; });
  assert.equal(rec.diagnostics.open, 1);
  await assert.rejects(completion, e => e === failure);
  assert.equal(rec.diagnostics.open, 0);
  assert.equal(spans(rec).length, 2);
  assert.ok(!JSON.stringify(rec.snapshot()).includes('PRIVATE_ERROR'));
});

test('foreign thenables keep receiver and value, read the getter once, and tolerate repeated settlements', async () => {
  const { rec } = fixture();
  const original = { returned: true };
  let reads = 0;
  const thenable = {
    get then() { reads++; return function (resolve, reject) {
      assert.equal(this, thenable);
      resolve(Promise.resolve(original)); reject(Error('ignored')); resolve('also ignored');
    }; },
  };
  const returned = await rec.measure('foreign', () => thenable);
  assert.equal(returned, original); assert.equal(reads, 1);
  const failure = Error('getter');
  await assert.rejects(rec.measure('throwing getter', () => ({ get then() { throw failure; } })), e => e === failure);
  await assert.rejects(rec.measure('throwing then', () => ({ then() { throw failure; } })), e => e === failure);
  assert.equal(spans(rec).length, 3); assert.equal(rec.diagnostics.open, 0);
});

test('overlapping async operations record wall time independently of completion order', async () => {
  const { rec, at } = fixture();
  let settleA, settleB;
  const a = rec.measure('read A', () => new Promise(resolve => { settleA = resolve; }));
  at(2);
  const b = rec.measure('read B', () => new Promise(resolve => { settleB = resolve; }));
  assert.equal(rec.snapshot().recorder.open, 2);
  at(6); settleA('a'); assert.equal(await a, 'a');
  at(10); settleB('b'); assert.equal(await b, 'b');
  const trace = parseTrace(rec.snapshot()), totals = aggregateTrace(trace);
  assert.deepEqual(spans(rec).map(e => [e.ts, e.dur]), [[0, 6000], [2000, 8000]]);
  assert.equal(trace.diagnostics.overlappingSiblings, 1);
  assert.equal(totals.total, 14000); assert.equal(totals.busy, 10000);
});

test('reserving capacity bounds abandoned spans; overflow still executes measured application code', () => {
  const { rec } = fixture({ maxEvents: 2 });
  const kept = rec.begin('unclosed'); rec.instant('point');
  for (let i = 0; i < 1000; i++) assert.equal(rec.begin('dropped').end(), false);
  let called = false;
  assert.equal(rec.measure('still executes', () => { called = true; return 7; }), 7);
  assert.ok(called);
  assert.equal(rec.diagnostics.open, 1);
  assert.equal(rec.diagnostics.recorded, 1);
  assert.equal(rec.diagnostics.dropped, 1001);
  assert.equal(kept.end(), true);
  assert.equal(kept.end(), false);
  assert.equal(rec.snapshot().traceEvents.length, 4);
  assert.equal(rec.instant('full'), false);
  const other = fixture().rec;
  const handle = other.begin('separate');
  assert.equal(rec.end(handle), false); assert.ok(other.end(handle));
  assert.equal(MAX_RECORDED_EVENTS + 2, EVENT_LIMIT);
});

test('snapshots detach data and exclude in-progress spans and private names/paths', () => {
  const { rec, at } = fixture();
  const inProgress = rec.begin('D:\\private\\secret');
  const snap = rec.snapshot();
  assert.equal(snap.recorder.open, 1); assert.equal(snap.traceEvents.length, 2);
  snap.traceEvents[0].args.name = 'changed'; snap.recorder.open = 44;
  at(2); inProgress.end();
  rec.instant('x'.repeat(300));
  const now = rec.snapshot();
  assert.equal(now.traceEvents[0].args.name, 'Viewer');
  assert.equal(now.traceEvents.at(-1).name.length, 256);
  assert.ok(!JSON.stringify(now).includes('secret'));
  const copied = spans(rec); copied[0].ts = 211;
  assert.notEqual(spans(rec)[0].ts, 211);
});

test('clear keeps the origin, reset re-anchors time, and old async work cannot enter a new epoch', async () => {
  const { rec, at } = fixture();
  const old = rec.begin('before clear');
  let finish;
  const late = rec.measure('late', () => new Promise(resolve => { finish = resolve; }));
  at(4); rec.clear();
  assert.equal(old.end(), false);
  at(5); rec.instant('after clear');
  assert.equal(rec.snapshot().traceEvents.at(-1).ts, 5000);
  at(8); rec.reset();
  finish('answer'); assert.equal(await late, 'answer');
  at(8.5); rec.instant('new');
  const data = rec.snapshot().traceEvents.filter(e => e.ph !== 'M');
  assert.deepEqual(data.map(e => [e.name, e.ts]), [['new', 500]]);
  assert.equal(rec.diagnostics.open, 0); assert.equal(rec.diagnostics.dropped, 0);
});

test('repeated or regressing clocks keep unique microseconds; runtime clock failure preserves user behavior', async () => {
  let now = 50;
  const rec = createRecorder({ clock: () => { if (now === null) throw Error('unreadable'); return now; } });
  rec.instant('one'); rec.instant('two'); now = 42; rec.instant('regressed');
  const first = rec.snapshot();
  assert.deepEqual(first.traceEvents.slice(2).map(e => e.ts), [0, 1, 2]);
  assert.equal(first.recorder.clockAdjustments, 2);
  now = 52;
  const original = Error('app');
  assert.throws(() => rec.measure('bad end', () => { now = null; throw original; }), e => e === original);
  assert.equal(rec.diagnostics.clockErrors, 1);
  assert.equal(rec.diagnostics.dropped, 1);
  assert.equal(await rec.measure('bad start', () => Promise.resolve(3)), 3);
  assert.equal(rec.diagnostics.clockErrors, 2);
  assert.throws(() => rec.reset(), /unreadable/);
  assert.equal(rec.diagnostics.recorded, 3);
});

test('invalid settings fail explicitly; capacity zero retains metadata only', () => {
  for (const opts of [{ maxEvents: -1 }, { maxEvents: 1.5 }, { maxEvents: EVENT_LIMIT },
    { clock: () => Infinity }, { clock: () => '1' }, { pid: -1 }, { tid: '3' }, { processName: '' }]) {
    assert.throws(() => createRecorder(opts));
  }
  const rec = createRecorder({ maxEvents: 0 });
  assert.equal(rec.instant('no room'), false);
  assert.equal(rec.snapshot().traceEvents.length, 2);
  assert.deepEqual(parseTrace(rec.snapshot()).lanes, []);
  assert.throws(() => rec.measure('oops', 123), TypeError);
});

test('the real Node clock records a settled promise in a trace the analyzer can read', async () => {
  const recorder = createRecorder({ processName: 'Node test' });
  const done = await recorder.measure('yield once', () => new Promise(resolve => setImmediate(resolve, 9)));
  recorder.instant('ready');
  assert.equal(done, 9);
  const trace = parseTrace(JSON.parse(JSON.stringify(recorder.snapshot())));
  assert.equal(trace.lanes[0].processName, 'Node test');
  assert.equal(trace.lanes[0].markers.length, 1);
  const summary = aggregateTrace(trace);
  assert.equal(summary.calls, 1); assert.equal(summary.rows[0].name, 'yield once');
  assert.ok(summary.busy >= 1 && summary.busy === summary.self);
});

test('a custom clock that re-enters the recorder cannot exceed the reserved capacity', () => {
  let recorder;
  recorder = createRecorder({ maxEvents: 1, clock: () => { recorder?.instant('nested clock'); return 10; } });
  assert.equal(recorder.instant('external'), true);
  assert.equal(recorder.diagnostics.recorded, 1);
  assert.equal(recorder.diagnostics.clockErrors, 1);
  assert.equal(recorder.diagnostics.dropped, 1);
});
