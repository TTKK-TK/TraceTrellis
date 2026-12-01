# Import speedscope profiles

Use `parseRecording(document)` from `lib/formats.mjs` for automatic dispatch. Chrome Trace Event and Performance Timeline arrays continue to use the existing trace parser. A speedscope document supplies a shared frame table and one or more profiles; each profile receives its own timeline lane. The reader accepts the official schema identifier, or the recognizable `shared.frames` and `profiles` structure when the identifier is absent. [Official format schema](https://www.speedscope.app/file-format-schema.json)

The accepted time units are nanoseconds, microseconds, milliseconds and seconds. Output is in microseconds, including fractional values. For example, 125 ns becomes 0.125 µs. Byte counts and unitless weights cannot be placed on a time axis and produce an explicit error. [speedscope format specification](https://github.com/jlfwong/speedscope/blob/main/src/lib/file-format-spec.ts)

## Sampled profiles

Each sample lists shared frame indices from root to leaf. Its corresponding weight gives the duration represented by that stack. Consecutive samples with a common prefix extend the matching open frames; a changed suffix closes and reopens only the affected frames. A positive-weight empty stack advances the clock through idle time. A zero-weight row leaves the active stack alone.

Here is a complete example authored for this project:

```json
{
  "$schema": "https://www.speedscope.app/file-format-schema.json",
  "shared": { "frames": [{"name":"main"},{"name":"paint"},{"name":"encode"}] },
  "profiles": [{
    "type": "sampled", "name": "Worker", "unit": "milliseconds",
    "startValue": 0, "endValue": 8,
    "samples": [[0,1], [0,1], [0,2], [], [0,2]],
    "weights": [1, 1, 2, 2, 1]
  }]
}
```

Paint receives 2 ms of self time. Encode receives 3 ms across two observed runs. The lane is busy for 5 ms: the empty stack accounts for 2 ms of idle time, with another 1 ms after the final sample. The two consecutive paint observations form one row-level run. A sampled run count describes the reconstructed stack sequence; actual function calls and exact transition times between samples are unknown.

Sampled spans use the category `speedscope:sampled`. When weights sum beyond the declared duration, the importer extends the lane to cover all weights and increments `diagnostics.speedscope.extendedProfiles`. This follows the native builder's treatment of cumulative sample weight. [speedscope sample builder](https://github.com/jlfwong/speedscope/blob/main/src/lib/profile.ts)

## Evented profiles

An evented profile supplies ordered `O` (open) and `C` (close) records, each with an `at` time and a shared `frame` index. A close must match the top of the active stack. Repeated frame indices retain their depth and parent identity, including same-timestamp calls. The category is `speedscope:evented`. Self time is the part of the frame's interval spent outside its direct children.

`startValue` and `endValue` define each lane's time extent, including idle head and tail. TraceTrellis retains their converted source origins across profiles. P95 and window filters run on the same normalized structure used for Chrome traces.

## Data limits and output

- The default ceiling is 200,000 source records (sample rows or O/C events) and 200,000 expanded stack spans, each checked separately. A caller can lower both with `{maxEvents}`.
- An input may contain at most 2,048 profiles, 200,000 shared frames, and 2,000,000 total frame references across sampled stacks. Invalid shared indices, mismatched closes, invalid times, nonchronological evented records, and negative weights fail the import.
- Frame objects contribute only their names and numeric table indices. Input filenames, source lines, columns, exporter details and arbitrary extra fields are discarded. Slash-bearing frame/profile names are redacted as in the trace parser. Frames that normalize to the same category and display name group together in the aggregate.
- Inspect `lane.profileType` and `lane.valueUnit` for provenance. `diagnostics.speedscope` reports profile counts, input sample rows, zero-weight samples, sampled frame references, expanded spans and extended extents.

The importer was also checked against the upstream single- and two-profile sampled fixtures, both of which use seconds. Their output spans cover a declared timeline from 0 to 14,000,000 µs. [Single-profile fixture](https://github.com/jlfwong/speedscope/blob/main/sample/profiles/speedscope/0.1.2/simple-sampled.speedscope.json) · [Two-profile fixture](https://github.com/jlfwong/speedscope/blob/main/sample/profiles/speedscope/0.6.0/two-sampled.speedscope.json)
