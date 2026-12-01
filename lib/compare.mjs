import { aggregateTrace } from './trace.mjs';

const metrics = row => row ? { calls: row.calls, total: row.total, self: row.self, p95: row.p95 } :
  { calls: 0, total: 0, self: 0, p95: null };
const keyOf = row => JSON.stringify([row.category, row.name]);
const orderText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/** Compute candidate minus baseline by (category, name), independent of PID/TID changes. */
export function compareTraces(baselineTrace, candidateTrace, { baseline: baselineFilter, candidate: candidateFilter } = {}) {
  const baseline = aggregateTrace(baselineTrace, baselineFilter);
  const candidate = aggregateTrace(candidateTrace, candidateFilter);
  const before = new Map(baseline.rows.map(row => [keyOf(row), row]));
  const after = new Map(candidate.rows.map(row => [keyOf(row), row]));
  const rows = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const { category, name } = before.get(key) ?? after.get(key);
    const a = metrics(before.get(key)), b = metrics(after.get(key));
    const delta = { calls: b.calls - a.calls, total: b.total - a.total, self: b.self - a.self,
      p95: a.p95 === null || b.p95 === null ? null : b.p95 - a.p95 };
    rows.push({ name, category, baseline: a, candidate: b, delta, selfChangePercent: a.self > 0 ? delta.self / a.self * 100 : null });
  }
  rows.sort((a, b) => Math.abs(b.delta.self) - Math.abs(a.delta.self) || b.delta.self - a.delta.self ||
    orderText(a.category, b.category) || orderText(a.name, b.name));
  return { rows, baseline, candidate };
}
