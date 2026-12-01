# Trace formats and timing

`parseTrace()` accepts a Chrome Trace Event document with a `traceEvents` array, a Performance Timeline document with an `entries` array, or a raw event array. It returns plain JavaScript objects that can be sent through a worker or cloned with `structuredClone()`. All output times are **microseconds** and retain the trace's original time origin.

## Chrome Trace Events

| Phase | Import behavior |
| --- | --- |
| `X` | A complete interval from `ts` through `ts + dur`, both in microseconds. |
| `B`, `E` | Synchronous begin/end events pair on a stack per process and thread. The begin provides the name and category. |
| `i`, `I`, `R` | An instant marker at `ts`. Markers appear on their thread and contribute no duration or call count. |
| `M` | `process_name` and `thread_name` read `args.name`. Other metadata receives a diagnostic count. |
| Other phases | Async events, flows, counters, samples and other unsupported records are counted and excluded from timing totals. |

The parser orders begin/end records by timestamp and uses original record position to break ties. A begin with no end, an end with no begin, a negative duration, or a timestamp with the wrong type does not become a measured span. Finite negative timestamps and zero-duration complete events are supported. Times outside JavaScript's safe microsecond range are rejected per record.

```json
{
  "traceEvents": [
    {"ph":"M","pid":1,"tid":1,"name":"thread_name","args":{"name":"Main"}},
    {"ph":"B","pid":1,"tid":1,"ts":100,"name":"Render","cat":"frame"},
    {"ph":"X","pid":1,"tid":1,"ts":104,"dur":5,"name":"Layout","cat":"frame"},
    {"ph":"i","pid":1,"tid":1,"ts":110,"name":"Paint requested","cat":"frame"},
    {"ph":"E","pid":1,"tid":1,"ts":115}
  ]
}
```

The main lane is busy for 15 µs in this example. Render takes 15 µs inclusive and 10 µs of self time. Layout accounts for the other 5 µs.

## Browser and Node Performance Timeline

Pass `performance.getEntriesByType('measure').map(e => e.toJSON())` or combine exported marks and measures. Their `startTime` and `duration` are **milliseconds** and are multiplied by 1,000. Measures become spans in category `performance`; marks become instant markers. Other entry types, including resource timing entries, are counted under `diagnostics.ignored.performance`.

```json
{"entries":[{"entryType":"measure","name":"Decode","startTime":0.25,"duration":1.5}]}
```

The resulting interval runs from 250 to 1,750 µs. Entries without a `pid` or `tid` use the default lane `["0","0"]`. Distinct performance time origins must be aligned before combining separate processes into one trace.

## Nesting, overlaps and windows

On each lane, intervals sort by start time, then decreasing end time and original position. A span's parent is the most recently encountered interval that fully encloses it. This makes coincident or crossing intervals deterministic. The containment lookup uses a max-end segment tree; the hierarchy walk is iterative. The default ceiling is 200,000 input records and callers can set a smaller `maxEvents`.

**Inclusive time** is the full interval. **Self time** removes the union of that interval's direct children. For a parent covering `[0,10)` with children `[1,7)` and `[4,9)`, self time is 2 µs. The crossing children remain separate siblings. Each has its own self time, so summing self over a lane with crossing siblings can exceed lane busy time. The overlap diagnostic counts positive-length siblings starting before the previous union ends, including root-level siblings.

**Busy time** merges overlapping intervals independently within each selected lane and sums those lane totals. Two parallel threads can contribute twice the wall-clock duration. A well-nested lane conserves time: the sum of self equals its busy union.

`aggregateTrace()` intersects each span and its exclusive ranges with the requested half-open window `[start, end)`. Each overlapping call counts once, and its p95 sample is its **clipped inclusive duration**. Zero-duration calls are included when their timestamp satisfies the requested limits. An omitted bound is open-ended. Empty windows contain no calls. The displayed bounds are clamped to the available data. Markers, metadata-only threads and unmatched begins/ends cannot inflate totals.

## JavaScript API

```js
import { parseTrace, aggregateTrace } from '../lib/trace.mjs';
import { compareTraces } from '../lib/compare.mjs';

const baseline = parseTrace(baselineDocument);
const candidate = parseTrace(candidateDocument);
const main = baseline.lanes[0];
const stats = aggregateTrace(baseline, { laneIds: [main.id], start: 100, end: 115 });
const comparison = compareTraces(baseline, candidate, {
  baseline: { laneIds: [main.id] },
  candidate: { laneIds: [candidate.lanes[0].id] },
});
```

- `parseTrace()` returns `{lanes, bounds:{start,end}, diagnostics}`. Each lane has `id, pid, tid, name, processName, threadName, maxDepth, events, markers`. `id` is a JSON-encoded pair of normalized process and thread ID strings.
- A span has `id, name, category, start, end, duration, self, depth, parentId`. Its numeric ID is its input index (the begin index for B/E). Depth starts at zero. Parents with children may include `selfRanges`, a flat sequence of exclusive `[start,end)` pairs used for exact filtering. Markers have `id, name, category, time`.
- `aggregateTrace(trace, { laneIds, start, end, includeP95 })` returns `rows, start, end, calls, busy, total, self, laneCount`. Rows group by **category and name** and have `calls, total, self, p95`. P95 uses nearest rank; `includeP95:false` returns null instead. An empty lane selection returns no events.
- `compareTraces(baseline, candidate, {baseline: options, candidate: options})` filters the two traces independently, then joins their groups. `delta` is candidate minus baseline. The self percentage is null for a zero baseline; p95 difference is null if either side has no p95. Rows are sorted by absolute self-time change with deterministic ties.

## Output data and diagnostics

The parsed representation discards input `args`, `detail`, top-level metadata, stacks, and other payload fields. Only supported process/thread naming metadata is read. Name and category fields containing slashes or backslashes become `[path]` in their entirety; this can also redact slash-separated labels. Path-like, control-bearing or oversized IDs use distinct per-input aliases. Other labels are capped at 512 characters; comma-separated categories are trimmed, deduplicated and sorted. Names explicitly embedded in ordinary labels can still describe a user's workload.

`diagnostics.input` counts raw records. `complete` counts accepted X spans and measures, `paired` counts completed B/E pairs, and `markers` counts accepted instants. The result also records recognized metadata, malformed records, unmatched begins and ends, overlapping siblings, redacted fields, and counts of ignored phase families. These counters use different units: one pair consumes two input records.
