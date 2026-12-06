/**
 * @lane merge
 * @subject src/preview/catalog.ts
 * @subject src/preview/server.ts
 * @subject runtime/preview/index.html
 * @subject runtime/preview/app.js
 * @subject runtime/preview/style.css
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { EngineRegistry } from '../../src/engine/registry.ts';
import { FeluccaError } from '../../src/errors.ts';
import { buildPreviewCatalog } from '../../src/preview/catalog.ts';
import { startPreviewServer, type PreviewServerHandle } from '../../src/preview/server.ts';
import { renderFileToWav } from '../../src/render/render.ts';

function makeTestWav(opts: {
  sampleRate?: number;
  channels?: number;
  frames?: number;
  float32?: boolean;
} = {}): Buffer {
  const sampleRate = opts.sampleRate ?? 48000;
  const channels = opts.channels ?? 2;
  const frames = opts.frames ?? 480; // 10 ms at 48 kHz
  const float32 = opts.float32 ?? true;
  const bitsPerSample = float32 ? 32 : 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = frames * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(float32 ? 3 : 1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < frames; i++) {
    const sample = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.25;
    for (let ch = 0; ch < channels; ch++) {
      const offset = 44 + (i * channels + ch) * bytesPerSample;
      if (float32) {
        buf.writeFloatLE(sample, offset);
      } else {
        buf.writeInt16LE(Math.round(sample * 32767), offset);
      }
    }
  }
  return buf;
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function rawHttpGet(
  port: number,
  rawPath: string,
  headers: Record<string, string> = {},
  method: 'GET' | 'HEAD' | 'POST' = 'GET',
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: rawPath,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('preview catalog and LAN HTTP server', () => {
  const tempDirs: string[] = [];
  const activeServers: PreviewServerHandle[] = [];

  function makeTempDir(prefix = 'felucca-preview-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (activeServers.length > 0) {
      const srv = activeServers.pop();
      if (srv) {
        await srv.close();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  });

  describe('buildPreviewCatalog', () => {
    it('indexes .wav files non-recursively in deterministic order and parses optional sidecars safely', () => {
      const dir = makeTempDir();
      const nested = join(dir, 'nested');
      mkdirSync(nested);

      const wavB = makeTestWav({ frames: 480 });
      const wavA = makeTestWav({ frames: 960, float32: false });
      writeFileSync(join(dir, 'z-lead.wav'), wavB);
      writeFileSync(join(dir, 'a-bass.wav'), wavA);
      writeFileSync(join(dir, 'notes.txt'), 'not audio');
      writeFileSync(join(nested, 'ignored.wav'), makeTestWav());

      // Valid sidecar with leaky absolute host path fields that must be stripped
      writeFileSync(
        join(dir, 'a-bass.wav.json'),
        JSON.stringify({
          name: 'Analog Sub Bass',
          engine: 'ANALOG',
          preset: 'Sub Bass',
          durationSec: 0.02,
          peakDb: -12.04,
          sampleRate: 48000,
          channels: 2,
          format: 'pcm16',
          outPath: join(dir, 'a-bass.wav'),
          sourceFile: join(dir, 'a-bass.patch.json'),
          nested: { absPath: join(dir, 'secret.json'), bpm: 124 },
        }),
      );

      // Malformed sidecar must not crash catalog creation
      writeFileSync(join(dir, 'z-lead.wav.json'), '{not valid json');

      const catalog = buildPreviewCatalog([dir]);
      expect(catalog.tracks).toHaveLength(2);
      expect(catalog.tracks[0].publicTrack.basename).toBe('a-bass.wav');
      expect(catalog.tracks[0].publicTrack.title).toBe('Analog Sub Bass');
      expect(catalog.tracks[0].publicTrack.url).toBe('/audio/0');
      expect(catalog.tracks[0].publicTrack.meta?.engine).toBe('ANALOG');
      expect(catalog.tracks[0].publicTrack.meta?.preset).toBe('Sub Bass');
      expect(catalog.tracks[0].publicTrack.meta?.peakDb).toBe(-12.04);
      expect(catalog.tracks[0].publicTrack.meta?.sampleRate).toBe(48000);
      expect(catalog.tracks[0].publicTrack.meta?.durationSec).toBe(0.02);

      // Second track had malformed sidecar, falls back to WAV header metadata
      expect(catalog.tracks[1].publicTrack.basename).toBe('z-lead.wav');
      expect(catalog.tracks[1].publicTrack.url).toBe('/audio/1');
      expect(catalog.tracks[1].publicTrack.meta?.sampleRate).toBe(48000);
      expect(catalog.tracks[1].publicTrack.meta?.channels).toBe(2);
      expect(catalog.tracks[1].publicTrack.meta?.format).toBe('float32');
      expect(catalog.tracks[1].publicTrack.meta?.durationSec).toBeCloseTo(0.01, 4);

      // Serialized public tracks must never leak raw absolute filesystem paths
      const serialized = JSON.stringify(catalog.tracks.map((t) => t.publicTrack));
      expect(serialized).not.toContain(dir);
      expect(serialized).not.toContain(dir.replace(/\\/g, '/'));
    });

    it('throws FeluccaError E_NOT_FOUND for missing targets or directories with no .wav files', () => {
      const emptyDir = makeTempDir();
      writeFileSync(join(emptyDir, 'readme.txt'), 'hello');

      expect(() => buildPreviewCatalog([join(emptyDir, 'does-not-exist.wav')])).toThrow(FeluccaError);
      try {
        buildPreviewCatalog([join(emptyDir, 'does-not-exist.wav')]);
      } catch (err) {
        expect(err).toBeInstanceOf(FeluccaError);
        expect((err as FeluccaError).code).toBe('E_NOT_FOUND');
      }

      try {
        buildPreviewCatalog([emptyDir]);
        expect.fail('Expected E_NOT_FOUND for empty dir');
      } catch (err) {
        expect(err).toBeInstanceOf(FeluccaError);
        expect((err as FeluccaError).code).toBe('E_NOT_FOUND');
      }
    });
  });

  describe('startPreviewServer (noToken: true)', () => {
    it('serves HTML, static assets, sanitized /api/tracks, byte-identical audio, and Range requests', async () => {
      const dir = makeTempDir();
      const wavBytes = makeTestWav({ frames: 1200, sampleRate: 48000, channels: 2, float32: true });
      const wavPath = join(dir, 'quartet.wav');
      writeFileSync(wavPath, wavBytes);
      writeFileSync(
        `${wavPath}.json`,
        JSON.stringify({
          schema: 'felucca/render-manifest@1',
          name: 'Synth Quartet',
          engine: 'ANALOG',
          preset: 'Warm Pad',
          durationSec: 0.025,
          peakDb: -12.04,
          sampleRate: 48000,
          channels: 2,
          format: 'float32',
          out: wavPath,
        }),
      );

      const handle = await startPreviewServer({
        targets: [wavPath],
        host: '127.0.0.1',
        port: 0,
        noToken: true,
      });
      activeServers.push(handle);

      expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
      expect(handle.port).toBeGreaterThan(0);
      expect(handle.token).toBeNull();

      // GET /
      const htmlRes = await rawHttpGet(handle.port, '/');
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers['content-type']).toContain('text/html');
      const html = htmlRes.body.toString('utf8');
      expect(html).toContain('/app.js');
      expect(html).toContain('/style.css');
      expect(html).toContain('quartet.wav');
      expect(html).not.toContain(dir);
      // Zero external CDN / font requests
      expect(html).not.toMatch(/https?:\/\//i);

      // Static JS and CSS served offline without external URLs
      const jsRes = await rawHttpGet(handle.port, '/app.js');
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers['content-type']).toContain('javascript');
      expect(jsRes.body.toString('utf8')).not.toMatch(/https?:\/\//i);

      const cssRes = await rawHttpGet(handle.port, '/style.css');
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers['content-type']).toContain('text/css');
      expect(cssRes.body.toString('utf8')).not.toMatch(/https?:\/\//i);

      // GET /api/tracks
      const tracksRes = await rawHttpGet(handle.port, '/api/tracks');
      expect(tracksRes.status).toBe(200);
      expect(tracksRes.headers['content-type']).toContain('application/json');
      const tracksText = tracksRes.body.toString('utf8');
      expect(tracksText).not.toContain(dir);
      expect(tracksText).not.toContain(dir.replace(/\\/g, '/'));
      const payload = JSON.parse(tracksText) as {
        count: number;
        tracks: Array<{
          id: number;
          basename: string;
          title: string;
          url: string;
          sizeBytes: number;
          meta?: {
            engine?: string;
            preset?: string;
            durationSec?: number;
            peakDb?: number;
            sampleRate?: number;
          };
        }>;
      };
      expect(payload.count).toBe(1);
      expect(payload.tracks[0].basename).toBe('quartet.wav');
      expect(payload.tracks[0].title).toBe('Synth Quartet');
      expect(payload.tracks[0].url).toBe('/audio/0');
      expect(payload.tracks[0].sizeBytes).toBe(wavBytes.length);
      expect(payload.tracks[0].meta?.engine).toBe('ANALOG');
      expect(payload.tracks[0].meta?.preset).toBe('Warm Pad');
      expect(payload.tracks[0].meta?.durationSec).toBe(0.025);
      expect(payload.tracks[0].meta?.peakDb).toBe(-12.04);
      expect(payload.tracks[0].meta?.sampleRate).toBe(48000);

      // GET /audio/0 — full byte-identical download
      const audioRes = await rawHttpGet(handle.port, '/audio/0');
      expect(audioRes.status).toBe(200);
      expect(audioRes.headers['content-type']).toBe('audio/wav');
      expect(audioRes.headers['accept-ranges']).toBe('bytes');
      expect(Number(audioRes.headers['content-length'])).toBe(wavBytes.length);
      expect(audioRes.body.equals(wavBytes)).toBe(true);

      // HEAD /audio/0
      const headRes = await rawHttpGet(handle.port, '/audio/0', {}, 'HEAD');
      expect(headRes.status).toBe(200);
      expect(headRes.headers['content-type']).toBe('audio/wav');
      expect(Number(headRes.headers['content-length'])).toBe(wavBytes.length);
      expect(headRes.body.length).toBe(0);

      // GET /audio/0 with Range: bytes=0-99 -> 206 Partial Content
      const rangeRes = await rawHttpGet(handle.port, '/audio/0', { Range: 'bytes=0-99' });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers['content-type']).toBe('audio/wav');
      expect(rangeRes.headers['accept-ranges']).toBe('bytes');
      expect(rangeRes.headers['content-range']).toBe(`bytes 0-99/${wavBytes.length}`);
      expect(Number(rangeRes.headers['content-length'])).toBe(100);
      expect(rangeRes.body.equals(wavBytes.subarray(0, 100))).toBe(true);

      // Suffix range: bytes=-64
      const suffixRes = await rawHttpGet(handle.port, '/audio/0', { Range: 'bytes=-64' });
      expect(suffixRes.status).toBe(206);
      expect(suffixRes.headers['content-range']).toBe(
        `bytes ${wavBytes.length - 64}-${wavBytes.length - 1}/${wavBytes.length}`,
      );
      expect(suffixRes.body.equals(wavBytes.subarray(wavBytes.length - 64))).toBe(true);

      // Open-ended range: bytes=100-
      const openRes = await rawHttpGet(handle.port, '/audio/0', { Range: 'bytes=100-' });
      expect(openRes.status).toBe(206);
      expect(openRes.headers['content-range']).toBe(
        `bytes 100-${wavBytes.length - 1}/${wavBytes.length}`,
      );
      expect(openRes.body.equals(wavBytes.subarray(100))).toBe(true);

      // Unsatisfiable ranges -> 416
      for (const badRange of ['bytes=999999-1000000', 'bytes=200-100', 'bytes=-0', 'items=0-10']) {
        const res416 = await rawHttpGet(handle.port, '/audio/0', { Range: badRange });
        expect(res416.status).toBe(416);
        expect(res416.headers['content-range']).toBe(`bytes */${wavBytes.length}`);
      }

      // Close cleanly and ensure port is released
      await handle.close();
      activeServers.pop();
      await expect(rawHttpGet(handle.port, '/')).rejects.toThrow();
    });

    it('returns 404 for path traversal attempts and invalid track IDs', async () => {
      const dir = makeTempDir();
      const wavPath = join(dir, 'one.wav');
      writeFileSync(wavPath, makeTestWav());

      const handle = await startPreviewServer({
        targets: [wavPath],
        host: '127.0.0.1',
        port: 0,
        noToken: true,
      });
      activeServers.push(handle);

      const badPaths = [
        '/audio/../secret',
        '/audio/999',
        '/audio/abc',
        '/audio/-1',
        '/audio/01',
        '/audio/0/extra',
        '/audio/%2e%2e/secret',
        '/../../etc/passwd',
        '/server.json',
      ];

      for (const badPath of badPaths) {
        const res = await rawHttpGet(handle.port, badPath);
        expect(res.status, `Expected 404 for ${badPath}`).toBe(404);
      }
    });
  });

  describe('token authentication and persistent server.json', () => {
    it('enforces token auth across /, /api/tracks, and /audio/0 and persists token in AGENT_FELUCCA_HOME/server.json', async () => {
      const dir = makeTempDir();
      const homeDir = makeTempDir('felucca-home-');
      const wavPath = join(dir, 'tone.wav');
      const wavBytes = makeTestWav();
      writeFileSync(wavPath, wavBytes);

      const prevHome = process.env.AGENT_FELUCCA_HOME;
      process.env.AGENT_FELUCCA_HOME = homeDir;
      try {
        const handle1 = await startPreviewServer({
          targets: [wavPath],
          host: '127.0.0.1',
          port: 0,
        });
        activeServers.push(handle1);

        expect(handle1.token).toBeTruthy();
        expect(handle1.token!.length).toBeGreaterThanOrEqual(32);
        expect(handle1.url).toBe(`http://127.0.0.1:${handle1.port}/?t=${handle1.token}`);

        const serverJsonPath = join(homeDir, 'server.json');
        expect(existsSync(serverJsonPath)).toBe(true);
        const saved = JSON.parse(readFileSync(serverJsonPath, 'utf8')) as { token: string };
        expect(saved.token).toBe(handle1.token);

        // Unauthorized requests without token -> 403
        for (const p of ['/', '/api/tracks', '/audio/0', '/app.js', '/style.css']) {
          const res = await rawHttpGet(handle1.port, p);
          expect(res.status, `Expected 403 without token for ${p}`).toBe(403);
        }

        // Wrong token -> 403
        const wrongRes = await rawHttpGet(handle1.port, '/api/tracks?t=wrong-token');
        expect(wrongRes.status).toBe(403);

        // Valid ?t=<token> -> 200
        const htmlOk = await rawHttpGet(handle1.port, `/?t=${handle1.token}`);
        expect(htmlOk.status).toBe(200);
        expect(htmlOk.body.toString('utf8')).toContain(`/app.js?t=${handle1.token}`);
        expect(htmlOk.body.toString('utf8')).toContain(`/style.css?t=${handle1.token}`);

        const apiOk = await rawHttpGet(handle1.port, `/api/tracks?t=${handle1.token}`);
        expect(apiOk.status).toBe(200);

        const audioOk = await rawHttpGet(handle1.port, `/audio/0?t=${handle1.token}`);
        expect(audioOk.status).toBe(200);
        expect(audioOk.body.equals(wavBytes)).toBe(true);

        // Valid Authorization: Bearer <token> -> 200
        const bearerOk = await rawHttpGet(handle1.port, '/api/tracks', {
          Authorization: `Bearer ${handle1.token}`,
        });
        expect(bearerOk.status).toBe(200);

        await handle1.close();
        activeServers.pop();

        // Second server reuses the same persistent token from AGENT_FELUCCA_HOME/server.json
        const handle2 = await startPreviewServer({
          targets: [wavPath],
          host: '127.0.0.1',
          port: 0,
        });
        activeServers.push(handle2);
        expect(handle2.token).toBe(handle1.token);

        await handle2.close();
        activeServers.pop();

        // Explicit ephemeral token override works without modifying server.json
        const customToken = 'custom-ephemeral-token-0123456789';
        const handle3 = await startPreviewServer({
          targets: [wavPath],
          host: '127.0.0.1',
          port: 0,
          token: customToken,
        });
        activeServers.push(handle3);
        expect(handle3.token).toBe(customToken);
        const customOk = await rawHttpGet(handle3.port, `/api/tracks?t=${customToken}`);
        expect(customOk.status).toBe(200);
        const oldDenied = await rawHttpGet(handle3.port, `/api/tracks?t=${handle1.token}`);
        expect(oldDenied.status).toBe(403);
        const stillSaved = JSON.parse(readFileSync(serverJsonPath, 'utf8')) as { token: string };
        expect(stillSaved.token).toBe(handle1.token);
      } finally {
        if (prevHome === undefined) {
          delete process.env.AGENT_FELUCCA_HOME;
        } else {
          process.env.AGENT_FELUCCA_HOME = prevHome;
        }
      }
    });
  });

  describe('Round 1 hardening regressions (F1, F5, F12, F18)', () => {
    it('[F1] maps real felucca/render-manifest@1 sidecars (samplePeakDb, presets[], engines[]) in /api/tracks and SSR HTML', async () => {
      const dir = makeTempDir('felucca-manifest-');
      const registry = await EngineRegistry.create();
      const acidInput = fileURLToPath(new URL('../../examples/analog-acid.patch.json', import.meta.url));
      const quartetInput = fileURLToPath(new URL('../../examples/synth-quartet.pattern.json', import.meta.url));

      const acidOut = join(dir, '01-acid.wav');
      const quartetOut = join(dir, '02-quartet.wav');
      const acidRender = renderFileToWav(acidInput, acidOut, registry, { manifest: true });
      const quartetRender = renderFileToWav(quartetInput, quartetOut, registry, { manifest: true });

      const handle = await startPreviewServer({
        targets: [dir],
        host: '127.0.0.1',
        port: 0,
        noToken: true,
      });
      activeServers.push(handle);

      const apiRes = await rawHttpGet(handle.port, '/api/tracks');
      expect(apiRes.status).toBe(200);
      const payload = JSON.parse(apiRes.body.toString('utf8')) as {
        count: number;
        tracks: Array<{
          basename: string;
          title: string;
          meta?: {
            engine?: string;
            engines?: string[];
            preset?: string;
            presets?: string[];
            durationSec?: number;
            peakDb?: number;
            rmsDb?: number;
            sampleRate?: number;
          };
        }>;
      };
      expect(payload.count).toBe(2);

      const acidTrack = payload.tracks[0];
      expect(acidTrack.basename).toBe('01-acid.wav');
      expect(acidTrack.title).toBe('Analog Acid Bass');
      expect(acidTrack.meta?.engine).toBe('analog');
      expect(acidTrack.meta?.engines).toEqual(['analog']);
      expect(acidTrack.meta?.preset).toBe('ACID');
      expect(acidTrack.meta?.presets).toEqual(['ACID']);
      expect(acidTrack.meta?.peakDb).toBe(acidRender.metrics.samplePeakDb);
      expect(acidTrack.meta?.rmsDb).toBe(acidRender.metrics.rmsDb);
      expect(acidTrack.meta?.durationSec).toBe(acidRender.metrics.durationSec);
      expect(acidTrack.meta?.sampleRate).toBe(48000);

      const quartetTrack = payload.tracks[1];
      expect(quartetTrack.basename).toBe('02-quartet.wav');
      expect(quartetTrack.title).toBe('Synth Quartet');
      expect(quartetTrack.meta?.engines).toEqual(['analog', 'phase', 'trio', 'wheel']);
      expect(quartetTrack.meta?.presets).toEqual(['ACID', 'BELL', 'ARP LEAD', 'SOFT FLUTE']);
      expect(quartetTrack.meta?.preset).toBe('ACID, BELL, ARP LEAD, SOFT FLUTE');
      expect(quartetTrack.meta?.peakDb).toBe(quartetRender.metrics.samplePeakDb);
      expect(quartetTrack.meta?.durationSec).toBe(quartetRender.metrics.durationSec);
      expect(quartetTrack.meta?.sampleRate).toBe(48000);

      // SSR HTML must display real numeric peak dBFS, never "PEAK --"
      const htmlRes = await rawHttpGet(handle.port, '/');
      expect(htmlRes.status).toBe(200);
      const html = htmlRes.body.toString('utf8');
      expect(html).toContain(`PEAK ${acidRender.metrics.samplePeakDb.toFixed(1)} dBFS`);
      expect(html).toContain(`PEAK ${quartetRender.metrics.samplePeakDb.toFixed(1)} dBFS`);
      expect(html).not.toContain('PEAK --');
    });

    it('[F5] dynamically re-scans target directory on GET /api/tracks and streams newly added WAVs', async () => {
      const dir = makeTempDir('felucca-reload-');
      const wav1 = makeTestWav({ frames: 480 });
      writeFileSync(join(dir, '01-first.wav'), wav1);

      const handle = await startPreviewServer({
        targets: [dir],
        host: '127.0.0.1',
        port: 0,
        noToken: true,
      });
      activeServers.push(handle);

      const initialApi = await rawHttpGet(handle.port, '/api/tracks');
      expect(initialApi.status).toBe(200);
      const initialPayload = JSON.parse(initialApi.body.toString('utf8')) as { count: number };
      expect(initialPayload.count).toBe(1);

      // Add a second WAV + manifest while server is running
      const wav2 = makeTestWav({ frames: 960, float32: false });
      const wav2Path = join(dir, '02-second.wav');
      writeFileSync(wav2Path, wav2);
      writeFileSync(
        `${wav2Path}.json`,
        JSON.stringify({
          schema: 'felucca/render-manifest@1',
          name: 'Fresh Second Render',
          engines: ['TRIO'],
          presets: ['ARP LEAD'],
          samplePeakDb: -6.25,
          durationSec: 0.02,
          sampleRate: 48000,
        }),
      );

      const reloadedApi = await rawHttpGet(handle.port, '/api/tracks');
      expect(reloadedApi.status).toBe(200);
      const reloadedPayload = JSON.parse(reloadedApi.body.toString('utf8')) as {
        count: number;
        tracks: Array<{ basename: string; title: string; url: string; meta?: { peakDb?: number } }>;
      };
      expect(reloadedPayload.count).toBe(2);
      expect(reloadedPayload.tracks[1].basename).toBe('02-second.wav');
      expect(reloadedPayload.tracks[1].title).toBe('Fresh Second Render');
      expect(reloadedPayload.tracks[1].url).toBe('/audio/1');
      expect(reloadedPayload.tracks[1].meta?.peakDb).toBe(-6.25);

      const audioRes = await rawHttpGet(handle.port, '/audio/1');
      expect(audioRes.status).toBe(200);
      expect(audioRes.headers['content-type']).toBe('audio/wav');
      expect(audioRes.body.equals(wav2)).toBe(true);

      const htmlRes = await rawHttpGet(handle.port, '/');
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.body.toString('utf8')).toContain('02-second.wav');
    });

    it('[F12] preserves dollar replacement tokens ($& $$) literally in SSR HTML track titles', async () => {
      const dir = makeTempDir('felucca-ssr-dollar-');
      const wavPath = join(dir, 'dollar.wav');
      writeFileSync(wavPath, makeTestWav());
      writeFileSync(
        `${wavPath}.json`,
        JSON.stringify({
          name: 'Lead $& $$ Patch',
        }),
      );

      const handle = await startPreviewServer({
        targets: [wavPath],
        host: '127.0.0.1',
        port: 0,
        noToken: true,
      });
      activeServers.push(handle);

      const htmlRes = await rawHttpGet(handle.port, '/');
      expect(htmlRes.status).toBe(200);
      const html = htmlRes.body.toString('utf8');
      expect(html).toContain('Lead $&amp; $$ Patch');
      expect(html).not.toContain('<!--__FELUCCA_TRACKS_HTML__-->');
    });

    it('[F18] app.js falls back to script src token when window.location.search lacks ?t=', async () => {
      const dir = makeTempDir('felucca-app-token-');
      const wavPath = join(dir, 'tone.wav');
      writeFileSync(wavPath, makeTestWav());

      const handle = await startPreviewServer({
        targets: [wavPath],
        host: '127.0.0.1',
        port: 0,
        noToken: true,
      });
      activeServers.push(handle);

      const jsRes = await rawHttpGet(handle.port, '/app.js');
      expect(jsRes.status).toBe(200);
      const jsSource = jsRes.body.toString('utf8');
      expect(jsSource).toContain('document.currentScript');
    });
  });

  describe('Round 2 hardening regressions (R2-F1, R2-F3, R2-F6)', () => {
    it('[R2-F1] keeps surviving targets listed when a sibling standalone target is deleted during live refresh', async () => {
      const dir = makeTempDir('felucca-r2-f1-dir-');
      const otherDir = makeTempDir('felucca-r2-f1-file-');
      const dirWav = makeTestWav({ frames: 480 });
      const standaloneWav = makeTestWav({ frames: 960, float32: false });
      const dirWavPath = join(dir, 'keep.wav');
      const standalonePath = join(otherDir, 'vanish.wav');
      writeFileSync(dirWavPath, dirWav);
      writeFileSync(standalonePath, standaloneWav);

      const handle = await startPreviewServer({
        targets: [dir, standalonePath],
        host: '127.0.0.1',
        port: 0,
        noToken: true,
      });
      activeServers.push(handle);

      const beforeRes = await rawHttpGet(handle.port, '/api/tracks');
      expect(beforeRes.status).toBe(200);
      const beforePayload = JSON.parse(beforeRes.body.toString('utf8')) as {
        count: number;
        tracks: Array<{ basename: string }>;
      };
      expect(beforePayload.count).toBe(2);

      // Delete the standalone target while server is running
      unlinkSync(standalonePath);

      const afterRes = await rawHttpGet(handle.port, '/api/tracks');
      expect(afterRes.status).toBe(200);
      const afterPayload = JSON.parse(afterRes.body.toString('utf8')) as {
        count: number;
        tracks: Array<{ id: number; basename: string; url: string }>;
      };
      expect(afterPayload.count).toBe(1);
      expect(afterPayload.tracks[0].basename).toBe('keep.wav');

      const audioRes = await rawHttpGet(handle.port, afterPayload.tracks[0].url);
      expect(audioRes.status).toBe(200);
      expect(audioRes.body.equals(dirWav)).toBe(true);
    });

    it('[R2-F3] preserves stable numeric track IDs across live refreshes when a lexicographically earlier WAV is added', async () => {
      const dir = makeTempDir('felucca-r2-f3-');
      const wavB = makeTestWav({ frames: 480, float32: true });
      const wavA = makeTestWav({ frames: 720, float32: false });
      writeFileSync(join(dir, 'b.wav'), wavB);

      const handle = await startPreviewServer({
        targets: [dir],
        host: '127.0.0.1',
        port: 0,
        noToken: true,
      });
      activeServers.push(handle);

      const firstRes = await rawHttpGet(handle.port, '/api/tracks');
      expect(firstRes.status).toBe(200);
      const firstPayload = JSON.parse(firstRes.body.toString('utf8')) as {
        tracks: Array<{ id: number; basename: string; url: string }>;
      };
      expect(firstPayload.tracks).toHaveLength(1);
      expect(firstPayload.tracks[0].basename).toBe('b.wav');
      expect(firstPayload.tracks[0].id).toBe(0);
      expect(firstPayload.tracks[0].url).toBe('/audio/0');

      // Add a.wav which sorts alphabetically BEFORE b.wav
      writeFileSync(join(dir, 'a.wav'), wavA);

      const secondRes = await rawHttpGet(handle.port, '/api/tracks');
      expect(secondRes.status).toBe(200);
      const secondPayload = JSON.parse(secondRes.body.toString('utf8')) as {
        tracks: Array<{ id: number; basename: string; url: string }>;
      };
      expect(secondPayload.tracks).toHaveLength(2);
      // Display order remains sorted (a.wav, b.wav), but IDs are stable (b.wav -> 0, a.wav -> 1)
      expect(secondPayload.tracks[0].basename).toBe('a.wav');
      expect(secondPayload.tracks[0].id).toBe(1);
      expect(secondPayload.tracks[0].url).toBe('/audio/1');
      expect(secondPayload.tracks[1].basename).toBe('b.wav');
      expect(secondPayload.tracks[1].id).toBe(0);
      expect(secondPayload.tracks[1].url).toBe('/audio/0');

      const audio0 = await rawHttpGet(handle.port, '/audio/0');
      expect(audio0.status).toBe(200);
      expect(audio0.body.equals(wavB)).toBe(true);

      const audio1 = await rawHttpGet(handle.port, '/audio/1');
      expect(audio1.status).toBe(200);
      expect(audio1.body.equals(wavA)).toBe(true);
    });

    it('[R2-F6] rejects contradictory { token, noToken: true } options with FeluccaError E_USAGE', async () => {
      const dir = makeTempDir('felucca-r2-f6-');
      const wavPath = join(dir, 'tone.wav');
      writeFileSync(wavPath, makeTestWav());

      let caught: unknown;
      try {
        const handle = await startPreviewServer({
          targets: [wavPath],
          host: '127.0.0.1',
          port: 0,
          token: 'secret',
          noToken: true,
        });
        activeServers.push(handle);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(FeluccaError);
      expect((caught as FeluccaError).code).toBe('E_USAGE');
    });
  });

  describe('v0.2 hardening regressions (F16, F17, F19)', () => {
    it('[F16] parses WAV headers accurately past > 4 KB leading JUNK/bext chunks', () => {
      const dir = makeTempDir('felucca-f16-junk-');
      const sampleRate = 48000;
      const channels = 2;
      const frames = 2400; // 0.05s at 48 kHz
      const dataSize = frames * channels * 4;
      const junkSize = 8192; // 8 KiB (> 4096 byte initial buffer!)
      const totalSize = 12 + (8 + junkSize) + 24 + (8 + dataSize);
      const buf = Buffer.alloc(totalSize);

      buf.write('RIFF', 0, 'ascii');
      buf.writeUInt32LE(totalSize - 8, 4);
      buf.write('WAVE', 8, 'ascii');

      // 8 KiB JUNK chunk at offset 12
      buf.write('JUNK', 12, 'ascii');
      buf.writeUInt32LE(junkSize, 16);

      // fmt chunk at offset 12 + 8 + 8192 = 8212
      const fmtOff = 20 + junkSize;
      buf.write('fmt ', fmtOff, 'ascii');
      buf.writeUInt32LE(16, fmtOff + 4);
      buf.writeUInt16LE(3, fmtOff + 8); // IEEE float32
      buf.writeUInt16LE(channels, fmtOff + 10);
      buf.writeUInt32LE(sampleRate, fmtOff + 12);
      buf.writeUInt32LE(sampleRate * channels * 4, fmtOff + 16);
      buf.writeUInt16LE(channels * 4, fmtOff + 20);
      buf.writeUInt16LE(32, fmtOff + 22);

      // data chunk at offset fmtOff + 24
      const dataOff = fmtOff + 24;
      buf.write('data', dataOff, 'ascii');
      buf.writeUInt32LE(dataSize, dataOff + 4);

      const wavPath = join(dir, 'broadcast-junk.wav');
      writeFileSync(wavPath, buf);

      const catalog = buildPreviewCatalog([wavPath]);
      expect(catalog.tracks).toHaveLength(1);
      const meta = catalog.tracks[0].publicTrack.meta;
      expect(meta?.sampleRate).toBe(48000);
      expect(meta?.channels).toBe(2);
      expect(meta?.format).toBe('float32');
      expect(meta?.durationSec).toBeCloseTo(0.05, 4);
    });

    it('[F17] atomically converges on a single server.json token across concurrent cold-start processes', async () => {
      const dir = makeTempDir('felucca-f17-wav-');
      const homeDir = makeTempDir('felucca-f17-home-');
      const wavPath = join(dir, 'cold.wav');
      writeFileSync(wavPath, makeTestWav());

      const serverModuleUrl = new URL('../../src/preview/server.ts', import.meta.url).href;
      const workerCode = [
        `const { startPreviewServer } = await import(${JSON.stringify(serverModuleUrl)});`,
        `const srv = await startPreviewServer({ targets: [${JSON.stringify(wavPath)}], host: '127.0.0.1', port: 0, homeDir: ${JSON.stringify(homeDir)} });`,
        `process.stdout.write(srv.token + '\\n');`,
        `await srv.close();`,
      ].join(' ');

      const spawnColdWorker = (): Promise<string> =>
        new Promise((resolveToken, rejectToken) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
          let out = '';
          let err = '';
          child.stdout.setEncoding('utf8');
          child.stderr.setEncoding('utf8');
          child.stdout.on('data', (chunk: string) => {
            out += chunk;
          });
          child.stderr.on('data', (chunk: string) => {
            err += chunk;
          });
          child.on('exit', (code) => {
            if (code !== 0) {
              rejectToken(new Error(`Cold worker exited ${String(code)}: ${err}`));
            } else {
              resolveToken(out.trim());
            }
          });
        });

      const tokens = await Promise.all([
        spawnColdWorker(),
        spawnColdWorker(),
        spawnColdWorker(),
        spawnColdWorker(),
      ]);

      expect(tokens[0].length).toBeGreaterThanOrEqual(32);
      expect(new Set(tokens).size).toBe(1);

      const saved = JSON.parse(readFileSync(join(homeDir, 'server.json'), 'utf8')) as {
        token: string;
      };
      expect(saved.token).toBe(tokens[0]);
    });

    it('[F19] scrubs inline Windows and POSIX user-home paths embedded mid-sentence inside sidecar strings', () => {
      const dir = makeTempDir('felucca-f19-scrub-');
      const wavPath = join(dir, 'inline-leak.wav');
      writeFileSync(wavPath, makeTestWav());

      const winInline = ['C:', 'Users', 'alice', 'music', 'lead.patch.json'].join('\\');
      const macInline = ['', 'Users', 'alice', 'music', 'lead.patch.json'].join('/');
      const linuxInline = ['', 'home', 'alice', 'music', 'lead.patch.json'].join('/');

      writeFileSync(
        `${wavPath}.json`,
        JSON.stringify({
          name: 'Clean Synth Lead',
          notes: `Rendered from ${winInline} with 3/16 dotted delay at 120 BPM`,
          comments: [
            `macOS source (${macInline}) verified`,
            `Linux build ${linuxInline}, 1/4 LFO sync ok`,
          ],
        }),
      );

      const catalog = buildPreviewCatalog([wavPath]);
      const publicJson = JSON.stringify(catalog.publicTracks);

      expect(publicJson).not.toContain('alice');
      expect(publicJson).not.toContain(winInline);
      expect(publicJson).not.toContain(macInline);
      expect(publicJson).not.toContain(linuxInline);
      expect(publicJson).toContain('<redacted-path>');
      // Musical fractions and surrounding prose remain intact
      expect(publicJson).toContain('3/16 dotted delay');
      expect(publicJson).toContain('1/4 LFO sync ok');
    });
  });
});
