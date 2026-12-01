import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import { aggregateTrace } from '../lib/trace.mjs';
import { parseRecording } from '../lib/formats.mjs';
import { readRecording } from '../lib/load.mjs';
import { sanitizeDemo } from '../tools/sanitize-cpu-demo.mjs';

const frame = (id, functionName, children = []) => ({ id, children,
  callFrame: { functionName, url: 'file:///home/private/client.js', scriptId: 'secret-script', lineNumber: 999 } });
const nodes = [frame(9, '(root)', [4, 7]), frame(7, '(idle)'), frame(4, 'f', [2, 8]), frame(8, 'g'), frame(2, 'f')];
const profile = (samples, timeDeltas, endTime = 130) => ({ nodes, samples, timeDeltas, startTime: 100, endTime });
const rows = trace => aggregateTrace(trace).rows;
const asset = new URL('../assets/node-sample.cpuprofile', import.meta.url);

test('irregular deltas delimit observed stacks; recursion uses IDs and clipped self time', () => {
  const p = parseRecording(profile([2, 4, 8, 8, 7, 9], [3, 5, 4, 2, 6, 3]));
  assert.equal(p.format, 'v8-cpuprofile');
  assert.deepEqual(p.lanes[0].events.map(e => [e.name, e.start, e.end, e.self, e.parentId]), [
    ['f', 103, 120, 4, null], ['f', 103, 108, 5, 0], ['g', 112, 120, 8, 0],
  ]);
  const s = p.diagnostics.v8;
  assert.deepEqual([s.leadingUs, s.trailingUs, s.idleUs, s.attributedUs], [3, 7, 3, 17]);
  assert.equal(rows(p).find(r => r.name === 'f').calls, 2);
  const clipped = aggregateTrace(p, { start: 106, end: 114 });
  assert.equal(clipped.self, 8);
  assert.equal(clipped.rows.find(r => r.name === 'g').self, 2);
  assert.equal(JSON.stringify(p).includes('secret-script'), false);
  assert.equal(JSON.stringify(p).includes('client.js'), false);
});

test('outages split adjacent identical stacks and remain unattributed; idle and plain root are distinguished', () => {
  const p = parseRecording(profile([4, 4, 4, 4, 9, 7, 4], [1, 1, 1, 20, 1, 1, 1], 131));
  const s = p.diagnostics.v8;
  assert.deepEqual([s.medianIntervalUs, s.gapThresholdUs, s.longGaps, s.longGapUs, s.unknownRootUs, s.idleUs, s.leadingUs, s.trailingUs], [1, 4, 1, 20, 1, 1, 1, 5]);
  assert.deepEqual(p.lanes[0].events.map(e => [e.start, e.end]), [[101, 103], [123, 124]]);
  assert.equal(s.attributedUs + s.unknownRootUs + s.idleUs + s.leadingUs + s.trailingUs + s.longGapUs, 31);
  const uncapped = parseRecording(profile([4,4,4,4], [0,1,20,1]), {maxSampleGapUs: Infinity});
  assert.equal(uncapped.diagnostics.v8.longGaps, 0);
  assert.equal(uncapped.diagnostics.v8.gapThresholdUs, null);
});

test('negative deltas reorder by observation timestamp; final observation at each instant wins', () => {
  const p = parseRecording(profile([2, 4, 8, 7], [6, -3, 3, 3]));
  assert.equal(p.diagnostics.v8.reordered, true);
  assert.equal(p.diagnostics.v8.simultaneousSamples, 1);
  assert.deepEqual(p.lanes[0].events.map(e => [e.name,e.start,e.end]), [['f',103,109],['g',106,109]]);
  for (const [samples, deltas, lead, tail] of [[[], [], 30, 0], [[4], [3], 3, 27]]) {
    const empty = parseRecording(profile(samples, deltas));
    assert.equal(empty.lanes[0].events.length, 0);
    assert.deepEqual([empty.diagnostics.v8.leadingUs, empty.diagnostics.v8.trailingUs], [lead, tail]);
  }
});

test('rejects malformed references, a disconnected cycle, bad time and unsafe limits', () => {
  const base = profile([4,4],[0,1]);
  for (const patch of [{nodes: [frame(1,'root'), frame(1,'dup')]}, {nodes:[frame(1,'r',[2,4]),frame(2,'c')]},
    {nodes: [frame(1,'r'),frame(2,'a',[3]),frame(3,'b',[2])]}, {samples:[999,4]}, {timeDeltas:[0]},
    {timeDeltas:[-1,3]}, {timeDeltas:[0,31]}, {timeDeltas:[0,0.5]}, {endTime:99}, {timeDeltas:undefined}]) {
    assert.throws(() => parseRecording({...base,...patch}));
  }
  assert.throws(() => parseRecording(base, {maxEvents:1}), /limit/);
  assert.throws(() => parseRecording(base, {maxSampleGapUs:0}), /positive/);
  assert.throws(() => parseRecording(profile([2,4],[0,1]), {maxEvents:0}), /limit/);
  const privateNodes = [frame(5,'(root)',[1]),frame(1,'C:\\Users\\private')];
  assert.equal(parseRecording({...base,nodes:privateNodes,samples:[1,1]}).lanes[0].events[0].name,'[path]');
});

test('a deep stack and many identical samples scale without recursion or repeated stack expansion', () => {
  const n=22000, deep=Array.from({length:n}, (_,i)=>frame(i+1,i?'r':'(root)',i+1<n?[i+2]:[]));
  const count=30000, deltas=Array(count).fill(1), input={nodes:deep,samples:Array(count).fill(n),timeDeltas:deltas,startTime:0,endTime:count+5};
  const p=parseRecording(input);
  assert.equal(p.lanes[0].maxDepth,n-2);
  assert.equal(p.lanes[0].events.length,n-1);
  assert.equal(p.lanes[0].events.at(-1).self,count-1);
  assert.throws(()=>parseRecording({...input,samples:[n,n],timeDeltas:[1,1]}, {maxEvents:5}), /Expanded/);
});

test('random tree self times match a direct leaf-per-interval sum in clipped windows', () => {
  let seed = 60539;
  const next = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n);
  for (let trial = 0; trial < 75; trial++) {
    const tree = [frame(0, '(root)')];
    for (let i = 1; i < 13; i++) {
      tree[next(i)].children.push(i);
      tree.push(frame(i, 'fn-' + (i % 5)));
    }
    const samples = Array.from({ length: 31 }, () => next(tree.length));
    const timeDeltas = samples.map(() => 1 + next(7));
    const times = [];
    let time = 20;
    for (const dt of timeDeltas) times.push(time += dt);
    const input = { nodes: tree, startTime: 20, endTime: time + 4, samples, timeDeltas };
    const start = 20 + next(40), end = start + next(42);
    const result = aggregateTrace(parseRecording(input, { maxSampleGapUs: Infinity }), { start, end });
    const expected = new Map();
    for (let i = 0; i + 1 < times.length; i++) {
      if (samples[i] === 0) continue;
      const name = tree[samples[i]].callFrame.functionName;
      const duration = Math.max(0, Math.min(end, times[i + 1]) - Math.max(start, times[i]));
      expected.set(name, (expected.get(name) || 0) + duration);
    }
    for (const row of result.rows) assert.equal(row.self, expected.get(row.name) || 0);
    assert.equal(result.self, [...expected.values()].reduce((a,b) => a + b, 0));
    assert.equal(result.self, result.busy);
  }
});

test('published Node CPU profiler fixture preserves observed time and removes private sources', async () => {
  const raw=JSON.parse(await readFile(asset,'utf8'));
  const p=parseRecording(await readRecording(new Blob([gzipSync(JSON.stringify(raw))])));
  assert.deepEqual([p.diagnostics.v8.nodes,p.diagnostics.v8.samples,p.diagnostics.v8.attributedUs], [86,180,182127]);
  assert.equal(aggregateTrace(p).self,182127);
  assert.ok(rows(p).some(r=>r.name==='mixWords' && r.self>0));
  assert.ok(rows(p).some(r=>r.name==='foldWords' && r.self>0));
  assert.deepEqual(sanitizeDemo(raw),raw);
  const privateInput=structuredClone(raw);
  for (const node of privateInput.nodes) {
    Object.assign(node.callFrame,{url:'file:///private/forbidden.js',scriptId:'secret',lineNumber:872, columnNumber:123});
    node.id+=87000; if(node.children) node.children=node.children.map(id=>id+87000);
    node.positionTicks=[{line:999,ticks:8}]; node.deoptReason='private reason';
  }
  privateInput.samples=privateInput.samples.map(id=>id+87000);
  privateInput.startTime+=2937000;privateInput.endTime+=2937000;
  assert.deepEqual(sanitizeDemo(privateInput),raw);
});
