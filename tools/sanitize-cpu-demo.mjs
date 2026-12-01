import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseCPUProfile } from '../lib/cpuprofile.mjs';

// Only names from the public workload and reserved V8 state nodes are released.
const allowed = new Set(['mixWords', 'foldWords', 'runWorkload', '(root)', '(idle)', '(program)', '(garbage collector)']);

export function sanitizeDemo(raw) {
  parseCPUProfile(raw);
  const ids = new Map(raw.nodes.map((node, index) => [node.id, index + 1]));
  return {
    nodes: raw.nodes.map(node => ({
      id: ids.get(node.id),
      callFrame: { functionName: allowed.has(node.callFrame.functionName) ? node.callFrame.functionName : '(runtime frame)',
        scriptId: '0', url: '', lineNumber: -1, columnNumber: -1 },
      ...(node.children?.length ? { children: node.children.map(id => ids.get(id)) } : {}),
    })),
    startTime: 0, endTime: raw.endTime - raw.startTime,
    samples: raw.samples.map(id => ids.get(id)), timeDeltas: [...raw.timeDeltas],
  };
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 4) throw Error('Usage: node tools/sanitize-cpu-demo.mjs raw.cpuprofile output.cpuprofile');
  const result = sanitizeDemo(JSON.parse(await readFile(process.argv[2], 'utf8')));
  await writeFile(process.argv[3], JSON.stringify(result) + '\n', { flag: 'wx' });
}
