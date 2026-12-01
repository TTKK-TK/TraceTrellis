# Android ATrace markers in ftrace text

Open a plain `.systrace`, `.atrace`, `.atr`, `.trace` or `.txt` file in either browser file picker, or pass it directly to the CLI. Gzip is detected by its header. The input must contain readable ftrace text. Perfetto protobufs and self-contained Systrace HTML need conversion to plain text first.

```sh
node tools/compare-traces.mjs assets/marker-example.systrace assets/marker-example.systrace --event "Build tiles"
```

The [hand-timed teaching example](../assets/marker-example.systrace) contains two parallel threads. “Build tiles” lasts 6.5 ms and spends 3 ms in “Sort bands”, leaving 3.5 ms of self time. “Read grid” occupies the other thread for 3 ms. The two lanes together are busy for 9.5 ms.

## Marker interpretation

| Text carried by a marker row | Result |
| --- | --- |
| `B\|pid\|name` and `E` or `E\|pid` | A synchronous section on the emitting TID; nested sections contribute to inclusive and self time. |
| `I\|pid\|name` | An instant on the emitting lane. |
| `C\|pid\|name\|integer` | A point labeled with the exact counter value. No duration is assigned. Units come from the recording producer. |
| Async cookies, clock-sync messages and kernel scheduler rows | Counted in diagnostics; they contribute no synchronous sections. |

The reader recognizes the event names `tracing_mark_write`, `trace_marker` and `print`. It reads decimal seconds with up to nine fractional digits and returns microseconds. The emitting TID comes from the text before the CPU field. Sections survive migrations to a different CPU. Synchronous pairs are sorted by timestamp within each uninterrupted run, with input order resolving ties. [Android marker encoding](https://android.googlesource.com/platform/system/core/+/refs/heads/android10-d4-release/libcutils/trace-dev.cpp) · [Linux ftrace text format](https://docs.kernel.org/trace/ftrace.html)

A reported lost-events line drops every currently open section because an emitting thread may have changed CPUs. A process change for the same TID also interrupts its old stack. Unmatched starts and ends are counted; no synthetic end time is added. Process and thread names from the kernel row, scheduler arguments, and unknown marker payloads are discarded. Section names containing a slash are redacted by the shared trace reader.

The limit is 200,000 data rows, 1,000,000 physical lines and 64 KiB per line. The browser and CLI share the same 48 MiB compressed and 96 MiB expanded file limits as the JSON reader.

## Independent checks

Perfetto Trace Processor v59.1 read the teaching example and reported 6,500, 3,000 and 3,000 µs for its three named sections. Its upstream `bad_print.systrace` test contains a valid section beside malformed continuation lines; both programs recovered the same single 3 µs section. [Perfetto test fixture](https://github.com/google/perfetto/blob/6c8f735841e8c57bef4225ee5a12cfc4a04bf353/test/trace_processor/diff_tests/parser/atrace/bad_print.systrace)

Perfetto’s public Android monitor-contention recording was converted with `trace_processor_shell convert systrace` v59.1. The resulting 15,987,144-byte UTF-8 file contained 136,445 data rows. The table compares total section duration (µs) and completed section count using the same text in TraceTrellis and a separate Perfetto SQL query. [Upstream recording checksum](https://github.com/google/perfetto/blob/6c8f735841e8c57bef4225ee5a12cfc4a04bf353/test/data/android_monitor_contention_trace.atr.sha256)

| Section | TraceTrellis count / µs | Perfetto count / µs |
| --- | ---: | ---: |
| dequeueBuffer | 32 / 1,632 | 32 / 1,632 |
| draw | 19 / 66,491 | 19 / 66,491 |
| postAndWait | 19 / 64,638 | 19 / 64,638 |
| queueBuffer | 32 / 12,556 | 32 / 12,556 |

TraceTrellis extracted 33,096 completed synchronous sections and 1,568 point markers. Perfetto also models system activity outside this importer's scope. Only the hand-timed example is included in the repository.
