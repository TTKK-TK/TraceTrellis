import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import { parseRecording } from '../lib/formats.mjs';
import { readRecording } from '../lib/load.mjs';
import { parseSystrace, looksLikeSystrace } from '../lib/systrace.mjs';
import { aggregateTrace } from '../lib/trace.mjs';

const row = (tid, time, payload, cpu = 1, pid = '---') =>
  'private-task-'+tid+' ('+pid+') ['+String(cpu).padStart(3,'0')+'] d..2 '+time+': tracing_mark_write: '+payload;
const fixture = new URL('../assets/marker-example.systrace', import.meta.url);

test('original marker example, with or without gzip, preserves thread migration and parallel work', async () => {
  const text = await readFile(fixture, 'utf8');
  for (const blob of [new Blob([text]), new Blob([gzipSync(text)])]) {
    const p = parseRecording(await readRecording(blob));
    assert.equal(p.format, 'systrace-text');
    assert.equal(p.lanes.length, 2);
    assert.equal(aggregateTrace(p).busy,9500);
    assert.deepEqual(p.lanes[0].events.map(e=>[e.name,e.duration,e.self]), [['Build tiles',6500,3500],['Sort bands',3000,3000]]);
    assert.equal(p.lanes[0].markers[0].name,'Pending tiles = 14');
    assert.equal(p.lanes[0].markers[0].time,6002500);
    assert.equal(aggregateTrace(p,{start:6002000,end:6003000}).busy,2000);
    assert.deepEqual([p.diagnostics.input,p.diagnostics.paired,p.diagnostics.markers],[7,3,1]);
  }
});

test('stable timestamp order, equal-duration nesting, bare ends, counters and fractional microseconds', () => {
  const p = parseSystrace([row(4,'5.001000125','B|6|outer'),row(4,'5.001000125','B|6|inner'),
    row(4,'5.003000375','E'),row(4,'5.002000','I|6|tick'),row(4,'5.003000375','E|6'),
    row(4,'5.002001','C|6|n|9223372036854775807')].join('\n'));
  assert.deepEqual(p.lanes[0].events.map(e=>[e.name,e.duration,e.self,e.parentId]),[['outer',2000.25,0,null],['inner',2000.25,2000.25,0]]);
  assert.deepEqual(p.lanes[0].markers.map(m=>m.name),['tick','n = 9223372036854775807']);
  assert.equal(JSON.stringify(p).includes('private-task'),false);
});

test('kernel rows, truncated lines, unsupported async cookies, interrupted spans and orphan ends are counted', () => {
  const kernel='abc-77 [000] .... 6.00: sched_switch: prev_comm=private';
  const p=parseSystrace(['# tracer: nop',kernel,'continuation secret',row(77,'6.1','S|7|anything|1'),row(77,'6.2','F|7|anything|1'),
    row(77,'6.3','B|7|lost'), 'CPU:0 [LOST 3 EVENTS]',row(77,'6.4','E'),row(77,'6.5','C|7|bad|not-int'),
    row(77,'6.6','B|8|old'),row(77,'6.7','B|9|new'),row(77,'6.8','E|8'),row(77,'6.9','E|9')].join('\n'));
  assert.deepEqual(p.lanes.flatMap(l=>l.events).map(e=>e.name),['new']);
  const d=p.diagnostics.systrace;
  assert.deepEqual([d.kernelRows,d.asyncMarkers,d.lossRecords,d.lostBegins,d.unmatchedBegin,d.unmatchedEnd,d.malformedRows],[1,2,1,1,2,2,2]);
  assert.equal(JSON.stringify(p).includes('secret'),false);
});

test('identification allows a plain ftrace record and rejects HTML wrappers and invalid JSON', async () => {
  const naked='tid-22 [001] 0.125000: print: I|22|OK';
  assert.equal(looksLikeSystrace(naked),true);
  const records=parseRecording(await readRecording(new Blob([naked])));
  assert.equal(records.lanes[0].markers[0].time,125000);
  const html='<html>\n# tracer: nop\n'+naked+'\n</html>';
  assert.equal(looksLikeSystrace(html),false);
  await assert.rejects(readRecording(new Blob([html])),/JSON/);
  await assert.rejects(readRecording(new Blob(['{\n# tracer: nop\n'+naked])),/JSON/);
  assert.throws(()=>parseSystrace(naked,{maxEvents:0}),/limit/);
  assert.throws(()=>parseSystrace('x'.repeat(65537)),/64 KiB/);
  assert.throws(()=>parseSystrace(naked,{maxEvents:Infinity}),/limit/);
});

test('many nested synchronous intervals conserve elapsed time with no recursion', () => {
  const n=9000, a=['# tracer: nop'];
  for(let i=0;i<n;i++) a.push(row(9,'1.'+String(i).padStart(6,'0'),'B|9|deep'));
  for(let i=n;i<2*n;i++) a.push(row(9,'1.'+String(i).padStart(6,'0'),'E'));
  const p=parseSystrace(a.join('\n'));
  assert.equal(p.diagnostics.paired,n);
  assert.equal(p.lanes[0].maxDepth,n-1);
  assert.equal(aggregateTrace(p).self,2*n-1);
});
