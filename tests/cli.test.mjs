import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGzip, gzipSync } from 'node:zlib';

const script = fileURLToPath(new URL('../tools/compare-traces.mjs', import.meta.url));
const a = fileURLToPath(new URL('../assets/baseline.json', import.meta.url));
const b = fileURLToPath(new URL('../assets/candidate.json', import.meta.url));
const tempRoot = resolve(tmpdir());
const temp = await mkdtemp(join(tempRoot, 'trace-trellis-cli-'));
after(async () => {
  assert.equal(dirname(temp), tempRoot);
  assert.ok(basename(temp).startsWith('trace-trellis-cli-'));
  await rm(temp, { recursive: true, force: true });
});

function run(...args) {
  const child = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  assert.ifError(child.error);
  return child;
}

async function file(name, content) {
  const path = join(temp, name);
  await writeFile(path, content);
  return path;
}

function event(name, dur, extra = {}) {
  return { ph: 'X', pid: 1, tid: 1, ts: 0, name, cat: 'work', dur, ...extra };
}

test('native V8 CPU captures and gzip files compare through the CLI', async () => {
  const native = fileURLToPath(new URL('../assets/node-sample.cpuprofile', import.meta.url));
  const compressed = await file('native.cpuprofile.gz', gzipSync(await readFile(native)));
  const result = run(native, compressed, '--format', 'json', '--event', 'mixWords');
  assert.equal(result.status, 0, result.stderr);
  const [row] = JSON.parse(result.stdout).rows;
  assert.equal(row.category, 'v8:sampled');
  assert.equal(row.baseline.selfMs, 35.722);
  assert.equal(row.delta.selfMs, 0);
});

test('original text marker traces work in native CLI and gzip input', async () => {
  const native = fileURLToPath(new URL('../assets/marker-example.systrace', import.meta.url));
  const zipped = await file('markers.gz', gzipSync(await readFile(native)));
  const result = run(zipped, native, '--event', 'Build tiles', '--format', 'json');
  assert.equal(result.status, 0, result.stderr);
  const [row] = JSON.parse(result.stdout).rows;
  assert.deepEqual([row.category, row.baseline.selfMs, row.baseline.totalMs, row.delta.selfMs], ['atrace', 3.5, 6.5, 0]);
});

test('real captures support case-insensitive event and independent per-side thread filters', () => {
  const child = run(a, b, '--format', 'json', '--event', 'DEDUPLICATE', '--baseline-thread', '1:1', '--candidate-thread', 'Main · even stations');
  assert.equal(child.status, 0, child.stderr);
  const report = JSON.parse(child.stdout);
  assert.equal(report.timeUnit, 'ms');
  assert.equal(report.baselineThreads, 1); assert.equal(report.candidateThreads, 1);
  assert.equal(report.rows.length, 1);
  const [selected] = report.rows;
  assert.equal(selected.name, 'Deduplicate readings');
  assert.equal(selected.baseline.calls, 8); assert.equal(selected.candidate.calls, 8);
  assert.ok(selected.baseline.selfMs > 0 && selected.candidate.selfMs > 0);
  assert.equal(selected.status, 'matched');
  const brief = run(a, b);
  assert.equal(brief.status, 0, brief.stderr);
  assert.match(brief.stdout, /baseline self ms/u);
});

test('gzip by magic bytes and raw JSON produce the same machine-readable report', async () => {
  const zipped = await file('compressed-trace.data', gzipSync(await readFile(a)));
  const raw = run(a, b, '--format', 'json');
  const encoded = run(zipped, b, '--format', 'json');
  assert.equal(encoded.status, 0, encoded.stderr);
  assert.deepEqual(JSON.parse(encoded.stdout), JSON.parse(raw.stdout));
});

test('an absolute threshold includes candidate-only events and compares before rounding', async () => {
  const before = await file('budget-before.json', JSON.stringify([event('stable', 1000)]));
  const after = await file('budget-after.json', JSON.stringify([event('stable', 1000), event('new stage', 1500, { ts: 2000 })]));
  const allowed = run(before, after, '--max-self-regression-ms', '1.5', '--format', 'json');
  assert.equal(allowed.status, 0, allowed.stderr);
  const hit = run(before, after, '--max-self-regression-ms', '1.49999', '--format', 'json');
  assert.equal(hit.status, 2);
  const result = JSON.parse(hit.stdout);
  const added = result.rows.find(row => row.name === 'new stage');
  assert.equal(added.status, 'new'); assert.equal(added.selfChangePercent, null);
  assert.equal(added.delta.p95Ms, null);
  assert.deepEqual(result.budget.violations, [{ category: 'work', name: 'new stage', deltaSelfMs: 1.5 }]);
  assert.match(hit.stderr, /budget exceeded/u);
  assert.equal(run(before, after, '--event', 'stable', '--max-self-regression-ms', '0').status, 0);
});

test('CSV escapes formula prefixes, commas and quotes, and leaves undefined percentages empty', async () => {
  const empty = await file('empty.json', '[]');
  const fresh = await file('formula.json', JSON.stringify([event('=SUM(1,2)"', 5000, { cat: '@cat' })]));
  const out = run(empty, fresh, '--format', 'csv');
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /"'@cat","'=SUM\(1,2\)""","new"/u);
  assert.ok(out.stdout.endsWith(',\r\n'));
});

test('bad input, corrupt JSON/gzip, invalid flags and empty explicit selections exit 1', async () => {
  const bad = await file('broken.json', '{');
  const zipped = await file('broken.gz', Buffer.from([31, 139, 8, 0]));
  for (const args of [[bad, b], [zipped, b], [temp, b], [a, b, '--format', 'yaml'], [a, b, '--kittens'],
    [a, b, '--baseline-thread', 'missing'], [a, b, '--event', 'unobserved_event'], [a, b, '--max-self-regression-ms', 'NaN']]) {
    const child = run(...args);
    assert.equal(child.status, 1, child.stderr);
    assert.equal(child.stdout, '');
  }
  const empty = await file('marker-only.json', JSON.stringify([{ ph: 'i', ts: 1, name: 'open' }]));
  assert.equal(run(empty, empty, '--max-self-regression-ms', '1').status, 1);
  assert.equal(run('--help').status, 0);
});

test('the CLI enforces compressed file, uncompressed file and decompression limits', async () => {
  const mib = 1024 * 1024;
  const huge = await file('huge.json', ' ');
  await truncate(huge, 96 * mib + 1);
  assert.match(run(huge, b).stderr, /96 MiB/u);
  const largeGzip = await file('huge.json.gz', Buffer.from([31, 139]));
  await truncate(largeGzip, 48 * mib + 1);
  assert.match(run(largeGzip, b).stderr, /48 MiB/u);
  const expanded = join(temp, 'oversized-when-inflated.json.gz');
  const chunk = Buffer.alloc(mib, 32);
  await pipeline((async function* () {
    for (let i = 0; i < 97; i++) yield chunk;
  })(), createGzip({ level: 1 }), createWriteStream(expanded));
  const result = run(expanded, b);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /96 MiB/u);
  assert.equal(result.stdout, '');
});
