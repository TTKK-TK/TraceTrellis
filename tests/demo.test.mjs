import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { captureDemos } from '../tools/make-demo.mjs';

const inputHash = 'fed4677d76d6b2ac8e9292c7a4af0711a1db8cc9dda25de7c316d3abb61977d4';
const reportHash = '04b78551a25ccdd8413d31416b18f011297f1f01562cea6934d8e2ea246feaa1';
const variants = ['baseline', 'candidate'];
const files = await Promise.all(variants.map(name => readFile(new URL('../assets/' + name + '.json', import.meta.url))));
const docs = files.map(file => JSON.parse(file));

function checkWorkload(trace, variant) {
  assert.equal(trace.displayTimeUnit, 'ms');
  assert.deepEqual(trace.metadata, {
    workload: 'Synthetic station audit', variant, seed: 464367618, stations: 128, zonesPerTrack: 8,
    inputRows: 35_556, uniqueReadings: 32_000, retransmissions: 3_556,
    inputSha256: inputHash, resultSha256: reportHash,
  });
}

function checkEvents(trace) {
  const events = trace.traceEvents.filter(e => e.ph === 'X');
  const root = events.find(e => e.name === 'Station audit');
  assert.equal(root.ts, 0);
  assert.equal(root.tid, 1);
  assert.ok(root.dur > 0);
  const threads = trace.traceEvents.filter(e => e.ph === 'M' && e.name === 'thread_name');
  assert.deepEqual(threads.map(e => [e.tid, e.args.name]), [[1, 'Main · even stations'], [2, 'Worker · odd stations']]);
  for (const event of events) {
    assert.equal(event.pid, 1);
    assert.ok([1, 2].includes(event.tid));
    assert.ok(Number.isSafeInteger(event.ts) && event.ts >= 0);
    assert.ok(Number.isSafeInteger(event.dur) && event.dur >= 0);
    assert.ok(event.ts + event.dur <= root.dur);
  }
  for (const { tid } of threads) {
    const onTrack = events.filter(e => e.tid === tid);
    const partition = onTrack.find(e => e.name === 'Aggregate partition');
    const zones = onTrack.filter(e => e.name === 'Process zone');
    assert.deepEqual(zones.map(e => e.args.zone), [0, 1, 2, 3, 4, 5, 6, 7]);
    for (const zone of zones) {
      assert.ok(zone.ts >= partition.ts && zone.ts + zone.dur <= partition.ts + partition.dur);
      for (const stage of ['Deduplicate readings', 'Group by station', 'Calculate station totals']) {
        assert.ok(onTrack.some(e => e.name === stage && e.ts >= zone.ts && e.ts + e.dur <= zone.ts + zone.dur));
      }
    }
  }
}

test('checked-in traces cover identical inputs and station reports', () => {
  docs.forEach((trace, i) => checkWorkload(trace, variants[i]));
  assert.ok(files.reduce((sum, file) => sum + file.length, 0) < 200_000);
});

test('both tracks contain nested measured zone operations and matching semantic span counts', () => {
  docs.forEach(checkEvents);
  const schema = d => d.traceEvents.map(e => JSON.stringify([e.ph, e.tid, e.name, e.args?.zone ?? null])).sort();
  assert.deepEqual(schema(docs[0]), schema(docs[1]));
});

test('running both implementations regenerates the same input and output, with fresh measurements', async () => {
  const fresh = await captureDemos();
  for (const variant of variants) {
    checkWorkload(fresh[variant], variant);
    checkEvents(fresh[variant]);
  }
});
