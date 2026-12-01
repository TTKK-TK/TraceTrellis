import { compareTraces } from './lib/compare.mjs';
import { mountFlame } from './lib/flame.mjs';
import { buildReport, csvReport } from './lib/report.mjs';

const el = (id) => document.getElementById(id);
const node = (tag, text) => {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  return e;
};
const state = {
  A: {},
  B: {},
  active: 'A',
  window: [0, 1],
  selection: null,
  query: '',
  limit: 50,
  comparison: null,
  visible: [],
};
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const units = (value) => {
  if (!Number.isFinite(value)) return '—';
  const size = Math.abs(value);
  if (size < 1000) return number.format(value) + ' µs';
  if (size < 1e6) return number.format(value / 1000) + ' ms';
  return number.format(value / 1e6) + ' s';
};
const signed = (value) => (value > 0 ? '+' : '') + units(value);
const direction = (value) => (value > 0 ? 'slower' : value < 0 ? 'faster' : '');
function feedback(message, error = false) {
  el('status').textContent = message;
  el('status').classList.toggle('error', error);
}
function filter(side) {
  const slot = state[side];
  const span = slot.trace.bounds.end - slot.trace.bounds.start;
  return {
    ...(slot.laneId ? { laneIds: [slot.laneId] } : {}),
    start: slot.trace.bounds.start + span * state.window[0],
    end: slot.trace.bounds.start + span * state.window[1],
  };
}
function detail(event, lane) {
  state.selection = event ? { id: event.id, laneId: lane.id } : null;
  el('eventDetail').textContent = event
    ? [
        lane.threadName,
        event.name,
        '相对起点 ' + units((event.start ?? event.time) - state[state.active].trace.bounds.start),
        event.duration === undefined
          ? '即时标记'
          : '总耗时 ' + units(event.duration) + ' · 自耗时 ' + units(event.self),
      ].join('  /  ')
    : '选择一个色块，查看事件的总耗时与自耗时。';
}
function setWindow(lo, hi) {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return;
  const left = Math.min(0.999, Math.max(0, lo));
  const right = Math.min(1, Math.max(left + 0.001, hi));
  state.window = [left, right];
  state.limit = 50;
  render();
}
const flame = mountFlame(el('flame'), {
  onSelect: (event, lane) => detail(event, lane),
  onWindow: ({ start, end }) => {
    const bounds = state[state.active].trace?.bounds;
    if (bounds && bounds.end > bounds.start)
      setWindow(
        (start - bounds.start) / (bounds.end - bounds.start),
        (end - bounds.start) / (bounds.end - bounds.start)
      );
  },
});
function draw() {
  const slot = state[state.active];
  if (!slot.trace) return;
  flame.setData(slot.trace, {
    ...filter(state.active),
    selectedId: state.selection || null,
    highlight: state.query,
  });
}
function renderRows() {
  if (!state.comparison) return;
  const q = state.query.trim().toLocaleLowerCase();
  const rows = state.comparison.rows.filter(
    (r) => !q || (r.name + ' ' + r.category).toLocaleLowerCase().includes(q)
  );
  const sort = el('sort').value;
  if (sort === 'slower') rows.sort((a, b) => b.delta.self - a.delta.self);
  if (sort === 'faster') rows.sort((a, b) => a.delta.self - b.delta.self);
  if (sort === 'self') rows.sort((a, b) => b.candidate.self - a.candidate.self);
  state.visible = rows;
  const fragment = document.createDocumentFragment();
  for (const row of rows.slice(0, state.limit)) {
    const tr = node('tr'),
      identity = node('td'),
      focus = node('button', row.name);
    focus.type = 'button';
    focus.title = '在火焰图中高亮同名事件';
    focus.onclick = () => {
      el('search').value = row.name;
      state.query = row.name;
      state.limit = 50;
      renderRows();
      draw();
    };
    identity.append(focus, node('small', row.category || '未分类'));
    tr.append(identity);
    for (const text of [units(row.baseline.self), units(row.candidate.self)])
      tr.append(node('td', text));
    const delta = node('td', signed(row.delta.self));
    delta.className = direction(row.delta.self);
    tr.append(delta);
    tr.append(
      node('td', row.baseline.calls + ' / ' + row.candidate.calls),
      node('td', units(row.candidate.p95))
    );
    fragment.append(tr);
  }
  if (!rows.length) {
    const tr = node('tr'),
      td = node('td', '当前筛选下没有事件。');
    td.colSpan = 6;
    tr.append(td);
    fragment.append(tr);
  }
  el('rows').replaceChildren(fragment);
  el('rowCount').textContent = rows.length + ' 项';
  el('more').hidden = rows.length <= state.limit;
}
function diagnostic(side) {
  const d = state[side].trace.diagnostics;
  if (d.v8) {
    const s = d.v8;
    const missing = s.leadingUs + s.trailingUs + s.longGapUs + s.unknownRootUs;
    return side + '：V8 采样 ' + s.samples + ' 次，重建 ' + d.complete + ' 个连续栈片段。' +
      '已归入函数 ' + units(s.attributedUs) + '，空闲 ' + units(s.idleUs) + '，未归因 ' + units(missing) + '。';
  }
  const skipped = Object.values(d.ignored || {}).reduce((sum, x) => sum + x, 0);
  return (
    side +
    '：' +
    d.input +
    ' 条输入，' +
    (d.complete + d.paired) +
    ' 个耗时事件，' +
    d.markers +
    ' 个标记；' +
    skipped +
    ' 条不支持的类型，' +
    d.malformed +
    ' 条格式异常，' +
    (d.unmatchedBegin + d.unmatchedEnd) +
    ' 条未配对起止。'
  );
}
function render() {
  const [lo, hi] = state.window;
  el('from').value = Math.round(lo * 1000);
  el('to').value = Math.round(hi * 1000);
  el('fromValue').textContent = number.format(lo * 100) + '%';
  el('toValue').textContent = number.format(hi * 100) + '%';
  for (const side of ['A', 'B'])
    el('active' + side).setAttribute('aria-pressed', String(state.active === side));
  draw();
  const ready = !!(state.A.trace && state.B.trace);
  for (const id of ['exportCsv', 'exportJson', 'search', 'sort', 'from', 'to', 'full'])
    el(id).disabled = !ready;
  if (!ready) return;
  const result = compareTraces(state.A.trace, state.B.trace, {
    baseline: filter('A'),
    candidate: filter('B'),
  });
  state.comparison = result;
  el('busyA').textContent = units(result.baseline.busy);
  el('busyB').textContent = units(result.candidate.busy);
  const delta = result.candidate.busy - result.baseline.busy;
  el('busyDelta').textContent = signed(delta);
  el('busyDelta').className = direction(delta);
  el('callCounts').textContent = result.baseline.calls + ' / ' + result.candidate.calls;
  el('diagnostics').textContent = diagnostic('A') + ' ' + diagnostic('B');
  renderRows();
}
function finishSlot(side, name, trace) {
  const slot = state[side];
  slot.trace = trace;
  slot.name = name;
  slot.laneId = '';
  el('name' + side).textContent = name;
  const length = trace.bounds.end - trace.bounds.start;
  const count = trace.lanes.reduce((sum, lane) => sum + lane.events.length, 0);
  el('meta' + side).textContent =
    trace.lanes.length + ' 条线程 · ' + count + ' 个耗时事件 · ' + units(length);
  el('lane' + side).replaceChildren(
    new Option('全部线程', ''),
    ...trace.lanes.map((l) => new Option(l.name, l.id))
  );
  state.window = [0, 1];
  state.limit = 50;
  detail(null, null);
  render();
}
function startLoad(side, { file, demo }) {
  const slot = state[side];
  slot.worker?.terminate();
  const worker = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' });
  slot.worker = worker;
  const name = file?.name || demo + '.json';
  el('meta' + side).textContent = '解析 ' + name + '…';
  feedback('正在本机解析 ' + name + '。');
  function finish(error, trace) {
    if (slot.worker !== worker) return;
    worker.terminate();
    slot.worker = null;
    if (error) {
      if (slot.trace) {
        const current = slot.trace;
        const n = current.lanes.reduce((sum, lane) => sum + lane.events.length, 0);
        el('meta' + side).textContent = '保留原记录 · ' + n + ' 个耗时事件';
      } else el('meta' + side).textContent = '读取失败';
      slot.error = name + '：' + error;
    } else {
      slot.error = null;
      finishSlot(side, name, trace);
    }
    const messages = [state.A.error, state.B.error].filter(Boolean);
    if (messages.length) feedback(messages.join(' / '), true);
    else if (state.A.trace && state.B.trace && !state.A.worker && !state.B.worker)
      feedback('两份记录已读取。文件在本机处理。');
  }
  worker.onmessage = (e) => {
    if (e.data.ok) finish(null, e.data.trace);
    else finish(e.data.message || '解析失败');
  };
  worker.onerror = (e) => finish(e.message || '后台解析线程异常。');
  worker.postMessage(file ? { file } : { demo });
}
for (const side of ['A', 'B']) {
  el('open' + side).onclick = () => el('file' + side).click();
  el('file' + side).onchange = (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) startLoad(side, { file });
  };
  el('lane' + side).onchange = (e) => {
    state[side].laneId = e.target.value;
    state.limit = 50;
    detail(null, null);
    render();
  };
  el('active' + side).onclick = () => {
    state.active = side;
    detail(null, null);
    render();
  };
}
el('from').oninput = (e) =>
  setWindow(Math.min(Number(e.target.value) / 1000, state.window[1] - 0.001), state.window[1]);
el('to').oninput = (e) =>
  setWindow(state.window[0], Math.max(Number(e.target.value) / 1000, state.window[0] + 0.001));
el('full').onclick = () => setWindow(0, 1);
el('search').oninput = (e) => {
  state.query = e.target.value;
  state.limit = 50;
  renderRows();
  draw();
};
el('sort').onchange = () => {
  state.limit = 50;
  renderRows();
};
el('more').onclick = () => {
  state.limit += 50;
  renderRows();
};
el('helpOpen').onclick = () => el('help').showModal();
function download(type) {
  const selection = {
    baselineThread: state.A.laneId || null,
    candidateThread: state.B.laneId || null,
    relativeWindow: state.window,
    search: state.query,
    sort: el('sort').value,
  };
  const report = buildReport(state.comparison, state.visible, selection);
  const text = type === 'json' ? JSON.stringify(report, null, 2) : csvReport(report);
  const url = URL.createObjectURL(
    new Blob([text], { type: type === 'json' ? 'application/json' : 'text/csv;charset=utf-8' })
  );
  const a = node('a');
  a.href = url;
  a.download = 'tracetrellis-comparison.' + type;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
el('exportCsv').onclick = () => download('csv');
el('exportJson').onclick = () => download('json');
function demo() {
  startLoad('A', { demo: 'baseline' });
  startLoad('B', { demo: 'candidate' });
}
el('resetDemo').onclick = demo;
render();
demo();
