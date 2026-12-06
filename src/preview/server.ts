import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createReadStream,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FeluccaError } from '../errors.ts';
import { buildPreviewCatalog, type CatalogEntry, type PreviewCatalog, type PublicTrack } from './catalog.ts';

export interface PreviewServerOptions {
  targets: readonly string[];
  host?: string;
  port?: number;
  token?: string;
  noToken?: boolean;
  homeDir?: string;
  assetsDir?: string;
}

export interface PreviewServerHandle {
  host: string;
  port: number;
  url: string;
  lanUrls: readonly string[];
  token: string | null;
  tokenFile: string | null;
  trackCount: number;
  tracks: readonly PublicTrack[];
  close: () => Promise<void>;
}

interface ResolvedToken {
  token: string | null;
  tokenFile: string | null;
}

interface ByteRange {
  start: number;
  end: number;
}

const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 47401;
const DEFAULT_ASSETS_DIR = fileURLToPath(new URL('../../runtime/preview', import.meta.url));
const AUDIO_ROUTE_RE = /^\/audio\/(0|[1-9][0-9]*)$/;
const UNSAFE_RAW_PATH_RE = /(\.\.|\\|%2e|%2f|%5c|%00|\0)/i;

function resolveHomeDir(override?: string): string {
  if (override && override.trim().length > 0) {
    return override;
  }
  const envHome = process.env.AGENT_FELUCCA_HOME;
  if (envHome && envHome.trim().length > 0) {
    return envHome;
  }
  return join(homedir(), '.agent-felucca');
}

function tryReadValidToken(tokenFile: string): string | null {
  try {
    const raw = readFileSync(tokenFile, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const existing = (parsed as Record<string, unknown>).token;
      if (typeof existing === 'string' && existing.trim().length >= 16) {
        return existing.trim();
      }
    }
  } catch {
    // Missing or unreadable token file
  }
  return null;
}

export function resolvePreviewToken(opts: PreviewServerOptions): ResolvedToken {
  if (opts.noToken && opts.token !== undefined) {
    throw new FeluccaError('E_USAGE', 'Cannot specify both token and noToken.', {
      hint: 'Pass either --token <value> or --no-token, not both.',
    });
  }

  if (opts.noToken) {
    return { token: null, tokenFile: null };
  }

  if (opts.token !== undefined) {
    const trimmed = opts.token.trim();
    if (trimmed.length === 0) {
      throw new FeluccaError('E_USAGE', 'Preview --token must be a non-empty string.', {
        hint: 'Pass a non-empty token string or use --no-token to disable authentication.',
      });
    }
    return { token: trimmed, tokenFile: null };
  }

  const homeDir = resolveHomeDir(opts.homeDir);
  const tokenFile = join(homeDir, 'server.json');

  const existingAtStart = tryReadValidToken(tokenFile);
  if (existingAtStart !== null) {
    return { token: existingAtStart, tokenFile };
  }

  const freshToken = randomBytes(24).toString('hex');
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const tempFile = `${tokenFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const payload = JSON.stringify(
    {
      token: freshToken,
      createdAt: new Date().toISOString(),
    },
    null,
    2,
  );
  writeFileSync(tempFile, `${payload}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });

  try {
    linkSync(tempFile, tokenFile);
    return { token: freshToken, tokenFile };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      const waitBuf = new Int32Array(new SharedArrayBuffer(4));
      for (let attempt = 0; attempt < 10; attempt++) {
        const winner = tryReadValidToken(tokenFile);
        if (winner !== null) {
          return { token: winner, tokenFile };
        }
        Atomics.wait(waitBuf, 0, 0, 5);
      }
      // Heal pre-existing corrupt server.json if no valid token could be read
      renameSync(tempFile, tokenFile);
      return { token: freshToken, tokenFile };
    }
    throw err;
  } finally {
    try {
      unlinkSync(tempFile);
    } catch {
      // tempFile already unlinked or renamed
    }
  }
}

function hashToken(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function extractRequestToken(req: IncomingMessage, parsedUrl: URL): string | null {
  const queryToken = parsedUrl.searchParams.get('t');
  if (queryToken !== null && queryToken.length > 0) {
    return queryToken;
  }

  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match && match[1].trim().length > 0) {
      return match[1].trim();
    }
  }

  const customHeader = req.headers['x-felucca-token'];
  if (typeof customHeader === 'string' && customHeader.trim().length > 0) {
    return customHeader.trim();
  }

  return null;
}

function isTokenAuthorized(candidate: string | null, expectedDigest: Buffer): boolean {
  if (!candidate) {
    return false;
  }
  const candidateDigest = hashToken(candidate);
  return timingSafeEqual(candidateDigest, expectedDigest);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHeaderFilename(name: string): string {
  return name.replace(/["\\\r\n]/g, '_');
}

function renderSsrTrackList(tracks: readonly PublicTrack[], tokenQuery: string): string {
  return tracks
    .map((track) => {
      const idxLabel = String(track.id + 1).padStart(2, '0');
      const src = `${track.url}${tokenQuery}`;
      const duration =
        track.meta?.durationSec !== undefined ? `${track.meta.durationSec.toFixed(2)}s` : '--';
      const peak =
        track.meta?.peakDb !== undefined ? `${track.meta.peakDb.toFixed(1)} dBFS` : '--';
      const rate =
        track.meta?.sampleRate !== undefined
          ? `${(track.meta.sampleRate / 1000).toFixed(1).replace(/\.0$/, '')} kHz`
          : '48 kHz';
      return [
        `<article class="track-card" data-track-id="${track.id}">`,
        `  <header class="track-header">`,
        `    <span class="track-index">${idxLabel}</span>`,
        `    <div class="track-titles">`,
        `      <h2 class="track-title">${escapeHtml(track.title)}</h2>`,
        `      <p class="track-basename">${escapeHtml(track.basename)}</p>`,
        `    </div>`,
        `  </header>`,
        `  <div class="oled-readout">`,
        `    <span class="oled-cell">DUR ${escapeHtml(duration)}</span>`,
        `    <span class="oled-cell">PEAK ${escapeHtml(peak)}</span>`,
        `    <span class="oled-cell">${escapeHtml(rate)}</span>`,
        `  </div>`,
        `  <audio class="track-audio" controls preload="metadata" src="${escapeHtml(src)}"></audio>`,
        `</article>`,
      ].join('\n');
    })
    .join('\n');
}

function parseSingleByteRange(rangeHeader: string, totalSize: number): ByteRange | 'unsatisfiable' {
  if (totalSize <= 0) {
    return 'unsatisfiable';
  }
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) {
    return 'unsatisfiable';
  }
  const spec = trimmed.slice(6).trim();
  // Reject multi-range requests (comma-separated) cleanly as unsatisfiable for single-stream WAV
  if (spec.length === 0 || spec.includes(',')) {
    return 'unsatisfiable';
  }

  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) {
    return 'unsatisfiable';
  }

  const startPart = spec.slice(0, dashIdx).trim();
  const endPart = spec.slice(dashIdx + 1).trim();

  if (startPart === '' && endPart === '') {
    return 'unsatisfiable';
  }

  if (startPart === '') {
    // Suffix byte range: bytes=-N
    if (!/^[0-9]+$/.test(endPart)) {
      return 'unsatisfiable';
    }
    const suffixLength = Number(endPart);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return 'unsatisfiable';
    }
    const start = Math.max(0, totalSize - suffixLength);
    return { start, end: totalSize - 1 };
  }

  if (!/^[0-9]+$/.test(startPart)) {
    return 'unsatisfiable';
  }
  const start = Number(startPart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return 'unsatisfiable';
  }

  if (endPart === '') {
    return { start, end: totalSize - 1 };
  }

  if (!/^[0-9]+$/.test(endPart)) {
    return 'unsatisfiable';
  }
  const requestedEnd = Number(endPart);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return 'unsatisfiable';
  }

  return {
    start,
    end: Math.min(requestedEnd, totalSize - 1),
  };
}

function sendText(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string,
  isHead: boolean,
  extraHeaders: Record<string, string> = {},
): void {
  const buf = Buffer.from(body, 'utf8');
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  if (isHead) {
    res.end();
  } else {
    res.end(buf);
  }
}

function pipeFileStream(
  res: ServerResponse,
  filePath: string,
  range?: ByteRange,
): void {
  const stream =
    range !== undefined
      ? createReadStream(filePath, { start: range.start, end: range.end })
      : createReadStream(filePath);

  const onResponseClose = () => {
    if (!res.writableEnded) {
      stream.destroy();
    }
  };

  res.once('close', onResponseClose);
  stream.once('end', () => {
    res.off('close', onResponseClose);
  });
  stream.on('error', () => {
    res.off('close', onResponseClose);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    if (!res.destroyed) {
      res.destroy();
    }
  });
  stream.pipe(res);
}

function sendAudio(
  req: IncomingMessage,
  res: ServerResponse,
  entry: CatalogEntry,
  isHead: boolean,
): void {
  let totalSize: number;
  try {
    const st = statSync(entry.filePath);
    if (!st.isFile()) {
      sendText(res, 404, 'text/plain; charset=utf-8', 'Not Found\n', isHead);
      return;
    }
    totalSize = st.size;
  } catch {
    sendText(res, 404, 'text/plain; charset=utf-8', 'Not Found\n', isHead);
    return;
  }

  const baseHeaders: Record<string, string> = {
    'Content-Type': 'audio/wav',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `inline; filename="${sanitizeHeaderFilename(entry.publicTrack.basename)}"`,
  };

  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === 'string' && rangeHeader.trim().length > 0) {
    const parsed = parseSingleByteRange(rangeHeader, totalSize);
    if (parsed === 'unsatisfiable') {
      res.writeHead(416, {
        ...baseHeaders,
        'Content-Range': `bytes */${totalSize}`,
        'Content-Length': '0',
      });
      res.end();
      return;
    }

    const chunkLen = parsed.end - parsed.start + 1;
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${parsed.start}-${parsed.end}/${totalSize}`,
      'Content-Length': String(chunkLen),
    });

    if (isHead) {
      res.end();
      return;
    }

    pipeFileStream(res, entry.filePath, parsed);
    return;
  }

  res.writeHead(200, {
    ...baseHeaders,
    'Content-Length': String(totalSize),
  });

  if (isHead || totalSize === 0) {
    res.end();
    return;
  }

  pipeFileStream(res, entry.filePath);
}

function collectLanUrls(bindHost: string, port: number, tokenQuery: string): string[] {
  if (bindHost !== '0.0.0.0' && bindHost !== '::') {
    return [];
  }
  const urls: string[] = [];
  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const iface of entries) {
      if (iface.family === 'IPv4' && !iface.internal) {
        urls.push(`http://${iface.address}:${port}/${tokenQuery}`);
      }
    }
  }
  return urls;
}

function formatPrimaryUrl(bindHost: string, port: number, tokenQuery: string): string {
  const displayHost = bindHost === '0.0.0.0' || bindHost === '::' ? '127.0.0.1' : bindHost;
  const hostPart = displayHost.includes(':') ? `[${displayHost}]` : displayHost;
  return `http://${hostPart}:${port}/${tokenQuery}`;
}

export async function startPreviewServer(opts: PreviewServerOptions): Promise<PreviewServerHandle> {
  const host = opts.host ?? DEFAULT_HOST;
  const requestedPort = opts.port ?? DEFAULT_PORT;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new FeluccaError('E_USAGE', `Invalid preview port: ${String(requestedPort)}`, {
      received: requestedPort,
      hint: 'Use a TCP port between 0 and 65535 (0 assigns an ephemeral port).',
    });
  }

  const targetList = [...opts.targets];
  const pathToId = new Map<string, number>();
  let nextId = 0;
  let idToTrack = new Map<number, CatalogEntry>();

  const normalizeTrackKey = (filePath: string): string =>
    process.platform === 'win32' ? filePath.toLowerCase() : filePath;

  const assignStableIds = (rawCatalog: PreviewCatalog): PreviewCatalog => {
    const nextIdMap = new Map<number, CatalogEntry>();
    const remappedTracks: CatalogEntry[] = rawCatalog.tracks.map((entry) => {
      const key = normalizeTrackKey(entry.filePath);
      let stableId = pathToId.get(key);
      if (stableId === undefined) {
        stableId = nextId++;
        pathToId.set(key, stableId);
      }
      const remappedPublic: PublicTrack = {
        ...entry.publicTrack,
        id: stableId,
        url: `/audio/${stableId}`,
      };
      const remappedEntry: CatalogEntry = {
        ...entry,
        publicTrack: remappedPublic,
      };
      nextIdMap.set(stableId, remappedEntry);
      return remappedEntry;
    });
    idToTrack = nextIdMap;
    return {
      tracks: remappedTracks,
      publicTracks: remappedTracks.map((t) => t.publicTrack),
    };
  };

  let currentCatalog: PreviewCatalog = assignStableIds(buildPreviewCatalog(targetList));
  const { token, tokenFile } = resolvePreviewToken(opts);
  const expectedTokenDigest = token !== null ? hashToken(token) : null;
  const tokenQuery = token !== null ? `?t=${encodeURIComponent(token)}` : '';

  const assetsDir = opts.assetsDir ?? DEFAULT_ASSETS_DIR;
  let indexTemplate: string;
  let appJs: string;
  let styleCss: string;
  try {
    indexTemplate = readFileSync(join(assetsDir, 'index.html'), 'utf8');
    appJs = readFileSync(join(assetsDir, 'app.js'), 'utf8');
    styleCss = readFileSync(join(assetsDir, 'style.css'), 'utf8');
  } catch (err) {
    throw new FeluccaError('E_INTERNAL', 'Preview UI assets are missing or unreadable.', {
      cause: err,
      hint: 'Reinstall or check runtime/preview assets.',
    });
  }

  const refreshCatalog = (): PreviewCatalog => {
    try {
      currentCatalog = assignStableIds(buildPreviewCatalog(targetList, { lenient: true }));
    } catch (err) {
      if (err instanceof FeluccaError && err.code === 'E_NOT_FOUND') {
        idToTrack = new Map<number, CatalogEntry>();
        currentCatalog = { tracks: [], publicTracks: [] };
      } else {
        throw err;
      }
    }
    return currentCatalog;
  };

  const renderIndexHtml = (catalog: PreviewCatalog): string => {
    const ssrTracksHtml = renderSsrTrackList(catalog.publicTracks, tokenQuery);
    const trackCountStr = String(catalog.publicTracks.length).padStart(2, '0');
    return indexTemplate
      .replace('href="/style.css"', () => `href="/style.css${tokenQuery}"`)
      .replace('src="/app.js"', () => `src="/app.js${tokenQuery}"`)
      .replace('<!--__FELUCCA_TRACK_COUNT__-->', () => trackCountStr)
      .replace('<!--__FELUCCA_TRACKS_HTML__-->', () => ssrTracksHtml);
  };

  const serializeTracksJson = (catalog: PreviewCatalog): string =>
    JSON.stringify({
      schema: 'felucca/preview@1',
      count: catalog.publicTracks.length,
      tracks: catalog.publicTracks,
    });

  const server = http.createServer((req, res) => {
    try {
      const method = req.method ?? 'GET';
      const isHead = method === 'HEAD';
      if (method !== 'GET' && method !== 'HEAD') {
        sendText(res, 405, 'text/plain; charset=utf-8', 'Method Not Allowed\n', false, {
          Allow: 'GET, HEAD',
        });
        return;
      }

      const rawUrl = req.url ?? '/';
      const rawPathPart = rawUrl.split('?')[0] ?? '/';

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl, 'http://localhost');
      } catch {
        sendText(res, 400, 'text/plain; charset=utf-8', 'Bad Request\n', isHead);
        return;
      }

      // Enforce authentication gate before route dispatch so unauthenticated callers cannot probe routes.
      if (expectedTokenDigest !== null) {
        const candidate = extractRequestToken(req, parsedUrl);
        if (!isTokenAuthorized(candidate, expectedTokenDigest)) {
          sendText(
            res,
            403,
            'application/json; charset=utf-8',
            JSON.stringify({
              error: {
                code: 'E_FORBIDDEN',
                message: 'Valid preview token required via ?t=<token> or Authorization: Bearer <token>.',
              },
            }),
            isHead,
          );
          return;
        }
      }

      // Reject path traversal and encoded separator attempts on the raw path before normalization.
      if (UNSAFE_RAW_PATH_RE.test(rawPathPart)) {
        sendText(res, 404, 'text/plain; charset=utf-8', 'Not Found\n', isHead);
        return;
      }

      const pathname = parsedUrl.pathname;

      if (pathname === '/') {
        const freshCatalog = refreshCatalog();
        sendText(res, 200, 'text/html; charset=utf-8', renderIndexHtml(freshCatalog), isHead, {
          'Content-Security-Policy':
            "default-src 'self'; media-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        });
        return;
      }

      if (pathname === '/app.js') {
        sendText(res, 200, 'text/javascript; charset=utf-8', appJs, isHead);
        return;
      }

      if (pathname === '/style.css') {
        sendText(res, 200, 'text/css; charset=utf-8', styleCss, isHead);
        return;
      }

      if (pathname === '/api/tracks') {
        const freshCatalog = refreshCatalog();
        sendText(res, 200, 'application/json; charset=utf-8', serializeTracksJson(freshCatalog), isHead);
        return;
      }

      const audioMatch = AUDIO_ROUTE_RE.exec(pathname);
      if (audioMatch) {
        const idx = Number(audioMatch[1]);
        if (Number.isSafeInteger(idx) && idx >= 0) {
          let entry = idToTrack.get(idx);
          if (!entry) {
            refreshCatalog();
            entry = idToTrack.get(idx);
          }
          if (entry) {
            sendAudio(req, res, entry, isHead);
            return;
          }
        }
        sendText(res, 404, 'text/plain; charset=utf-8', 'Not Found\n', isHead);
        return;
      }

      sendText(res, 404, 'text/plain; charset=utf-8', 'Not Found\n', isHead);
    } catch {
      if (!res.headersSent) {
        const body = JSON.stringify({ ok: false, error: 'Internal preview error' });
        const buf = Buffer.from(body, 'utf8');
        res.writeHead(500, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(buf.length),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        if (req.method === 'HEAD') {
          res.end();
        } else {
          res.end(buf);
        }
      } else if (!res.destroyed) {
        res.destroy();
      }
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      rejectListen(
        new FeluccaError('E_INTERNAL', `Failed to start preview server on ${host}:${requestedPort}: ${err.message}`, {
          cause: err,
          hint: 'Check whether the port is already in use or pass --port 0 for an ephemeral port.',
        }),
      );
    };
    const onListening = () => {
      server.off('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(requestedPort, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr !== null ? addr.port : requestedPort;
  const primaryUrl = formatPrimaryUrl(host, actualPort, tokenQuery);
  const lanUrls = collectLanUrls(host, actualPort, tokenQuery);

  let closed = false;
  const close = (): Promise<void> => {
    if (closed) {
      return Promise.resolve();
    }
    closed = true;
    return new Promise<void>((resolveClose, rejectClose) => {
      server.close((err) => {
        if (err) {
          rejectClose(err);
        } else {
          resolveClose();
        }
      });
      server.closeAllConnections();
    });
  };

  return {
    host,
    port: actualPort,
    url: primaryUrl,
    lanUrls,
    token,
    tokenFile,
    get trackCount(): number {
      return currentCatalog.publicTracks.length;
    },
    get tracks(): readonly PublicTrack[] {
      return currentCatalog.publicTracks;
    },
    close,
  };
}
