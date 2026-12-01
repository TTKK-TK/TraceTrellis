/** Interactive flame chart for normalized TraceTrellis traces. All times are µs. */
const axisHeight = 31;
const rowHeight = 23;
const pad = 10;
const palette = ['#97babb', '#e6bc77', '#a3ba88', '#a6a2d0', '#d99581', '#80acc7', '#d0abcb', '#a7c3a6'];
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
let surfaceCount = 0;

export function flameColor(name = '', category = '') {
  let hash = 2166136261;
  for (const char of `${category}\u0000${name}`) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  return palette[(hash >>> 0) % palette.length];
}

export function formatFlameTime(us) {
  const magnitude = Math.abs(us);
  if (magnitude >= 1e6) return Number((us / 1e6).toFixed(3)) + ' s';
  if (magnitude >= 1000) return Number((us / 1000).toFixed(3)) + ' ms';
  return Number(us.toFixed(3)) + ' µs';
}

function lower(array, value, from = 0, to = array.length) {
  while (from < to) {
    const mid = Math.floor((from + to) / 2);
    if (array[mid] < value) from = mid + 1; else to = mid;
  }
  return from;
}

function upper(array, value, from = 0, to = array.length) {
  while (from < to) {
    const mid = Math.floor((from + to) / 2);
    if (array[mid] <= value) from = mid + 1; else to = mid;
  }
  return from;
}

const eventTime = item => item.start ?? item.time;
const eventEnd = item => item.end ?? item.time;

function makeRow(lane, items, kind) {
  items.sort((a, b) => eventTime(a) - eventTime(b) || eventEnd(a) - eventEnd(b));
  const starts = Float64Array.from(items, eventTime);
  const ends = Float64Array.from(items, eventEnd);
  const maxEnds = new Float64Array(items.length);
  let highest = -Infinity;
  for (let i = 0; i < items.length; i++) maxEnds[i] = highest = Math.max(highest, ends[i]);
  // If many calls start in one display pixel, keep the furthest-reaching call.
  // Range maximum allows a whole bucket to be skipped in logarithmic time.
  let size = 1;
  while (size < items.length) size *= 2;
  const tree = new Int32Array(size * 2).fill(-1);
  function winner(a, b) {
    if (a < 0) return b;
    if (b < 0) return a;
    return ends[a] >= ends[b] ? a : b;
  }
  for (let i = 0; i < items.length; i++) tree[size + i] = i;
  for (let i = size - 1; i; i--) tree[i] = winner(tree[i * 2], tree[i * 2 + 1]);
  function representative(left, right) {
    let best = -1;
    for (left += size, right += size; left < right; left >>= 1, right >>= 1) {
      if (left & 1) best = winner(best, tree[left++]);
      if (right & 1) best = winner(best, tree[--right]);
    }
    return best;
  }
  return { items, lane, kind, starts, maxEnds, representative };
}

function indexLane(lane) {
  const grouped = new Map();
  for (const event of lane.events) {
    const depth = event.depth;
    if (!grouped.has(depth)) grouped.set(depth, []);
    grouped.get(depth).push(event);
  }
  const rows = [{ lane, kind: 'lane' }];
  if (lane.markers?.length) rows.push(makeRow(lane, [...lane.markers], 'marker'));
  for (const depth of [...grouped.keys()].sort((a, b) => a - b)) rows.push(makeRow(lane, grouped.get(depth), 'event'));
  return rows;
}

function eachVisible(row, view, pixels, draw) {
  const first = lower(row.maxEnds, view.start);
  const last = upper(row.starts, view.end);
  if (last - first <= pixels * 2) {
    for (let i = first; i < last; i++) if (eventEnd(row.items[i]) >= view.start) draw(row.items[i]);
    return;
  }
  const timePerPixel = (view.end - view.start) / pixels;
  for (let i = first; i < last;) {
    const column = Math.max(0, Math.floor((row.starts[i] - view.start) / timePerPixel));
    const next = lower(row.starts, view.start + (column + 1) * timePerPixel, i + 1, last);
    const item = row.items[row.representative(i, next)];
    if (eventEnd(item) >= view.start) draw(item);
    i = next;
  }
}

function boundedWindow(start, end, bounds) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw new RangeError('Window times must be finite.');
  if (start > end) [start, end] = [end, start];
  const full = bounds.end - bounds.start;
  const precision = Math.max(Math.abs(bounds.start), Math.abs(bounds.end)) * Number.EPSILON * 4;
  const minimum = Math.min(full, Math.max(0.001, full * 1e-9, precision));
  const span = clamp(end - start, minimum, full);
  start = clamp(start + ((end - start) - span) / 2, bounds.start, bounds.end - span);
  return { start, end: start + span };
}

function axisTicks(view, origin, width) {
  const target = (view.end - view.start) / Math.max(1, width / 102);
  const unit = 10 ** Math.floor(Math.log10(target));
  const spacing = ([1, 2, 5, 10].find(n => n * unit >= target) ?? 10) * unit;
  const begin = Math.ceil((view.start - origin) / spacing - 1e-10);
  const end = Math.floor((view.end - origin) / spacing + 1e-10);
  const values = [];
  for (let i = begin; i <= end && values.length < 200; i++) values.push(origin + i * spacing);
  return values;
}

export function mountFlame(canvas, { onSelect = () => {}, onWindow = () => {} } = {}) {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D is unavailable.');
  const doc = canvas.ownerDocument;
  const win = doc.defaultView;
  const listeners = [];
  const previous = new Map(['tabindex', 'role', 'aria-label', 'aria-describedby'].map(name => [name, canvas.getAttribute(name)]));
  const oldTouch = canvas.style.touchAction;
  // Vertical touch movement scrolls the document; horizontal drags select time.
  canvas.style.touchAction = 'pan-y';
  if (!canvas.hasAttribute('tabindex')) canvas.setAttribute('tabindex', '0');
  if (!canvas.hasAttribute('role')) canvas.setAttribute('role', 'group');
  if (!canvas.hasAttribute('aria-label')) canvas.setAttribute('aria-label', '性能火焰图');
  const instructions = doc.createElement('span');
  instructions.id = 'trace-flame-instructions-' + (++surfaceCount);
  instructions.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;';
  instructions.textContent = '左右键选择事件；加减键缩放；Shift 加左右键平移；上下键滚动轨道；Home 显示完整时间。';
  canvas.setAttribute('aria-describedby', [previous.get('aria-describedby'), instructions.id].filter(Boolean).join(' '));
  const live = doc.createElement('span');
  live.style.cssText = instructions.style.cssText;
  live.setAttribute('aria-live', 'polite');
  const tip = doc.createElement('div');
  tip.setAttribute('role', 'tooltip');
  tip.style.cssText = 'display:none;position:fixed;pointer-events:none;z-index:1000;max-width:min(300px,90vw);overflow-wrap:anywhere;white-space:pre-line;padding:8px 10px;border:1px solid #53636a;border-radius:5px;background:#202a30;color:#edf3ed;font:12px/1.5 system-ui,sans-serif;';
  doc.body.append(instructions, live, tip);

  let data = null;
  let indexed = [];
  let visible = [];
  let rows = [];
  let navigation = [];
  let times = [];
  let byLane = new Map();
  let bounds = { start: 0, end: 1 };
  let view = { ...bounds };
  let width = 1;
  let height = 1;
  let scroll = 0;
  let hits = new Map();
  let matchedRows = new Map();
  let selected = null;
  let query = '';
  let drag = null;
  let dead = false;
  let frame = 0;
  const colors = new Map();

  function listen(target, type, fn, options) {
    target.addEventListener(type, fn, options);
    listeners.push(() => target.removeEventListener(type, fn, options));
  }
  function plotWidth() { return Math.max(1, width - 2 * pad); }
  function xAt(time) { return pad + (time - view.start) / (view.end - view.start) * plotWidth(); }
  function timeAt(x) { return view.start + clamp((x - pad) / plotWidth(), 0, 1) * (view.end - view.start); }
  function maxScroll() { return Math.max(0, rows.length * rowHeight - Math.max(1, height - axisHeight)); }
  function note(item) {
    if (item.time !== undefined && item.start === undefined) return '标记 · +' + formatFlameTime(item.time - bounds.start);
    return '+' + formatFlameTime(item.start - bounds.start) + '  ·  ' + formatFlameTime(item.end - item.start) +
      (Number.isFinite(item.self) ? '  ·  自用 ' + formatFlameTime(item.self) : '');
  }
  function indexRows() {
    rows = visible.flatMap(laneIndex => laneIndex.rows);
    byLane = new Map();
    navigation = [];
    rows.forEach((row, rowIndex) => {
      if (row.kind === 'lane') { byLane.set(row.lane.id, new Map()); return; }
      for (const item of row.items) {
        const hit = { item, lane: row.lane, row: rowIndex };
        byLane.get(row.lane.id).set(String(item.id), hit);
        navigation.push(hit);
      }
    });
    navigation.sort((a, b) => eventTime(a.item) - eventTime(b.item) || a.row - b.row);
    navigation.forEach((hit, i) => { hit.position = i; });
    times = Float64Array.from(navigation, hit => eventTime(hit.item));
    scroll = clamp(scroll, 0, maxScroll());
  }
  function selection(id) {
    if (id == null) return null;
    if (typeof id === 'object') return byLane.get(id.laneId)?.get(String(id.id)) ?? null;
    for (const items of byLane.values()) if (items.has(String(id))) return items.get(String(id));
    return null;
  }
  function matches(item) {
    return (String(item.name) + ' ' + String(item.category ?? '')).toLowerCase().includes(query);
  }
  function indexMatches() {
    matchedRows = new Map();
    if (!query) return;
    for (const row of rows) {
      if (row.kind === 'lane') continue;
      const found = row.items.filter(matches);
      if (found.length && found.length !== row.items.length) matchedRows.set(row, makeRow(row.lane, found, row.kind));
    }
  }
  function schedule() {
    if (!frame && !dead) frame = win.requestAnimationFrame(() => { frame = 0; draw(); });
  }
  function hideTip() { tip.style.display = 'none'; }
  function setView(start, end, notify = false) {
    const next = boundedWindow(start, end, bounds);
    if (next.start === view.start && next.end === view.end) return;
    view = next;
    hideTip();
    draw();
    if (notify) {
      live.textContent = '时间范围：' + formatFlameTime(view.start - bounds.start) + ' 至 ' + formatFlameTime(view.end - bounds.start);
      onWindow({ ...view });
    }
  }
  function zoom(factor, ratio = 0.5) {
    const span = view.end - view.start;
    const center = view.start + span * ratio;
    setView(center - span * factor * ratio, center + span * factor * (1 - ratio), true);
  }
  function pan(fraction) {
    const step = (view.end - view.start) * fraction;
    setView(view.start + step, view.end + step, true);
  }
  function color(item) {
    const key = String(item.category ?? '') + '\u0000' + item.name;
    if (!colors.has(key)) colors.set(key, flameColor(item.name, item.category));
    return colors.get(key);
  }
  function textLine(text, x, y, available, fill) {
    if (available < 15) return;
    ctx.fillStyle = fill;
    // Clipping the actual text preserves glyph proportions across scripts.
    ctx.save();
    ctx.beginPath(); ctx.rect(x, y - 9, available, 18); ctx.clip();
    ctx.fillText(String(text).slice(0, 160), x, y);
    ctx.restore();
  }
  function paintItem(row, rowIndex, item, y, record = true) {
    const left = clamp(xAt(eventTime(item)), pad, width - pad);
    const right = clamp(xAt(eventEnd(item)), pad, width - pad);
    const match = query && matches(item);
    const active = !!selected && selected.lane.id === row.lane.id && selected.item.id === item.id;
    ctx.globalAlpha = query && !match && !active ? 0.34 : 1;
    ctx.fillStyle = color(item);
    const w = Math.max(1, right - left - 0.7);
    const top = y + 2;
    if (row.kind === 'marker') {
      const center = y + rowHeight / 2;
      ctx.beginPath(); ctx.moveTo(left, center - 5); ctx.lineTo(left + 5, center);
      ctx.lineTo(left, center + 5); ctx.lineTo(left - 5, center); ctx.closePath(); ctx.fill();
      if (active || match) { ctx.strokeStyle = '#ffefc2'; ctx.lineWidth = 2; ctx.stroke(); }
    } else {
      ctx.fillRect(left, top, w, rowHeight - 4);
      if (active || match) {
        ctx.strokeStyle = active ? '#fff0bd' : '#f5d68d'; ctx.lineWidth = active ? 2 : 1;
        ctx.strokeRect(left + 0.5, top + 0.5, Math.max(0, w - 1), rowHeight - 5);
      }
      if (w > 33) textLine(item.name, left + 5, y + rowHeight / 2, w - 10, '#14242a');
    }
    ctx.globalAlpha = 1;
    if (record) {
      if (!hits.has(rowIndex)) hits.set(rowIndex, []);
      hits.get(rowIndex).push({ left: row.kind === 'marker' ? left - 6 : left,
        right: row.kind === 'marker' ? left + 6 : left + w, hit: byLane.get(row.lane.id).get(String(item.id)) });
    }
  }
  function draw() {
    if (dead) return;
    const rect = canvas.getBoundingClientRect();
    width = Math.max(1, rect.width); height = Math.max(1, rect.height);
    const dpr = clamp(win.devicePixelRatio || 1, 1, 3);
    const pw = Math.max(1, Math.round(width * dpr)), ph = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== pw) canvas.width = pw;
    if (canvas.height !== ph) canvas.height = ph;
    ctx.setTransform(pw / width, 0, 0, ph / height, 0, 0);
    ctx.globalAlpha = 1; ctx.textBaseline = 'middle'; ctx.font = '11px system-ui,sans-serif';
    ctx.fillStyle = '#131a20'; ctx.fillRect(0, 0, width, height);
    hits = new Map();
    if (width <= 2 * pad || height <= axisHeight) return;
    const ticks = axisTicks(view, bounds.start, plotWidth());
    ctx.lineWidth = 1;
    ctx.strokeStyle = '#2a353b';
    ctx.beginPath();
    for (const time of ticks) {
      const x = Math.round(xAt(time)) + 0.5;
      ctx.moveTo(x, axisHeight - 5); ctx.lineTo(x, height);
    }
    ctx.stroke();
    scroll = clamp(scroll, 0, maxScroll());
    const first = Math.floor(scroll / rowHeight);
    const last = Math.min(rows.length, Math.ceil((scroll + height - axisHeight) / rowHeight));
    ctx.save(); ctx.beginPath(); ctx.rect(0, axisHeight, width, height - axisHeight); ctx.clip();
    for (let i = first; i < last; i++) {
      const y = axisHeight + i * rowHeight - scroll, row = rows[i];
      if (row.kind === 'lane') {
        ctx.fillStyle = '#202b32'; ctx.fillRect(0, y, width, rowHeight);
        ctx.font = '600 11px system-ui,sans-serif';
        textLine(row.lane.name || String(row.lane.id), pad, y + rowHeight / 2, width - 2 * pad, '#dbe7e2');
        ctx.font = '11px system-ui,sans-serif';
      } else {
        eachVisible(row, view, Math.ceil(plotWidth()), item => paintItem(row, i, item, y));
        const highlighted = matchedRows.get(row);
        if (highlighted) eachVisible(highlighted, view, Math.ceil(plotWidth()), item => paintItem(row, i, item, y));
        // A selected short call may share one pixel with a longer neighbor.
        if (selected?.row === i && eventEnd(selected.item) >= view.start && eventTime(selected.item) <= view.end) {
          paintItem(row, i, selected.item, y);
        }
      }
    }
    if (!rows.length) textLine('没有可显示的轨道', pad, axisHeight + rowHeight, width - 2 * pad, '#a2b3b7');
    ctx.restore();
    ctx.font = '10px ui-monospace,Consolas,monospace';
    for (const time of ticks) {
      const x = xAt(time), label = formatFlameTime(time - bounds.start);
      const length = ctx.measureText(label).width;
      const left = clamp(x + 3, pad, Math.max(pad, width - pad - length));
      ctx.fillStyle = '#b5c4c3'; ctx.fillText(label, left, axisHeight / 2);
    }
    if (maxScroll() > 0) {
      const space = height - axisHeight;
      const size = Math.min(space, Math.max(12, space * space / (rows.length * rowHeight)));
      ctx.fillStyle = '#6b7a80'; ctx.fillRect(width - 3, axisHeight + scroll / maxScroll() * (space - size), 2, size);
    }
    if (drag && Math.abs(drag.x - drag.start) >= 5) {
      ctx.fillStyle = 'rgba(178,215,169,.22)';
      ctx.fillRect(Math.min(drag.x, drag.start), 0, Math.abs(drag.x - drag.start), height);
    }
  }
  function point(event) {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }
  function hitAt(x, y) {
    if (y < axisHeight) return null;
    const row = Math.floor((y - axisHeight + scroll) / rowHeight);
    // Reverse paint order makes an explicitly selected subpixel representative clickable.
    const line = hits.get(row) ?? [];
    for (let i = line.length - 1; i >= 0; i--) {
      const h = line[i];
      if (h.left <= x && x <= h.right) return h.hit;
    }
    return null;
  }
  function choose(hit) {
    if (!hit) return;
    selected = hit;
    const y = hit.row * rowHeight;
    if (y < scroll) scroll = y;
    else if (y + rowHeight > scroll + height - axisHeight) scroll = clamp(y + rowHeight - height + axisHeight, 0, maxScroll());
    const start = eventTime(hit.item), end = eventEnd(hit.item);
    if (end < view.start || start > view.end) {
      const span = view.end - view.start;
      setView(start - span * 0.2, start + span * 0.8, true);
    }
    live.textContent = hit.lane.name + ' · ' + hit.item.name + ' · ' + note(hit.item);
    draw();
    onSelect(hit.item, hit.lane);
  }
  function pointerMove(event) {
    const { x, y } = point(event);
    if (drag) {
      if (drag.id !== event.pointerId) return;
      drag.x = clamp(x, pad, width - pad); schedule(); return;
    }
    const hit = hitAt(x, y);
    if (!hit || event.pointerType === 'touch') { hideTip(); return; }
    tip.textContent = hit.item.name + '\n' + hit.lane.name + ' · ' + note(hit.item);
    tip.style.display = 'block';
    const rect = tip.getBoundingClientRect();
    tip.style.left = Math.max(4, Math.min(event.clientX + 12, win.innerWidth - rect.width - 5)) + 'px';
    tip.style.top = Math.max(4, Math.min(event.clientY + 12, win.innerHeight - rect.height - 5)) + 'px';
  }
  listen(canvas, 'pointerdown', event => {
    if (event.button !== 0 || drag) return;
    const { x } = point(event);
    const start = clamp(x, pad, width - pad);
    drag = { id: event.pointerId, start, x: start };
    canvas.setPointerCapture?.(event.pointerId); hideTip();
  });
  listen(canvas, 'pointermove', pointerMove);
  listen(canvas, 'pointerup', event => {
    if (!drag || drag.id !== event.pointerId) return;
    const { x, y } = point(event);
    const start = drag.start; drag = null;
    if (canvas.hasPointerCapture?.(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
    if (Math.abs(x - start) >= 5) setView(timeAt(start), timeAt(x), true);
    else choose(hitAt(x, y));
    schedule();
  });
  const cancelDrag = () => { drag = null; hideTip(); schedule(); };
  listen(canvas, 'pointercancel', cancelDrag);
  listen(canvas, 'lostpointercapture', cancelDrag);
  listen(canvas, 'pointerleave', hideTip);
  listen(canvas, 'blur', hideTip);
  listen(canvas, 'wheel', event => {
    const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1;
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      zoom(Math.exp(clamp(event.deltaY * units / 350, -1, 1)), clamp((point(event).x - pad) / plotWidth(), 0, 1));
    } else if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      event.preventDefault(); pan((event.deltaX || event.deltaY) * units / plotWidth());
    } else {
      const next = clamp(scroll + event.deltaY * units, 0, maxScroll());
      if (next !== scroll) { event.preventDefault(); scroll = next; hideTip(); draw(); }
    }
  }, { passive: false });
  listen(canvas, 'keydown', event => {
    switch (event.key) {
      case 'Home': setView(bounds.start, bounds.end, true); break;
      case '+': case '=': zoom(0.5); break;
      case '-': case '_': zoom(2); break;
      case 'ArrowLeft': case 'ArrowRight': {
        const delta = event.key === 'ArrowRight' ? 1 : -1;
        if (event.shiftKey) pan(delta * 0.25);
        else if (navigation.length) {
          const index = selected ? selected.position + delta :
            delta > 0 ? lower(times, view.start) : upper(times, view.end) - 1;
          choose(navigation[clamp(index, 0, navigation.length - 1)]);
        }
        break;
      }
      case 'ArrowUp': case 'ArrowDown':
        scroll = clamp(scroll + (event.key === 'ArrowDown' ? rowHeight : -rowHeight), 0, maxScroll()); draw(); break;
      case 'Escape': cancelDrag(); break;
      default: return;
    }
    event.preventDefault();
  });
  const observer = win.ResizeObserver ? new win.ResizeObserver(schedule) : null;
  observer?.observe(canvas);
  listen(win, 'resize', schedule);
  draw();
  return {
    setData(trace, options = {}) {
      if (dead) return;
      if (trace == null) throw new TypeError('Expected a normalized trace.');
      const changed = data !== trace;
      if (changed) {
        if (!trace || !Array.isArray(trace.lanes) || !Number.isFinite(trace.bounds?.start) ||
            !Number.isFinite(trace.bounds?.end) || trace.bounds.end < trace.bounds.start) throw new TypeError('Invalid normalized trace.');
        const start = trace.bounds.start;
        bounds = { start, end: trace.bounds.end === start ? start + 1 : trace.bounds.end };
        indexed = trace.lanes.map(lane => ({ lane, rows: indexLane(lane) }));
        data = trace; view = { ...bounds }; scroll = 0; colors.clear(); selected = null;
      }
      const allowed = options.laneIds == null ? null : new Set(typeof options.laneIds === 'string' ? [options.laneIds] : options.laneIds);
      const lanes = allowed ? indexed.filter(entry => allowed.has(entry.lane.id)) : indexed;
      const changedRows = changed || lanes.length !== visible.length || lanes.some((l, i) => l !== visible[i]);
      if (changedRows) {
        const before = selected && { laneId: selected.lane.id, id: selected.item.id };
        visible = lanes; indexRows(); selected = selection(before);
      }
      if ('selectedId' in options) selected = selection(options.selectedId);
      const nextQuery = String(options.highlight ?? '').trim().toLowerCase();
      if (changedRows || nextQuery !== query) { query = nextQuery; indexMatches(); }
      if (options.start !== undefined || options.end !== undefined) {
        view = boundedWindow(options.start ?? view.start, options.end ?? view.end, bounds);
      }
      hideTip(); draw();
    },
    setWindow(start, end) { if (!dead) setView(start, end); },
    destroy() {
      if (dead) return;
      dead = true; observer?.disconnect();
      if (frame) win.cancelAnimationFrame(frame);
      for (const remove of listeners) remove();
      for (const [name, value] of previous) {
        if (value === null) canvas.removeAttribute(name); else canvas.setAttribute(name, value);
      }
      canvas.style.touchAction = oldTouch;
      for (const item of [instructions, live, tip]) item.remove();
      data = null; indexed = []; rows = []; navigation = []; hits.clear(); matchedRows.clear(); visible = []; times = [];
      byLane.clear(); colors.clear(); selected = null;
    },
  };
}
