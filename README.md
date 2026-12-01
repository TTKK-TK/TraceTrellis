# TraceTrellis · 性能轨迹对照台

在本机对照两次性能记录：选一段时间、检查火焰图，再查明哪些事件的自耗时发生了变化。

**[打开对照台](https://ttkk-tk.github.io/TraceTrellis/)**　·　[数据和时间口径](docs/FORMAT.md)　·　[样例如何测得](docs/DEMO.md)　·　[命令行与 CI 阈值](docs/CLI.md)

![TraceTrellis 实际运行时的双记录摘要、线程火焰图与热点对照](docs/workbench.jpg)

## 用样例试一次

两份记录使用相同的 35,556 条合成传感器读数。程序用两个真实线程完成去重和分站汇总，并逐项核对 128 个站点的输出。点击事件表的 **Deduplicate readings**，就能在火焰图上找到去重步骤。

在仓库附带的这一对记录中，去重的累计自耗时从 **34.833 ms** 变为 **10.031 ms**。两份记录的墙钟时长分别是 **53.428 ms** 和 **36.497 ms**。这些是一次具体运行的读数；单次采集不适合估计稳定的加速比。

## 比较自己的记录

1. 分别替换 A、B 两份记录。支持 Chrome Trace Event、Performance Timeline、[speedscope](docs/SPEEDSCOPE.md)、[Node.js / V8 CPU 采样](docs/CPU_PROFILE.md) 和 [Android ftrace 文本标记](docs/SYSTRACE.md)，文件也可以用 gzip 压缩。两个来源各自可选线程。采样记录的次数表示连续观察到的调用栈片段。
2. 点击火焰图中的事件查看起点、总耗时和自耗时，拖选区间可以放大。表格随窗口重新计算，跨线程的总量可以大于墙钟时长。
3. 按名称或类别筛选，导出当前表格的 CSV 或 JSON。文件在浏览器的工作线程内解析；导出含事件名和类别，可先检查再分享。

## 本地运行

安装 Node.js 20 或更新版本，然后运行 `npm start`。打开 <http://127.0.0.1:4175>。用 `npm test` 执行测试，用 `npm run demo` 重新测量样例，耗时会随机器负载变化。

已有 JSON 记录时，在终端运行 `node tools/compare-traces.mjs before.json.gz after.json.gz`。需要给自己的程序加计时时，仓库还提供[适用于浏览器和 Node 的记录器](docs/RECORD.md)，可以测同步代码、异步调用和即时标记。

### English

**TraceTrellis** compares local Chrome Trace Event and Performance Timeline captures. Inspect nested spans, zoom a shared relative window, and compare self time, call counts and tail durations across recordings. The included fixtures are real timings of an instrumented synthetic workload with identical verified outputs.
