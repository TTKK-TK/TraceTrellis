import { looksLikeSystrace } from './systrace.mjs';

const compressedLimit = 48 * 1024 * 1024;
const expandedLimit = 96 * 1024 * 1024;

/** Decode input under separate bounds for the download and its decompressed content. */
export async function readRecording(file) {
  if (!(file instanceof Blob)) throw TypeError('请选择 JSON 性能记录或 ftrace 文本。');
  if (!file.size || file.size > expandedLimit) throw RangeError('空文件或文件超过 96 MiB。');
  const header = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  const gzip = header[0] === 31 && header[1] === 139;
  if (gzip && file.size > compressedLimit) throw RangeError('压缩文件超过 48 MiB。');
  if (gzip && !globalThis.DecompressionStream) throw Error('此浏览器无法解压 gzip。请解压后打开 JSON。');
  const stream = gzip ? file.stream().pipeThrough(new DecompressionStream('gzip')) : file.stream();
  const reader = stream.getReader(),
    decoder = new TextDecoder('utf-8', { fatal: true }),
    parts = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > expandedLimit) {
        await reader.cancel();
        throw RangeError('解压后数据超过 96 MiB。');
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
  } catch (error) {
    if (error?.code === 'ERR_ENCODING_INVALID_ENCODED_DATA' ||
        error instanceof TypeError && /encod|decod/iu.test(error.message)) {
      throw TypeError('仅支持 UTF-8 JSON 或 ftrace 文本。二进制 Perfetto 记录需先转换。', {cause: error});
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
  const text = parts.join('');
  if (!/^\s*[\[{]/u.test(text) && looksLikeSystrace(text)) return text;
  try {
    return JSON.parse(text);
  } catch {
    throw Error('文件不是有效的 UTF-8 JSON 或 ftrace 文本记录。');
  }
}
