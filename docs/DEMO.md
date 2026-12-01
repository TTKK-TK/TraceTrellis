# Station audit captures

The two demo traces follow one batch of synthetic weather readings. A fixed seed generates 32,000 unique observations from 128 stations. The feed also repeats 3,556 samples, as if a sensor had retransmitted them. Temperatures are stored in tenths of a degree Celsius.

## Reproduce the run

Run `node tools/make-demo.mjs` from the repository root to write `assets/baseline.json` and `assets/candidate.json`. To keep the checked-in captures, pass a different output directory, for example `node tools/make-demo.mjs ./tmp/station-audit`. The command checks that both implementations produced identical station reports before writing either trace.

Each station's report contains its unique observation count, lowest and highest temperature, temperature sum, and number of readings at or above 30 °C. Sorting the reports by station number gives the same SHA-256 on repeat runs.

| Check | SHA-256 |
| --- | --- |
| Ordered input rows | `fed4677d76d6b2ac8e9292c7a4af0711a1db8cc9dda25de7c316d3abb61977d4` |
| Sorted station reports | `04b78551a25ccdd8413d31416b18f011297f1f01562cea6934d8e2ea246feaa1` |

## Read the traces

The main thread handles even-numbered stations and a Node worker handles odd-numbered stations. Each track processes eight zones. Expand a `Process zone` span to inspect the three operations inside.

| Span | Baseline | Candidate |
| --- | --- | --- |
| `Deduplicate readings` | Searches an array of sample IDs already seen | Checks membership in a set |
| `Group by station` | Scans the zone once for each station | Collects rows in a map keyed by station |
| `Calculate station totals` | Computes the five statistics for each group | Uses the same calculation |

In the checked-in captures, the outer `Station audit` span measured 53.428 ms for the baseline and 36.497 ms for the candidate. The 16 `Deduplicate readings` spans totaled 34.833 ms and 10.031 ms respectively across both threads. The two tracks ran concurrently, so their summed durations can exceed elapsed time.

The generator measures one run per implementation, with the baseline first. The worker signals that it is ready before timing starts. `Dispatch worker` includes posting the batch, and `Join worker` measures the time the main thread spent waiting for the reply. Scheduling, memory allocation and JavaScript warm-up can change those timings between runs.

Both files use Chrome Trace Event JSON. Complete events use `ph: "X"`. Timestamps and durations are relative integer microseconds, and the requested display unit is milliseconds. Process and thread IDs are fixed labels for the two recorded tracks.
