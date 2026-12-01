/** A compact export of the visible comparison; raw trace arguments are never included. */
export function buildReport(comparison, rows, selection) {
  const summary = (side) => {
    const { start, end, calls, busy, laneCount } = comparison[side];
    return { start, end, calls, busy, laneCount };
  };
  return {
    format: 'tracetrellis-comparison',
    version: 1,
    unit: 'microseconds',
    selection,
    baseline: summary('baseline'),
    candidate: summary('candidate'),
    rows,
  };
}
function field(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  const text = String(value);
  const safe = /^[\s]*[=+@-]/u.test(text) || /^[\r\n\t]/u.test(text) ? "'" + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
}
export function csvReport(report) {
  const rows = [
    [
      'category',
      'name',
      'baseline_calls',
      'candidate_calls',
      'baseline_self_us',
      'candidate_self_us',
      'delta_self_us',
      'baseline_total_us',
      'candidate_total_us',
      'baseline_p95_us',
      'candidate_p95_us',
    ],
  ];
  for (const row of report.rows)
    rows.push([
      row.category,
      row.name,
      row.baseline.calls,
      row.candidate.calls,
      row.baseline.self,
      row.candidate.self,
      row.delta.self,
      row.baseline.total,
      row.candidate.total,
      row.baseline.p95,
      row.candidate.p95,
    ]);
  return rows.map((row) => row.map(field).join(',')).join('\r\n') + '\r\n';
}
