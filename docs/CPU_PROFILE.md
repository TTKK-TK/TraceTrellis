# V8 / Node.js CPU profiles

Choose a `.cpuprofile` from a Node `--cpu-prof` recording or a DevTools CPU profile in either file picker. The CLI accepts the same files, including gzip-compressed JSON with any suffix. Compare the same fixture to itself to check the installation.

```sh
node tools/compare-traces.mjs assets/node-sample.cpuprofile assets/node-sample.cpuprofile --event mixWords
```

The published fixture attributes **35.722 ms** of self time to `mixWords`. Its self-time change against itself is zero. [Download the original workload recording](../assets/node-sample.cpuprofile)

## What each interval means

V8 records the sampled leaf node ID, its parent call tree, and elapsed microseconds. The first delta is relative to `startTime`. TraceTrellis reconstructs the observation timestamps from the deltas and displays the selected stack over the half-open interval from an observation to the next one. This is a sampled estimate of the stack between observations. [DevTools Protocol Profiler.Profile](https://chromedevtools.github.io/devtools-protocol/tot/Profiler/#type-Profile)

- The time before the first sample and after the last sample stays blank. Root-only samples also stay blank. V8’s top-level idle samples count as idle and do not contribute to busy time. The GC and program nodes keep their recorded positions.
- The default gap cutoff is four times the lower median of positive observation spacings. An interval longer than this cutoff stays blank from end to end. Pass `{maxSampleGapUs: 10000}` to set a 10,000 µs cutoff, or `Infinity` to accept any observed spacing. The heuristic makes pauses visible and can also exclude genuine work with irregular sampling.
- Negative deltas occasionally place records out of timestamp order. The importer sorts complete observations by timestamp when needed. At a shared timestamp the last observation in input order supplies the following interval.
- Repeated adjacent samples of the same path form one displayed stack segment. The call-count column counts these observed segments. Distinct recursive nodes retain their own depth, and a thread’s total self time equals its attributed intervals.
- Open the diagnostics panel for sample count, reconstructed segments, time attributed to functions, idle time and unattributed time. The parser exposes the individual gap, leading, trailing and root-only totals in `diagnostics.v8`.

The loader accepts up to 200,000 sample observations and 200,000 nodes. The expanded timeline also has a 200,000-span cap. Missing intervals, invalid IDs, multiple parents, disconnected cycles and out-of-range timestamps produce a data error. Per-node hit totals alone contain no chronology for a flame chart.

## How the public fixture was captured

The fixture was recorded with Node 24.19.0 running the arithmetic in [cpu-workload.mjs](../tools/cpu-workload.mjs). It uses a fixed sequence of integer operations, prints the checksum `03700140` and reads no user files. The checked-in capture contains 86 nodes and 180 samples. It spans 211,596 µs, including 29,209 µs before the first sample and 260 µs after the last. Sampling times and counts will vary across runs.

Run the following in an empty scratch directory with the two scripts available. The sanitizer accepts a new output path.

```sh
node --cpu-prof --cpu-prof-dir=. --cpu-prof-name=raw.cpuprofile --cpu-prof-interval=750 --no-turbo-inlining /path/to/TraceTrellis/tools/cpu-workload.mjs
node /path/to/TraceTrellis/tools/sanitize-cpu-demo.mjs raw.cpuprofile public.cpuprofile
```

The [fixture sanitizer](../tools/sanitize-cpu-demo.mjs) keeps only public workload function names and the fixed V8 state labels. It gives other frames the name `(runtime frame)`, numbers nodes from 1, resets the clock origin to 0, and removes source URLs, paths, script IDs, source locations, tick tables and deoptimization details. It preserves tree edges, sample identities after renumbering, and every time delta. The general importer retains function names suitable for display, while discarding source URLs and locations.
