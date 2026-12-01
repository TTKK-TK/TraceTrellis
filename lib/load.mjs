const compressedLimit = 48 * 1024 * 1024;
const expandedLimit = 96 * 1024 * 1024;

/** Decode input under separate bounds for the download and its decompressed content. */
export async function readRecording(file) {
  if (!(file instanceof Blob)) throw TypeError('请选择 JSON 或 JSON.GZ 文件。');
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
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(parts.join(''));
  } catch {
    throw Error('文件不是有效的 UTF-8 JSON 性能记录。');
  }
}
