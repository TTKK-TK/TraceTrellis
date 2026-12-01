import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const mime = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.mjs': 'text/javascript',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.jpg': 'image/jpeg',
};
const server = createServer(async (req, res) => {
  try {
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      return res.end();
    }
    const name =
      decodeURIComponent(new URL(req.url, 'http://localhost').pathname).slice(1) || 'index.html';
    if (name.split(/[\\/]/u).some((part) => part.startsWith('.'))) throw Error();
    const target = await realpath(resolve(root, name));
    const rel = relative(root, target);
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || !mime[extname(target)])
      throw Error();
    const contents = await readFile(target);
    res.writeHead(200, {
      'Content-Type': mime[extname(target)],
      'Cache-Control': 'no-cache',
      'Content-Length': contents.byteLength,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(req.method === 'HEAD' ? undefined : contents);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
});
server.listen(Number(process.env.PORT || 4175), '127.0.0.1', () =>
  console.log('TraceTrellis: http://127.0.0.1:' + server.address().port)
);
