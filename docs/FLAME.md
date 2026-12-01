# 交互式火焰图

时间从左向右增加，横轴相对于第一条记录的起点。一个色块表示一个持续事件，宽度对应耗时。嵌套调用按深度分行；同一线程的菱形标记独占一行，表示某个瞬间。选中事件后可以看到它的名称、所属线程和时间。自用耗时取自轨迹解析器。

| 输入 | 操作 |
| --- | --- |
| 点击色块或菱形 | 选择事件或标记。悬停显示文字详情。 |
| 水平拖选 | 放大拖过的时间范围，支持两个方向。 |
| Ctrl / Command + 滚轮 | 以鼠标位置为中心缩放。 |
| Shift + 滚轮、触控板水平滚动 | 平移时间窗口。 |
| 普通滚轮 | 浏览画布中更多线程与深度。到达顶部或底部后，继续滚动页面。 |
| Tab，然后 ← / → | 按开始时间选择上一个或下一个事件；选择结果通过读屏状态区播报。 |
| + / −、Shift + ← / →、Home | 缩放、平移、恢复完整范围。↑ / ↓ 以一行为单位滚动轨道。 |

## 作为独立组件使用

宿主需要给画布指定 CSS 宽度和高度，例如 `width:100%;height:360px;display:block`。组件读取实际 CSS 尺寸并设置绘图缓冲区，在设备像素比 1 到 3 之间绘制。父容器尺寸变化会触发重绘。

```js
import { parseTrace } from './lib/trace.mjs';
import { mountFlame } from './lib/flame.mjs';

const trace = parseTrace([
  { name: 'layout', ph: 'X', cat: 'render', pid: 1, tid: 1, ts: 100, dur: 80 },
  { name: 'measure', ph: 'X', cat: 'render', pid: 1, tid: 1, ts: 120, dur: 25 },
]);
const plot = mountFlame(document.querySelector('canvas'), {
  onSelect(item, lane) { console.log(lane.name, item.name); },
  onWindow({ start, end }) { console.log('window in µs', start, end); },
});
plot.setData(trace, { highlight: 'measure' });
plot.setWindow(110, 160);
// When removing the component:
// plot.destroy();
```

- `setData(trace, options)` 接受解析器返回的轨迹。把轨迹当作不可变对象；数据变化时传入新的对象，让组件重建索引。对同一对象更新筛选或选择会复用索引。
- `laneIds` 可使用数组或集合。省略时显示全部线程，空数组隐藏全部线程。
- `highlight` 按名称或类别做不区分大小写的字面匹配。`selectedId` 可传 ID，或 `{ laneId, id }` 指定线程内的项目。数字序号和对应的字符串均可用。点击回调接收解析器的原始事件或标记和所属线程。
- `start`、`end` 和 `setWindow(start,end)` 使用**轨迹原始时间戳**，单位为微秒。输入超出边界时，窗口平移或缩小到合法区间。相同对象默认保持已有范围。只有用户手势才触发 `onWindow`，外部更新时间不会反向重复通知。
- `destroy()` 解除事件监听和尺寸观察，移除提示及播报元素，并恢复原来的画布可访问性属性。

## 高密度轨迹

每一行按开始时间建立索引，同时记录截至当前项目的最晚结束时间。视口缩小时，通过二分查找跳过窗口以外的区间。画布只绘制当前可见的深度行。

完整轨迹里，许多短调用可能挤进同一 CSS 像素。密集区域按像素归组，选取该组结束最晚的调用绘制；搜索命中和当前选中项会另画在上层。放大后可以分别点击这些调用，键盘也能逐项浏览。颜色由名称和类别决定，适合在缩放前后辨认同一个调用；不同事件可能共用颜色。

`node --test tests/flame.test.mjs` 包含 5 万个并排事件和 5 万层嵌套事件的绘制量检查。可选的 Chromium 测试用真实指针拖选、键盘和像素读取验证显示效果。已安装 Playwright 的环境可直接运行，或通过 `PLAYWRIGHT_MODULE` 和 `BROWSER_BIN` 指定测试工具。设置 `TRACETRELLIS_FLAME_SCREENSHOT_DIR` 会在指定目录保存测试画布的截图。
