import { openAsBlob } from 'node:fs';
import { stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { readRecording } from '../lib/load.mjs';
import { parseRecording } from '../lib/formats.mjs';
import { compareTraces } from '../lib/compare.mjs';

const help = `Usage: node tools/compare-traces.mjs BASELINE CANDIDATE [options]

Compare two local traces (JSON, V8 .cpuprofile, ftrace text or gzip). Durations are reported in milliseconds.
  --format summary|json|csv        Output format (default: summary)
  --event TEXT                    Case-insensitive event-name substring; repeat for OR
  --baseline-thread SELECTOR      Exact PID:TID or unique thread name; repeat for OR
  --candidate-thread SELECTOR     Same selector, resolved against the candidate
  --max-self-regression-ms N      Fail if any matching event's self time rises by more than N ms
  -h, --help                      Show this help

Exit codes: 0 success, 1 invalid input or usage, 2 self-time budget exceeded.
`;

function argumentsFor(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, format: { type: 'string', default: 'summary' },
    event: { type: 'string', multiple: true, default: [] },
    'baseline-thread': { type: 'string', multiple: true, default: [] },
    'candidate-thread': { type: 'string', multiple: true, default: [] },
    'max-self-regression-ms': { type: 'string' },
  } });
  if (values.help) return { help: true };
  if (positionals.length !== 2) throw Error('Provide baseline and candidate file paths. See --help.');
  if (!['summary', 'json', 'csv'].includes(values.format)) throw Error('Expected --format summary, json, or csv.');
  for (const field of ['event', 'baseline-thread', 'candidate-thread']) {
    if (values[field].some(value => !value.trim())) throw Error('--' + field + ' requires a non-empty selector.');
  }
  const raw = values['max-self-regression-ms'];
  const max = raw === undefined ? null : Number(raw);
  if (max !== null && (!raw.trim() || !Number.isFinite(max * 1000) || max < 0)) {
    throw Error('--max-self-regression-ms requires a finite, non-negative number.');
  }
  return { paths: positionals, format: values.format, events: values.event, max,
    beforeThreads: values['baseline-thread'], afterThreads: values['candidate-thread'] };
}

async function load(path, side) {
  try {
    if (!(await stat(path)).isFile()) throw Error('Expected a regular local file.');
    return parseRecording(await readRecording(await openAsBlob(path)));
  } catch (error) {
    throw Error(side + ' input: ' + error.message, { cause: error });
  }
}

function selectLanes(trace, selectors, side) {
  if (!selectors.length) return undefined;
  const laneIds = new Set();
  for (const selector of selectors) {
    const exact = trace.lanes.filter(lane => lane.pid + ':' + lane.tid === selector);
    const found = exact.length ? exact : trace.lanes.filter(lane => lane.threadName === selector);
    if (found.length !== 1) {
      const available = trace.lanes.slice(0, 12).map(lane => lane.pid + ':' + lane.tid + ' (' + lane.threadName + ')').join(', ');
      throw Error(`${side} thread "${selector}" ${found.length ? 'is ambiguous' : 'was not found'}. Available: ${available || 'none'}`);
    }
    laneIds.add(found[0].id);
  }
  return [...laneIds];
}

function metricsMs(metrics) {
  return { calls: metrics.calls, totalMs: metrics.total / 1000, selfMs: metrics.self / 1000,
    p95Ms: metrics.p95 === null ? null : metrics.p95 / 1000 };
}

function makeReport(baseline, candidate, options) {
  const comparison = compareTraces(baseline, candidate, {
    baseline: { laneIds: selectLanes(baseline, options.beforeThreads, 'Baseline') },
    candidate: { laneIds: selectLanes(candidate, options.afterThreads, 'Candidate') },
  });
  const needles = options.events.map(name => name.toLowerCase());
  const rows = comparison.rows.filter(row => !needles.length || needles.some(s => row.name.toLowerCase().includes(s))).map(row => ({
    category: row.category, name: row.name, status: !row.baseline.calls ? 'new' : !row.candidate.calls ? 'removed' : 'matched',
    baseline: metricsMs(row.baseline), candidate: metricsMs(row.candidate), delta: metricsMs(row.delta),
    selfChangePercent: Number.isFinite(row.selfChangePercent) ? row.selfChangePercent : null,
  }));
  if (!rows.length && (needles.length || options.max !== null)) throw Error('No comparable event matched the filters.');
  let budget = null;
  if (options.max !== null) {
    const violations = rows.filter(row => row.delta.selfMs > options.max)
      .map(({ category, name, delta }) => ({ category, name, deltaSelfMs: delta.selfMs }));
    budget = { maxSelfRegressionMs: options.max, passed: violations.length === 0, violations };
  }
  return { timeUnit: 'ms', baselineThreads: comparison.baseline.laneCount, candidateThreads: comparison.candidate.laneCount,
    rows, budget };
}

function csvText(text) {
  const guarded = /^[\t\r\n]|^[\s\u0000-\u001f]*[=+\-@＝＋－＠]/u.test(text) ? "'" + text : text;
  return '"' + guarded.replaceAll('"', '""') + '"';
}

function csv(report) {
  const header = ['category', 'name', 'status'];
  for (const side of ['baseline', 'candidate', 'delta']) {
    for (const field of ['calls', 'total_ms', 'self_ms', 'p95_ms']) header.push(side + '_' + field);
  }
  header.push('self_change_percent');
  const lines = [header.join(',')];
  for (const row of report.rows) {
    const values = [row.category, row.name, row.status].map(csvText);
    for (const stats of [row.baseline, row.candidate, row.delta]) {
      values.push(stats.calls, stats.totalMs, stats.selfMs, stats.p95Ms ?? '');
    }
    values.push(row.selfChangePercent ?? '');
    lines.push(values.join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

function summary(report) {
  const lines = [`TraceTrellis | ${report.rows.length} event groups | threads ${report.baselineThreads} -> ${report.candidateThreads}`,
    'Event [category] | baseline self ms | candidate self ms | delta ms | change'];
  for (const row of report.rows.slice(0, 25)) {
    const change = row.selfChangePercent === null ? 'n/a' : row.selfChangePercent.toFixed(1) + '%';
    const status = row.status === 'matched' ? '' : ' (' + row.status + ')';
    lines.push(`${row.name} [${row.category}]${status} | ${row.baseline.selfMs.toFixed(3)} | ${row.candidate.selfMs.toFixed(3)} | ${row.delta.selfMs.toFixed(3)} | ${change}`);
  }
  if (report.rows.length > 25) lines.push('Showing 25 groups. Use --format json or csv for all groups.');
  if (report.budget) lines.push(`Self-time budget ${report.budget.maxSelfRegressionMs} ms: ${report.budget.passed ? 'PASS' : 'FAIL'}, ${report.budget.violations.length} violation(s).`);
  return lines.join('\n') + '\n';
}

try {
  const options = argumentsFor(process.argv.slice(2));
  if (options.help) process.stdout.write(help);
  else {
    const baseline = await load(options.paths[0], 'Baseline');
    const candidate = await load(options.paths[1], 'Candidate');
    const report = makeReport(baseline, candidate, options);
    const output = options.format === 'json' ? JSON.stringify(report, null, 2) + '\n'
      : options.format === 'csv' ? csv(report) : summary(report);
    process.stdout.write(output);
    if (report.budget && !report.budget.passed) {
      process.stderr.write(`Self-time regression budget exceeded in ${report.budget.violations.length} event group(s).\n`);
      process.exitCode = 2;
    }
  }
} catch (error) {
  process.stderr.write('TraceTrellis: ' + error.message + '\n');
  process.exitCode = 1;
}
