import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { flameColor, formatFlameTime, mountFlame } from '../lib/flame.mjs';

const span = (id, start, end, depth = 0, name = 'task', category = 'layout') =>
  ({ id, name, category, start, end, duration: end - start, self: end - start, depth, parentId: null });
const fixture = {
  bounds: { start: 0, end: 100 },
  lanes: [
    { id: 'A', name: 'Main', events: [span(1, 10, 80), span(2, 30, 50, 1, '<img src=x>')], markers: [
      { id: 3, name: 'checkpoint', category: 'annotation', time: 20 },
    ] },
    { id: 'B', name: 'Worker', events: [span(1, 70, 99, 0, 'worker')], markers: [] },
  ],
};

class Surface extends EventTarget {
  attributes = new Map();
  style = {};
  textContent = '';
  children = [];
  hasAttribute(k) { return this.attributes.has(k); }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  removeAttribute(k) { this.attributes.delete(k); }
  append(...nodes) { this.children.push(...nodes); }
  remove() { this.removed = true; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 160, height: 40 }; }
}

function makeCanvas(width = 420, height = 230) {
  const calls = [];
  const context = new Proxy({}, {
    get(target, key) {
      if (key === 'measureText') return text => ({ width: text.length * 6 });
      if (key in target) return target[key];
      return (...args) => calls.push([key, ...args]);
    },
  });
  const win = new Surface(), body = new Surface(), canvas = new Surface();
  const callbacks = new Map();
  let next = 0;
  Object.assign(win, {
    devicePixelRatio: 2, innerWidth: 800, innerHeight: 600,
    requestAnimationFrame(fn) { callbacks.set(++next, fn); return next; },
    cancelAnimationFrame(id) { callbacks.delete(id); },
  });
  canvas.ownerDocument = { body, defaultView: win, createElement: () => new Surface() };
  canvas.getContext = () => context;
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width, height });
  function fire(type, fields = {}) {
    const e = Object.assign(new Event(type, { cancelable: true }), fields);
    canvas.dispatchEvent(e);
    return e;
  }
  function click(x, y) {
    fire('pointerdown', { button: 0, pointerId: 1, clientX: x, clientY: y });
    fire('pointerup', { button: 0, pointerId: 1, clientX: x, clientY: y });
  }
  return { canvas, body, win, calls, fire, click };
}

test('durations remain in microseconds and colors use deterministic labels', () => {
  assert.equal(formatFlameTime(0), '0 µs');
  assert.equal(formatFlameTime(500), '500 µs');
  assert.equal(formatFlameTime(1250), '1.25 ms');
  assert.equal(formatFlameTime(2_300_000), '2.3 s');
  assert.match(flameColor('paint', 'browser'), /^#[0-9a-f]{6}$/);
  assert.equal(flameColor('paint', 'browser'), flameColor('paint', 'browser'));
});

test('DPR backing, nested hit testing, markers, literal tooltip text and cleanup', () => {
  const ui = makeCanvas();
  const hits = [];
  ui.canvas.setAttribute('aria-label', 'Custom name');
  const api = mountFlame(ui.canvas, { onSelect: (item, lane) => hits.push([item.id, lane.id]) });
  api.setData(fixture);
  assert.deepEqual([ui.canvas.width, ui.canvas.height], [840, 460]);
  assert.equal(ui.canvas.getAttribute('aria-label'), 'Custom name');
  ui.click(153, 110);
  ui.click(90, 65);
  ui.click(310, 157);
  assert.deepEqual(hits, [[2, 'A'], [3, 'A'], [1, 'B']]);
  ui.fire('pointermove', { clientX: 153, clientY: 110, pointerType: 'mouse' });
  const tip = ui.body.children.find(e => e.getAttribute('role') === 'tooltip');
  assert.ok(tip.textContent.includes('<img src=x>'));
  assert.equal(tip.style.display, 'block');
  api.destroy();
  ui.click(150, 110);
  assert.equal(hits.length, 3);
  assert.ok(ui.body.children.every(e => e.removed));
  assert.equal(ui.canvas.getAttribute('tabindex'), null);
  assert.equal(ui.canvas.getAttribute('aria-describedby'), null);
  assert.equal(ui.canvas.getAttribute('aria-label'), 'Custom name');
});

test('drag ranges are order-independent; external windows never echo and keyboard Home resets the range', () => {
  const ui = makeCanvas();
  const changes = [];
  const api = mountFlame(ui.canvas, { onWindow: view => changes.push(view) });
  api.setData(fixture);
  ui.fire('pointerdown', { button: 0, pointerId: 2, clientX: 310, clientY: 100 });
  ui.fire('pointerup', { pointerId: 2, clientX: 110, clientY: 100 });
  assert.deepEqual(changes.at(-1), { start: 25, end: 75 });
  api.setWindow(-50, -30);
  assert.equal(changes.length, 1);
  ui.fire('keydown', { key: 'ArrowRight', shiftKey: true });
  assert.deepEqual(changes.at(-1), { start: 5, end: 25 });
  ui.fire('keydown', { key: 'Home' });
  assert.deepEqual(changes.at(-1), { start: 0, end: 100 });
  ui.fire('keydown', { key: '+' });
  assert.deepEqual(changes.at(-1), { start: 25, end: 75 });
  assert.throws(() => api.setWindow(NaN, 2), /finite/);
  api.destroy();
});

test('explicit lane selection disambiguates duplicate IDs and hidden lanes cannot receive keyboard focus', () => {
  const ui = makeCanvas();
  const results = [];
  const api = mountFlame(ui.canvas, { onSelect: (item, lane) => results.push([item.id, lane.id]) });
  api.setData(fixture, { selectedId: { laneId: 'B', id: '1' } });
  ui.fire('keydown', { key: 'ArrowLeft' });
  assert.deepEqual(results.pop(), [2, 'A']);
  api.setData(fixture, { laneIds: new Set(['B']) });
  ui.fire('keydown', { key: 'ArrowRight' });
  assert.deepEqual(results.pop(), [1, 'B']);
  api.setData(fixture, { laneIds: [] });
  ui.fire('keydown', { key: 'ArrowRight' });
  assert.equal(results.length, 0);
  assert.ok(ui.calls.some(([fn, text]) => fn === 'fillText' && text === '没有可显示的轨道'));
  api.destroy();
});

test('50,000 calls cull to CSS pixels and a short matching event survives dense aggregation', () => {
  const ui = makeCanvas();
  const results = [];
  const api = mountFlame(ui.canvas, { onSelect: item => results.push(item.id) });
  const events = Array.from({ length: 50_000 }, (_, i) => span(i, i, i + 1, 0, i === 25_001 ? 'needle' : 'busy'));
  const trace = { lanes: [{ id: 'dense', name: 'Dense', events, markers: [] }], bounds: { start: 0, end: 50_000 } };
  ui.calls.length = 0;
  api.setData(trace, { highlight: 'needle' });
  assert.ok(ui.calls.filter(c => c[0] === 'fillRect').length < 450, 'Dense calls must be aggregated at this width.');
  // The search match belongs to the pixel at x = 210.008, not just the
  // furthest-reaching event in that pixel. It must remain visible/selectable.
  ui.click(210.4, 66);
  assert.deepEqual(results, [25_001]);
  ui.calls.length = 0;
  api.setWindow(49_996, 50_000);
  assert.ok(ui.calls.filter(c => c[0] === 'fillRect').length < 12);
  api.destroy();
});

test('50,000 nested depths draw only the rows that fit vertically', () => {
  const ui = makeCanvas(420, 230);
  const api = mountFlame(ui.canvas);
  const n = 50_000;
  const events = Array.from({ length: n }, (_, i) => span(i, i, 2 * n - i, i));
  ui.calls.length = 0;
  api.setData({ lanes: [{ id: 'deep', name: 'Deep', events, markers: [] }], bounds: { start: 0, end: 2 * n } });
  assert.ok(ui.calls.filter(c => c[0] === 'fillRect').length < 16);
  ui.calls.length = 0;
  assert.equal(ui.fire('wheel', { deltaY: 10_000_000, deltaX: 0, deltaMode: 0 }).defaultPrevented, true);
  assert.ok(ui.calls.filter(c => c[0] === 'fillRect').length < 16);
  assert.equal(ui.fire('wheel', { deltaY: 100, deltaX: 0, deltaMode: 0 }).defaultPrevented, false);
  api.destroy();
});

test('instant-only and large-timestamp views retain finite drawing coordinates', () => {
  const ui = makeCanvas();
  const api = mountFlame(ui.canvas);
  const time = 2 ** 50;
  api.setData({ bounds: { start: time, end: time }, lanes: [
    { id: 'i', name: 'instants', events: [], markers: [{ id: 4, time, name: 'ping' }] },
  ] });
  api.setWindow(time, time);
  ui.fire('keydown', { key: '+' });
  assert.ok(ui.calls.every(call => call.every(arg => typeof arg !== 'number' || Number.isFinite(arg))));
  api.destroy();
});

test('Chromium draws colored bars, selects by pointer and keyboard, and reports a real drag zoom', async t => {
  let chromium;
  try { ({ chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright')); }
  catch { t.skip('Install optional Playwright to run the headless browser check.'); return; }
  let browser;
  try { browser = await chromium.launch({ headless: true, executablePath: process.env.BROWSER_BIN || undefined }); }
  catch (error) {
    if (process.env.BROWSER_BIN || process.env.PLAYWRIGHT_MODULE) throw error;
    t.skip('Install Playwright Chromium or set BROWSER_BIN.'); return;
  }
  const module = await readFile(new URL('../lib/flame.mjs', import.meta.url));
  const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0}canvas{width:420px;height:230px;display:block}</style>
    <canvas id="plot"></canvas><script type="module">
      import {mountFlame} from '/flame.mjs';
      window.hits=[];window.zooms=[];
      const plot=document.querySelector('canvas');
      window.api=mountFlame(plot,{onSelect:(item,lane)=>hits.push([item.id,lane.id]),onWindow:v=>zooms.push(v)});
      api.setData(${JSON.stringify(fixture).replaceAll('<','\\u003c')}); window.ready=true;
    </script>`;
  const server = createServer((req, res) => {
    if (req.url === '/flame.mjs') { res.setHeader('Content-Type', 'text/javascript'); res.end(module); }
    else if (req.url === '/') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(html); }
    else { res.statusCode = 404; res.end(); }
  });
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const page = await browser.newPage({ deviceScaleFactor: 2, viewport: { width: 500, height: 270 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('http://127.0.0.1:' + server.address().port);
    await page.waitForFunction(() => window.ready);
    const pixels = await page.locator('canvas').evaluate(c => {
      const pix = c.getContext('2d').getImageData(284, 210, 1, 1).data;
      return { width: c.width, height: c.height, pixel: [...pix] };
    });
    assert.equal(pixels.width, 840); assert.equal(pixels.height, 460);
    assert.ok(pixels.pixel[0] > 80 && pixels.pixel[3] === 255, 'The nested span visibly covers this pixel.');
    await page.mouse.move(150, 110);
    const tip = page.getByRole('tooltip');
    assert.match(await tip.textContent(), /<img src=x>/);
    assert.equal(await tip.locator('img').count(), 0);
    await page.mouse.click(150, 110); await page.keyboard.press('ArrowRight');
    assert.deepEqual(await page.evaluate(() => hits), [[2, 'A'], [1, 'B']]);
    await page.mouse.move(110, 120); await page.mouse.down(); await page.mouse.move(310, 120, { steps: 8 }); await page.mouse.up();
    assert.deepEqual(await page.evaluate(() => zooms.at(-1)), { start: 25, end: 75 });
    await page.keyboard.press('Home');
    assert.deepEqual(await page.evaluate(() => zooms.at(-1)), { start: 0, end: 100 });
    await page.locator('canvas').evaluate(c => { c.style.width = '350px'; });
    await page.waitForFunction(() => document.querySelector('canvas').width === 700);
    if (process.env.TRACETRELLIS_FLAME_SCREENSHOT_DIR) {
      await mkdir(process.env.TRACETRELLIS_FLAME_SCREENSHOT_DIR, { recursive: true });
      await page.locator('canvas').screenshot({ path: join(process.env.TRACETRELLIS_FLAME_SCREENSHOT_DIR, 'flame-interaction.png') });
    }
    await page.evaluate(() => api.destroy());
    assert.equal(await page.getByRole('tooltip').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    if (server.listening) await new Promise(done => server.close(done));
  }
});
