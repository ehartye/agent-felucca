// SPDX-License-Identifier: MIT
// Local loopback static server for verifying site/dist/ (supports optional --prefix /agent-felucca and HTTP Range)

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SITE_DIST } from './build.mjs';

/** @type {Record<string, string>} */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.wav': 'audio/wav',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let dist = DEFAULT_SITE_DIST;
  let port = 47410;
  let prefix = '/agent-felucca';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dist' && argv[i + 1]) dist = resolve(argv[++i]);
    else if (argv[i] === '--port' && argv[i + 1]) port = Number(argv[++i]);
    else if (argv[i] === '--prefix' && argv[i + 1]) prefix = argv[++i];
  }
  if (!prefix.startsWith('/')) prefix = `/${prefix}`;
  if (prefix.length > 1 && prefix.endsWith('/')) prefix = prefix.slice(0, -1);
  return { dist, port, prefix };
}

export async function startLocalSiteServer({ dist = DEFAULT_SITE_DIST, port = 0, prefix = '/agent-felucca' } = {}) {
  const root = resolve(dist);
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    let pathname = decodeURIComponent(url.pathname);

    if (prefix !== '/' && pathname === prefix) {
      res.writeHead(302, { Location: `${prefix}/` });
      res.end();
      return;
    }
    if (prefix !== '/') {
      if (!pathname.startsWith(`${prefix}/`)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      pathname = pathname.slice(prefix.length);
    }

    if (pathname === '/' || pathname === '') pathname = '/index.html';
    const rel = normalize(pathname).replace(/^[/\\]+/, '');
    const full = resolve(root, rel);
    if (!full.startsWith(root) || !existsSync(full) || statSync(full).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    const size = statSync(full).size;
    const type = MIME[extname(full).toLowerCase()] || 'application/octet-stream';
    const range = req.headers.range;

    if (range && range.startsWith('bytes=')) {
      const [sStr, eStr] = range.slice(6).split('-');
      const start = sStr ? Number(sStr) : 0;
      const end = eStr ? Math.min(size - 1, Number(eStr)) : size - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
      });
      const stream = createReadStream(full, { start, end });
      res.once('close', () => {
        if (!res.writableEnded) stream.destroy();
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': String(size),
      'Accept-Ranges': 'bytes',
    });
    const stream = createReadStream(full);
    res.once('close', () => {
      if (!res.writableEnded) stream.destroy();
    });
    stream.pipe(res);
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', () => resolveListen(undefined));
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const baseUrl = `http://127.0.0.1:${actualPort}${prefix === '/' ? '/' : `${prefix}/`}`;

  return {
    server,
    port: actualPort,
    url: baseUrl,
    close: () => new Promise((res) => server.close(() => res(undefined))),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const handle = await startLocalSiteServer(opts);
  process.stdout.write(`${JSON.stringify({ ok: true, url: handle.url, dist: opts.dist })}\n`);
  const shutdown = () => {
    handle.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
