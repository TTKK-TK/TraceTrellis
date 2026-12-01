import { parseRecording } from './lib/formats.mjs';
import { readRecording } from './lib/load.mjs';

self.onmessage = async ({ data }) => {
  try {
    let file = data.file;
    if (!file && ['baseline', 'candidate'].includes(data.demo)) {
      const response = await fetch(new URL('./assets/' + data.demo + '.json', import.meta.url));
      if (!response.ok) throw Error('无法读取此页的内置记录。');
      file = await response.blob();
    }
    const trace = parseRecording(await readRecording(file));
    if (!trace.lanes.some((lane) => lane.events.length || lane.markers.length))
      throw Error('没有找到支持的耗时事件或标记。');
    self.postMessage({ ok: true, trace });
  } catch (error) {
    self.postMessage({ ok: false, message: String(error?.message || error) });
  }
};
