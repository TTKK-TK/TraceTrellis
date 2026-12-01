import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { readRecording } from '../lib/load.mjs';
import { buildReport, csvReport } from '../lib/report.mjs';

test('JSON and gzip are selected by content, including multi-byte UTF-8', async()=>{
  const original={entries:[{entryType:'measure',name:'查表',duration:1,startTime:2}]};
  const data=JSON.stringify(original);
  assert.deepEqual(await readRecording(new Blob([data])),original);
  assert.deepEqual(await readRecording(new Blob([gzipSync(data)])),original);
  await assert.rejects(readRecording(new Blob(['oops'])),/JSON/);
  await assert.rejects(readRecording(new Blob([])),/空文件/);
});
test('the shareable export keeps durations numeric and neutralizes formula-like event names',()=>{
  const row={name:'=HYPERLINK("test")',category:'stage',baseline:{calls:3,self:8,total:9,p95:4},candidate:{calls:2,self:3,total:6,p95:4},delta:{self:-5}};
  const part={start:0,end:8,calls:3,busy:8,laneCount:1,privateValue:'omit'};
  const report=buildReport({baseline:part,candidate:part},[row],{relativeWindow:[0,1]});
  assert.equal(report.unit,'microseconds');
  assert.equal('privateValue' in report.baseline,false);
  const csv=csvReport(report);
  assert.ok(csv.includes('"\'=HYPERLINK(""test"")"'));
  assert.ok(csv.includes(',-5,'));
});
