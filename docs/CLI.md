# Compare local traces from the command line

Use Node.js 20 or later. The command reads two local files, baseline first, and writes its report to standard output. It uses the same parser and self-time calculation as the web app.

```sh
node tools/compare-traces.mjs assets/baseline.json assets/candidate.json
node tools/compare-traces.mjs before.json.gz after.json.gz --format json
node tools/compare-traces.mjs before.json after.json --format csv > comparison.csv
```

## Compare a particular operation

```sh
node tools/compare-traces.mjs assets/baseline.json assets/candidate.json --event "Deduplicate readings" --baseline-thread 1:1 --candidate-thread "Main · even stations"
```

`--event` matches a case-insensitive substring of the event name. Repeat it to match any of several names. Thread selectors accept an exact `PID:TID` or a unique thread name. Each side has its own selectors so recordings can use different thread IDs. An unknown or ambiguous thread gives an input error. An explicit event filter must match at least one span across the pair.

The summary displays up to 25 groups ordered by absolute change in self time. JSON and CSV include all matching groups. A group is one combination of category and event name. Each side reports call count, inclusive duration, self time and the 95th percentile of inclusive durations. Durations use milliseconds. Self time excludes nested activity on the same thread. A missing baseline or a baseline self time of zero leaves the percentage undefined (JSON `null`, empty CSV cell).

## Enforce a CI budget

```sh
node tools/compare-traces.mjs before.json after.json --max-self-regression-ms 2.5 --format json > report.json
```

This example fails if **any matching group** has candidate self time more than 2.5 ms above baseline. An increase of exactly 2.5 ms passes. A new group is measured from zero baseline milliseconds. The comparison uses the stored timing values before display rounding, including groups beyond the summary's 25-row limit.

| Exit | Meaning |
| --- | --- |
| 0 | Report generated and any requested budget passed |
| 1 | Invalid arguments, unreadable input, an unresolved selector, or a budget with no matching spans |
| 2 | Report generated and at least one matching group exceeded the budget |

On a budget failure, stdout still contains the requested report. JSON includes a `budget.violations` list. Errors go to stderr. An absolute threshold is reproducible for the same input files. Separate workload runs can have different timing, particularly for short spans.

## File limits

The reader accepts UTF-8 JSON, including [V8 CPU profiles](CPU_PROFILE.md), and [ftrace marker text](SYSTRACE.md). It identifies gzip by its header. Each compressed file may be up to 48 MiB. Plain and decompressed content may be up to 96 MiB per file. The parser accepts up to 200,000 input records per file. CSV fields containing formula-like event names or categories receive a leading apostrophe before normal CSV quoting.
