import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

const seed = 0x1badb002;
const stationCount = 128;
const zoneCount = 8;
const sampleCount = 32_000;
const tick = () => Math.round(performance.now() * 1_000);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function sensorFeed() {
  let state = seed;
  function next() {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  }
  const rows = [];
  for (let id = 0; id < sampleCount; id++) {
    const station = next() % stationCount;
    const temperature = 60 + (station % 22) * 7 + next() % 170 - 80 + (next() % 31 === 0 ? 120 : 0);
    const row = [id, station, temperature]; // sample ID, station, tenths of a degree Celsius
    rows.push(row);
    if (id % 9 === 4) rows.push([...row]); // retransmission of the same sample
  }
  return rows;
}

function tracer(origin, tid) {
  const events = [];
  function close(name, start, args = {}) {
    const end = tick();
    events.push({ name, cat: 'station-audit', ph: 'X', pid: 1, tid,
      ts: start - origin, dur: end - start, args });
  }
  function span(name, work, args) {
    const start = tick();
    try {
      return work();
    } finally {
      close(name, start, args);
    }
  }
  return { events, span, close };
}

function aggregatePartition(rows, variant, trace) {
  return trace.span('Aggregate partition', () => {
    const zones = trace.span('Partition zones', () => {
      const result = Array.from({ length: zoneCount }, () => []);
      for (const row of rows) result[Math.floor(row[1] * zoneCount / stationCount)].push(row);
      return result;
    });
    const report = [];
    for (const [zone, members] of zones.entries()) {
      trace.span('Process zone', () => {
        const distinct = trace.span('Deduplicate readings', () => {
          if (variant === 'baseline') {
            const seen = [];
            return members.filter(([id]) => {
              if (seen.includes(id)) return false;
              seen.push(id);
              return true;
            });
          }
          const seen = new Set();
          return members.filter(([id]) => {
            if (seen.has(id)) return false;
            seen.add(id);
            return true;
          });
        });
        const grouped = trace.span('Group by station', () => {
          if (variant === 'baseline') {
            const stations = [...new Set(distinct.map(row => row[1]))];
            return stations.map(station => [station, distinct.filter(row => row[1] === station)]);
          }
          const groups = new Map();
          for (const row of distinct) {
            if (!groups.has(row[1])) groups.set(row[1], []);
            groups.get(row[1]).push(row);
          }
          return [...groups];
        });
        trace.span('Calculate station totals', () => {
          for (const [station, group] of grouped) {
            let minimum = Infinity, maximum = -Infinity, sum = 0, warm = 0;
            for (const [, , temperature] of group) {
              minimum = Math.min(minimum, temperature);
              maximum = Math.max(maximum, temperature);
              sum += temperature;
              if (temperature >= 300) warm++;
            }
            report.push({ station, readings: group.length, minimum, maximum, sum, warm });
          }
        });
      }, { zone, readings: members.length });
    }
    return report;
  }, { readings: rows.length });
}

if (!isMainThread && workerData?.task === 'station-audit') {
  parentPort.once('message', ({ rows, origin, variant }) => {
    const trace = tracer(origin, 2);
    const report = aggregatePartition(rows, variant, trace);
    parentPort.postMessage({ report, events: trace.events });
  });
  parentPort.postMessage('ready');
}

function trackMetadata() {
  return [
    { name: 'process_name', ph: 'M', pid: 1, tid: 0, ts: 0, args: { name: 'Station audit' } },
    { name: 'thread_name', ph: 'M', pid: 1, tid: 1, ts: 0, args: { name: 'Main · even stations' } },
    { name: 'thread_name', ph: 'M', pid: 1, tid: 2, ts: 0, args: { name: 'Worker · odd stations' } },
  ];
}

async function capture(variant) {
  const worker = new Worker(new URL(import.meta.url), { workerData: { task: 'station-audit' } });
  try {
    const [ready] = await once(worker, 'message');
    assert.equal(ready, 'ready');
    const origin = tick();
    const trace = tracer(origin, 1);
    const rows = trace.span('Generate sensor feed', sensorFeed);
    const inputSha256 = trace.span('Fingerprint input', () => digest(rows));
    const [even, odd] = trace.span('Partition stations', () => {
      const partitions = [[], []];
      for (const row of rows) partitions[row[1] % 2].push(row);
      return partitions;
    });
    const received = once(worker, 'message');
    trace.span('Dispatch worker', () => worker.postMessage({ origin, rows: odd, variant }));
    const localReport = aggregatePartition(even, variant, trace);
    const waitStart = tick();
    const [remote] = await received;
    trace.close('Join worker', waitStart);
    const report = trace.span('Merge station reports', () =>
      localReport.concat(remote.report).sort((a, b) => a.station - b.station));
    const uniqueReadings = trace.span('Verify station coverage', () => {
      assert.equal(report.length, stationCount);
      for (let i = 0; i < report.length; i++) assert.equal(report[i].station, i);
      const total = report.reduce((sum, station) => sum + station.readings, 0);
      assert.equal(total, sampleCount);
      return total;
    });
    const resultSha256 = trace.span('Fingerprint station report', () => digest(report));
    trace.close('Station audit', origin, { stations: stationCount, readings: rows.length });
    const events = trace.events.concat(remote.events).sort((a, b) => a.ts - b.ts || b.dur - a.dur || a.tid - b.tid);
    const document = {
      displayTimeUnit: 'ms',
      metadata: { workload: 'Synthetic station audit', variant, seed, stations: stationCount, zonesPerTrack: zoneCount,
        inputRows: rows.length, uniqueReadings, retransmissions: rows.length - uniqueReadings, inputSha256, resultSha256 },
      traceEvents: trackMetadata().concat(events),
    };
    return { document, report };
  } finally {
    await worker.terminate();
  }
}

export async function captureDemos() {
  const baseline = await capture('baseline');
  const candidate = await capture('candidate');
  assert.deepEqual(baseline.report, candidate.report);
  assert.equal(baseline.document.metadata.inputSha256, candidate.document.metadata.inputSha256);
  assert.equal(baseline.document.metadata.resultSha256, candidate.document.metadata.resultSha256);
  return { baseline: baseline.document, candidate: candidate.document };
}

if (isMainThread && process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const dest = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('../assets/', import.meta.url));
  const demos = await captureDemos();
  await mkdir(dest, { recursive: true });
  for (const [name, trace] of Object.entries(demos)) {
    // One event per line keeps the published captures small and readable in a diff.
    const json = '{\n  "displayTimeUnit":"ms",\n  "metadata":' + JSON.stringify(trace.metadata) +
      ',\n  "traceEvents":[\n    ' + trace.traceEvents.map(event => JSON.stringify(event)).join(',\n    ') + '\n  ]\n}\n';
    await writeFile(resolve(dest, name + '.json'), json, 'utf8');
    const wallUs = trace.traceEvents.find(event => event.name === 'Station audit').dur;
    console.log(`${name}.json  ${(wallUs / 1000).toFixed(3)} ms  ${trace.traceEvents.length} records  ${Buffer.byteLength(json)} bytes`);
  }
  console.log('Equal station reports, SHA-256 ' + demos.baseline.metadata.resultSha256);
}
