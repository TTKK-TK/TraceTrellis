# Record your own operations

Copy `lib/recorder.mjs` into a browser or Node project and import `createRecorder`. The module has no imports and creates no files or network requests. Operations stay in memory until your application asks for a snapshot.

## A complete Node example

Run this as an ES module from the repository root:

```js
import { writeFile } from 'node:fs/promises';
import { createRecorder } from './lib/recorder.mjs';

const recorder = createRecorder({ processName: 'Image pipeline', threadName: 'Main' });
const pixels = new Uint8Array(256 * 256);
recorder.measure('Fill tile', () => pixels.fill(120), { category: 'image' });
await recorder.measure('Wait for timer', () => new Promise(resolve => setTimeout(resolve, 5)));
recorder.instant('Tile ready', { category: 'image' });

const trace = recorder.snapshot();
await writeFile('tile-trace.json', JSON.stringify(trace));
console.log(trace.recorder);
```

Open the resulting JSON in TraceTrellis as a baseline or candidate. Each completed operation is a Chrome `X` event; an instant is a thread-scoped `i` marker. Process and thread names are emitted as two `M` metadata records.

## Calls, returns and exceptions

- `measure(name, fn, { category })` invokes the function once. Synchronous results, including object identity, pass through directly. A synchronous exception is rethrown. If the function returns a promise or another thenable, the returned promise resolves to the same value or rejects with the same reason. Active timing ends after settlement, including rejection.
- `begin(name, { category })` returns a handle. Call `handle.end()` or `recorder.end(handle)` to complete the interval. Completion returns true once; a completed, cleared, foreign or dropped handle returns false. An unresolved promise or an abandoned handle remains open until cleared.
- `instant(name, { category })` records a point and returns true on success. `category` defaults to `app` for all three methods.

For work with explicit lifecycle boundaries:

```js
const render = recorder.begin('Render tile', { category: 'frame' });
try {
  // Application work, possibly with nested recorder.measure(...) calls.
} finally {
  render.end();
}
```

**Measurements are elapsed wall time.** They include scheduling gaps, waits, and promise continuation latency. Overlapping async operations can produce crossing intervals on one lane. Their summed durations can exceed the time that elapsed on the clock.

The recorder retains operation/category strings, source IDs, timings, and the two configured names. Function arguments, resolved values, exceptions, stacks and application objects never enter the trace. Use descriptive, non-sensitive labels. Slash-bearing labels are replaced with `[path]`, control characters become spaces, and labels are capped at 256 characters.

## Capacity and clock

| Option | Default | Behavior |
| --- | --- | --- |
| `maxEvents` | 10,000 | Slots shared by retained completed events, instants and open spans. Accepts integers from 0 to 199,998, plus two fixed metadata records in each snapshot. |
| `pid`, `tid` | 1, 1 | Nonnegative safe integer process and thread IDs. |
| `processName`, `threadName` | Application, Main | Nonempty display labels. |
| `clock` | `performance.now()` | Function returning finite **milliseconds**; sampled when created and at each retained operation boundary. |

The serialized `ts` and `dur` are integer **microseconds** relative to recorder creation or the latest reset. Each observed time is rounded to the nearest microsecond. If two rounded times coincide or the clock regresses, the later observation advances by one microsecond and increments `clockAdjustments`. Very short spans can therefore reflect timer resolution and bookkeeping overhead.

At capacity, new observations increment `dropped`. Measured application functions still execute. A failed or out-of-range clock read during measurement increments `clockErrors` and drops that observation, preserving application behavior. An invalid initial clock or failed reset throws; a failed reset preserves the current recording. Use a separate clock source that does not instrument itself.

## Snapshots and recording boundaries

`recorder.snapshot()` returns a detached `{ displayTimeUnit, traceEvents, recorder }` object. Data events sort by start time, so overlapping async completions export in timeline order. Open spans have no synthetic end and are omitted from `traceEvents`. Inspect `recorder.diagnostics` or the snapshot's `recorder` field for `capacity`, `recorded`, `open`, `dropped`, `clockErrors` and `clockAdjustments`.

`clear()` discards completed events, open reservations and diagnostic counters while keeping the time origin. `reset()` additionally samples a fresh origin. Both invalidate existing handles: an old promise that settles afterward returns to its caller without recording a span in the new batch. Old snapshots remain available to the application.

## Explicit browser download

Attach a download to a button the user activates:

```js
document.querySelector('#save-trace').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(recorder.snapshot())], { type: 'application/json' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'my-trace.json';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
});
```
