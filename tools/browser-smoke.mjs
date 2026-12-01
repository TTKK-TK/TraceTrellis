import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { parseTrace } from '../lib/trace.mjs';
import { compareTraces } from '../lib/compare.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const screenDir = process.env.TRACETRELLIS_SCREENSHOT_DIR;
const privacyToken = 'TRACE_TEST_PRIVATE_ARGUMENT_69E5A';
const shader = '=shade,"灯"';
const errors = [];
const networkIssues = [];
const observedAssets = new Set();
let browser, server;

async function testURL() {
  if (process.env.TRACETRELLIS_TEST_URL) return process.env.TRACETRELLIS_TEST_URL;
  server = spawn(process.execPath, [join(root, 'tools', 'serve.mjs')], {
    cwd: root, env: { ...process.env, PORT: '0' }, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const [line] = await once(server.stdout, 'data', { signal: AbortSignal.timeout(10000) });
  const address = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(address, 'Server must report the assigned loopback address');
  return address;
}

function record(side) {
  const a = side === 'A';
  const pid = a ? 1 : 99;
  const start = a ? 100_000 : 500_000;
  const meta = (tid, label) => ({ ph: 'M', name: 'thread_name', pid, tid, args: { name: label } });
  const span = (tid, name, cat, offset, dur) =>
    ({ ph: 'X', pid, tid, name, cat, ts: start + offset, dur, args: { privateNote: privacyToken } });
  return { traceEvents: [
    meta(1, 'UI thread'), meta(2, 'IO thread'),
    span(1, 'frame', 'render', 0, a ? 10_000 : 20_000),
    span(1, shader, 'render', a ? 2_000 : 4_000, a ? 2_000 : 8_000),
    { ph: 'i', pid, tid: 1, name: 'tap', cat: 'ui', ts: start + (a ? 5_000 : 10_000) },
    span(2, 'io-work', 'storage', a ? 1_000 : 2_000, a ? 7_000 : 6_000),
  ] };
}

function jsonFile(name, data, gzip = false) {
  const bytes = Buffer.from(JSON.stringify(data));
  return { name, mimeType: gzip ? 'application/gzip' : 'application/json', buffer: gzip ? gzipSync(bytes) : bytes };
}

async function newPage(url, viewport) {
  const context = await browser.newContext({ viewport, acceptDownloads: true, serviceWorkers: 'block' });
  const allowed = new URL(url);
  const rootPath = allowed.pathname.replace(/(?:index\.html)?\/?$/u, '/');
  await context.route('**/*', async route => {
    const req = route.request();
    const address = new URL(req.url());
    const within = address.origin === allowed.origin && address.pathname.startsWith(rootPath);
    const file = within ? address.pathname.slice(rootPath.length) : '';
    const asset = within && (/^(?:|index\.html|app\.mjs|worker\.mjs|style\.css|mark\.svg|favicon\.ico|lib\/[\w.-]+\.mjs|assets\/(?:baseline|candidate)\.json)$/u.test(file));
    if (!asset || !['GET', 'HEAD'].includes(req.method()) || req.postDataBuffer()?.length ||
        address.search || req.url().includes(privacyToken)) {
      networkIssues.push(`${req.method()} ${address.origin}${address.pathname}`);
      await route.abort();
    } else { observedAssets.add(file); await route.continue(); }
  });
  await context.addInitScript(() => {
    window.__traceMediaRequests = 0;
    if (navigator.mediaDevices?.getUserMedia) navigator.mediaDevices.getUserMedia = async () => {
      window.__traceMediaRequests++;
      throw new Error('Media capture is outside trace analysis.');
    };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('websocket', socket => networkIssues.push('WebSocket ' + socket.url()));
  await page.goto(url);
  await page.waitForFunction(() => !document.querySelector('#exportJson').disabled &&
    document.querySelector('#status').textContent.includes('两份记录已读取'));
  return { page, context };
}

async function capture(page, name) {
  if (!screenDir) return;
  await mkdir(screenDir, { recursive: true });
  await page.screenshot({ path: join(screenDir, name), fullPage: true, animations: 'disabled' });
}

async function chooseFile(page, side, file) {
  const event = page.waitForEvent('filechooser');
  await page.locator('#open' + side).click();
  await (await event).setFiles(file);
}

async function loaded(page, side, name) {
  await page.waitForFunction(([s, n]) => document.querySelector('#name' + s).textContent === n, [side, name]);
}

async function download(page, format = 'json') {
  const event = page.waitForEvent('download');
  await page.locator(format === 'csv' ? '#exportCsv' : '#exportJson').click();
  const file = await event;
  assert.equal(await file.failure(), null);
  assert.equal(file.suggestedFilename(), 'tracetrellis-comparison.' + format);
  const text = await readFile(await file.path(), 'utf8');
  assert.ok(!text.includes(privacyToken), 'Raw event arguments must stay out of exports');
  return format === 'json' ? JSON.parse(text) : text;
}

function summary(report, busyA, busyB, callsA, callsB) {
  assert.equal(report.unit, 'microseconds');
  assert.equal(report.baseline.busy, busyA);
  assert.equal(report.candidate.busy, busyB);
  assert.equal(report.baseline.calls, callsA);
  assert.equal(report.candidate.calls, callsB);
}

async function samples(page) {
  const load = async name => parseTrace(JSON.parse(await readFile(join(root, 'assets', name + '.json'), 'utf8')));
  const expected = compareTraces(...await Promise.all([load('baseline'), load('candidate')]));
  const report = await download(page);
  summary(report, expected.baseline.busy, expected.candidate.busy, expected.baseline.calls, expected.candidate.calls);
  assert.deepEqual(report.rows, expected.rows);
  assert.ok(report.rows.some(r => r.name === 'Deduplicate readings'));
  const canvas = page.locator('#flame');
  assert.ok(await canvas.evaluate(c => {
    const { data } = c.getContext('2d').getImageData(0, 0, c.width, c.height);
    let colored = 0;
    for (let i = 0; i < data.length; i += 16) if (data[i] > 98 && data[i + 1] > 100 && data[i + 2] > 95) colored++;
    return colored > 250;
  }), 'Sample flame chart must draw visible event pixels');
  await capture(page, 'desktop-samples.png');
}

async function replaceAndInspect(page) {
  await chooseFile(page, 'A', jsonFile('private-A.json', record('A')));
  await loaded(page, 'A', 'private-A.json');
  await chooseFile(page, 'B', jsonFile('private-B.json.gz', record('B'), true));
  await loaded(page, 'B', 'private-B.json.gz');
  const report = await download(page);
  summary(report, 17_000, 26_000, 3, 3);
  assert.equal(await page.locator('#busyDelta').textContent(), '+9 ms');
  assert.equal(await page.locator('#callCounts').textContent(), '3 / 3');
  assert.equal(report.rows.find(row => row.name === shader).delta.self, 6_000);
  assert.equal(report.rows.find(row => row.name === 'io-work').delta.self, -1_000);
  assert.ok(!JSON.stringify(report).includes('private-A.json'));
  await chooseFile(page, 'A', { name: 'damaged.json', mimeType: 'application/json', buffer: Buffer.from('{broken') });
  await page.locator('#status.error').waitFor();
  assert.equal(await page.locator('#nameA').textContent(), 'private-A.json');
  assert.deepEqual(await download(page), report);
  await chooseFile(page, 'A', { name: 'damaged.gz', mimeType: 'application/gzip', buffer: Buffer.from([31, 139, 6, 2, 1]) });
  await page.waitForFunction(() => document.querySelector('#status.error')?.textContent.includes('damaged.gz'));
  assert.deepEqual(await download(page), report);
  // Dispatch separate native file selections before waiting for a parsed result.
  const crowded = Array.from({ length: 12_000 }, (_, i) => ({ ph: 'X', pid: 1, tid: 1, ts: i, dur: 1, name: 'superseded' }));
  await page.locator('#fileA').setInputFiles(jsonFile('superseded.json', crowded));
  await page.locator('#fileA').setInputFiles(jsonFile('replacement.json', record('A')));
  await loaded(page, 'A', 'replacement.json');
  assert.deepEqual(await download(page), report);
}

async function cpuProfile(page) {
  assert.match(await page.locator('#fileA').getAttribute('accept'), /\.cpuprofile/);
  const path = join(root, 'assets', 'node-sample.cpuprofile');
  await chooseFile(page, 'A', path);
  await loaded(page, 'A', 'node-sample.cpuprofile');
  await chooseFile(page, 'B', jsonFile('compressed.cpuprofile.gz', JSON.parse(await readFile(path, 'utf8')), true));
  await loaded(page, 'B', 'compressed.cpuprofile.gz');
  const report = await download(page);
  assert.equal(report.baseline.busy, 182127);
  assert.equal(report.candidate.busy, 182127);
  assert.ok(report.rows.some(r => r.name === 'mixWords' && r.delta.self === 0));
  assert.match(await page.locator('#diagnostics').textContent(), /V8 采样 180 次/);
}

async function tableAndExports(page) {
  const names = () => page.locator('#rows td:first-child button').allTextContents();
  assert.deepEqual(await names(), [shader, 'frame', 'io-work']);
  await page.locator('#sort').selectOption('faster');
  assert.deepEqual(await names(), ['io-work', 'frame', shader]);
  await page.locator('#sort').selectOption('self');
  assert.deepEqual(await names(), ['frame', shader, 'io-work']);
  await page.locator('#sort').selectOption('slower');
  assert.deepEqual(await names(), [shader, 'frame', 'io-work']);
  await page.locator('#search').fill('render');
  assert.deepEqual(await names(), [shader, 'frame']);
  await page.getByRole('button', { name: shader, exact: true }).click();
  assert.equal(await page.locator('#search').inputValue(), shader);
  const report = await download(page);
  summary(report, 17_000, 26_000, 3, 3);
  assert.equal(report.selection.search, shader);
  assert.deepEqual(report.rows.map(row => row.name), [shader]);
  const csv = await download(page, 'csv');
  assert.match(csv, /baseline_self_us/);
  assert.ok(csv.includes('"\'=shade,""灯"""'), 'CSV needs both quoting and formula neutralization');
  assert.ok(csv.includes(',1,1,2000,8000,6000,2000,8000,2000,8000'));
  await page.locator('#search').fill('not-present');
  assert.match(await page.locator('#rows').textContent(), /没有事件/);
  assert.deepEqual((await download(page)).rows, []);
  await page.locator('#search').fill('');
}

async function laneByThread(page, id, thread) {
  const options = page.locator('#lane' + id + ' option');
  const value = await options.filter({ hasText: thread }).getAttribute('value');
  assert.ok(value);
  await page.locator('#lane' + id).selectOption(value);
}

async function windowsAndInput(page) {
  await laneByThread(page, 'A', 'UI thread');
  await laneByThread(page, 'B', 'IO thread');
  summary(await download(page), 10_000, 6_000, 2, 1);
  for (let i = 0; i < 2; i++) { await page.locator('#from').press('PageUp'); await page.locator('#to').press('PageDown'); }
  let report = await download(page);
  assert.deepEqual(report.selection.relativeWindow, [0.2, 0.8]);
  summary(report, 6_000, 4_000, 2, 1);
  assert.deepEqual([report.baseline.start, report.baseline.end, report.candidate.start, report.candidate.end],
    [102_000, 108_000, 504_000, 516_000]);
  assert.equal(await page.locator('#busyA').textContent(), '6 ms');
  assert.equal(await page.locator('#busyB').textContent(), '4 ms');
  await page.locator('#full').click();
  const canvas = page.locator('#flame');
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  const x = fraction => box.x + 10 + (box.width - 20) * fraction;
  const y = offset => box.y + offset;
  await page.mouse.click(x(0.30), y(111));
  assert.match(await page.locator('#eventDetail').textContent(), /UI thread.*=shade,"灯".*2 ms/);
  await canvas.press('ArrowRight');
  assert.match(await page.locator('#eventDetail').textContent(), /tap.*即时标记/);
  await page.mouse.move(x(0.25), y(100)); await page.mouse.down();
  await page.mouse.move(x(0.75), y(102), { steps: 9 }); await page.mouse.up();
  report = await download(page);
  const [a, b] = report.selection.relativeWindow;
  assert.ok(Math.abs(a - 0.25) < 0.003 && Math.abs(b - 0.75) < 0.003);
  assert.ok(Math.abs(report.baseline.busy - 10_000 * (b - a)) < 1e-6);
  assert.ok(Math.abs(report.candidate.busy - (508_000 - report.candidate.start)) < 1e-6);
  await page.locator('#activeB').click();
  assert.equal(await page.locator('#activeB').getAttribute('aria-pressed'), 'true');
  await canvas.press('ArrowRight');
  assert.match(await page.locator('#eventDetail').textContent(), /IO thread.*io-work/);
  await canvas.press('Home');
  assert.deepEqual((await download(page)).selection.relativeWindow, [0, 1]);
  await capture(page, 'desktop-thread-selection.png');
}

async function noOverflow(page, label) {
  const size = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
  assert.ok(size[0] <= size[1] + 1, `${label}: document ${size[0]} exceeds viewport ${size[1]}`);
}

async function pagination(page) {
  const records = Array.from({ length: 66 }, (_, i) => ({
    ph: 'X', pid: 8, tid: 1, ts: i * 20, dur: 10, cat: 'many', name: 'tile-' + String(i).padStart(2, '0'),
  }));
  await chooseFile(page, 'A', jsonFile('tiles.json', records));
  await loaded(page, 'A', 'tiles.json');
  await page.locator('#search').fill('tile-');
  assert.equal(await page.locator('#rows button').count(), 50);
  assert.equal((await download(page)).rows.length, 66, 'Export covers every matched row, including rows below Show more');
  await page.locator('#more').click();
  assert.equal(await page.locator('#rows button').count(), 66);
  assert.equal(await page.locator('#more').isHidden(), true);
  await page.locator('#search').fill('');
}

async function mobile(url) {
  for (const viewport of [{ width: 360, height: 780 }, { width: 740, height: 360 }]) {
    const { page, context } = await newPage(url, viewport);
    try {
      await noOverflow(page, 'Initial mobile layout');
      const firstName = await page.locator('#rows button').first().boundingBox();
      const firstRow = await page.locator('#rows tr').first().boundingBox();
      assert.ok(firstName.width >= 85 && firstRow.height <= 115,
        `Default hotspot must stay readable at ${viewport.width}px: name width ${firstName.width}, row height ${firstRow.height}`);
      await page.locator('#helpOpen').press('Enter');
      assert.equal(await page.locator('#help').isVisible(), true);
      await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'helpOpen');
      await capture(page, `mobile-demo-${viewport.width}.png`);
      const name = 'x'.repeat(180) + '.json';
      const event = 'M'.repeat(450), cat = 'c'.repeat(360);
      await chooseFile(page, 'A', jsonFile(name, [{ ph: 'X', pid: 1, tid: 1, ts: 30, dur: 12, name: event, cat }]));
      await loaded(page, 'A', name);
      await page.locator('#flame').press('ArrowRight');
      assert.ok((await page.locator('#eventDetail').textContent()).includes(event));
      await noOverflow(page, 'Long filename, selected event, and category');
      await capture(page, `mobile-long-name-${viewport.width}.png`);
      assert.equal(await page.evaluate(() => window.__traceMediaRequests), 0);
    } finally { await context.close(); }
  }
}

try {
  let chromium;
  try { ({ chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')); }
  catch (cause) { throw new Error('Install optional Playwright or set PLAYWRIGHT_MODULE.', { cause }); }
  const url = await testURL();
  browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_BIN || undefined });
  const { page } = await newPage(url, { width: 1400, height: 960 });
  await samples(page); console.log('PASS measured samples and visible timeline');
  const sourceSwitch = page.getByRole('group', {name:'火焰图数据源'});
  assert.equal(await sourceSwitch.getByRole('button').count(), 2);
  await page.locator('#helpOpen').focus();
  await page.keyboard.press('Enter');
  assert.ok(await page.getByRole('dialog', {name:'怎样读这张图'}).isVisible());
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'helpOpen');
  await cpuProfile(page); console.log('PASS original Node CPU capture, gzip, and observed intervals');
  await chooseFile(page, 'A', join(root, 'assets', 'marker-example.systrace'));
  await loaded(page, 'A', 'marker-example.systrace');
  assert.equal((await download(page)).baseline.busy, 9500);
  console.log('PASS local Android marker text import and parallel lane totals');
  await replaceAndInspect(page); console.log('PASS JSON/gzip file inputs, invalid files, and rapid replacement');
  await tableAndExports(page); console.log('PASS hotspot ordering, search, CSV and JSON download contents');
  await windowsAndInput(page); console.log('PASS lane filters, linked windows, pointer selection and keyboard');
  await pagination(page); console.log('PASS paginated table exports all filtered rows');
  await page.locator('#resetDemo').click(); await loaded(page, 'A', 'baseline.json'); await loaded(page, 'B', 'candidate.json');
  assert.equal(await page.evaluate(() => window.__traceMediaRequests), 0);
  assert.equal(await page.locator('audio, video').count(), 0);
  await mobile(url); console.log('PASS phone portrait and landscape with long filenames and events');
  assert.deepEqual(errors, []); assert.deepEqual(networkIssues, []);
  for (const asset of ['worker.mjs', 'assets/baseline.json', 'assets/candidate.json']) {
    assert.ok(observedAssets.has(asset), 'Audit must observe app and dedicated worker traffic: ' + asset);
  }
  console.log('PASS requests limited to app assets; no uploads, external connections or microphone calls observed');
} finally {
  try { await browser?.close(); } finally { server?.kill(); }
}
