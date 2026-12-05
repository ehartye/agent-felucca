import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSite, verifySiteDist } from '../../site/build.mjs';
import { startLocalSiteServer } from '../../site/preview-local.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('GitHub Pages static showcase build', () => {
  it('builds all patterns, custom JS engine, spotlights, WASM binary, and clean relative catalog', async () => {
    const root = mkdtempSync(join(tmpdir(), 'felucca-site-test-'));
    tempDirs.push(root);
    const outDir = join(root, 'dist');

    const { catalog, check } = await buildSite({ outDir });

    expect(check.ok).toBe(true);
    expect(check.errors).toEqual([]);
    expect(catalog.patterns.length).toBe(5);
    expect(catalog.spotlights.length).toBe(6);
    expect(catalog.wasmBytes).toBeGreaterThan(10000);

    // Every built-in engine is represented across spotlights + crystal-marimba custom engine in patterns
    const spotlightEngines = new Set(catalog.spotlights.flatMap((s: { engines: string[] }) => s.engines));
    expect([...spotlightEngines].sort()).toEqual(['analog', 'lofi', 'noise', 'phase', 'trio', 'wheel']);

    const marimba = catalog.patterns.find((p: { id: string }) => p.id === 'crystal-marimba');
    expect(marimba).toBeDefined();
    expect(marimba?.customEngine).toBe('crystal-marimba');
    expect(marimba?.engineModuleUrl).toBe('./recipes/crystal-marimba.engine.mjs');

    // Every rendered WAV passes 48 kHz PCM16 header + safety ceiling checks
    for (const item of [...catalog.patterns, ...catalog.spotlights]) {
      expect(item.sampleRate).toBe(48000);
      expect(item.channels).toBe(2);
      expect(item.format).toBe('pcm16');
      expect(item.samplePeakDb).toBeLessThanOrEqual(-1.0);
      expect(item.peaks.length).toBe(120);

      const wavBytes = readFileSync(join(outDir, item.audioUrl.slice(2)));
      expect(wavBytes.toString('ascii', 0, 4)).toBe('RIFF');
      expect(wavBytes.toString('ascii', 8, 12)).toBe('WAVE');
      expect(wavBytes.readUInt16LE(20)).toBe(1); // PCM16
      expect(wavBytes.readUInt32LE(24)).toBe(48000);
    }

    // Serve under /agent-felucca prefix and verify HTTP 200 + 206 byte ranges
    const srv = await startLocalSiteServer({ dist: outDir, port: 0, prefix: '/agent-felucca' });
    try {
      const indexRes = await fetch(srv.url);
      expect(indexRes.status).toBe(200);
      const html = await indexRes.text();
      expect(html).toContain('AGENT-FELUCCA');
      expect(html).toContain('./app.js');
      expect(html).toContain('./style.css');

      const wasmRes = await fetch(`${srv.url}wasm/felucca.wasm`);
      expect(wasmRes.status).toBe(200);
      expect(wasmRes.headers.get('content-type')).toContain('application/wasm');
      expect((await wasmRes.arrayBuffer()).byteLength).toBe(catalog.wasmBytes);

      const rangeRes = await fetch(`${srv.url}media/synth-quartet.wav`, {
        headers: { Range: 'bytes=0-43' },
      });
      expect(rangeRes.status).toBe(206);
      expect((await rangeRes.arrayBuffer()).byteLength).toBe(44);

      // Verify browser WASM wrapper instantiates, reads all 6 engines + dynamic params, and renders audio
      const { loadBrowserWasmHost } = await import('../../site/wasm-browser.js');
      const host = await loadBrowserWasmHost(`${srv.url}wasm/felucca.wasm`);
      expect(host.engines.length).toBe(6);
      const analogSaw = host.getDynamicParams({
        engineIndex: 0,
        presetIndex: 0,
        params: [0, 0, 64, 0, 80, 32, 0, 64],
        amp: { attack: 2, decay: 40, sustain: 60, release: 24 },
        filterTypeIndex: 0,
        fenv: 24,
        mono: false,
        gainDb: 0,
      });
      const analogSync = host.getDynamicParams({
        engineIndex: 0,
        presetIndex: 0,
        params: [5, 64, 64, 0, 80, 32, 0, 64],
        amp: { attack: 2, decay: 40, sustain: 60, release: 24 },
        filterTypeIndex: 0,
        fenv: 24,
        mono: false,
        gainDb: 0,
      });
      expect(analogSaw[1].label).toBe('DTN');
      expect(analogSync[1].label).toBe('SYNC');
      const rendered = host.renderEvents(
        {
          engineIndex: 0,
          presetIndex: 4,
          params: [0, 0, 64, 0, 72, 80, 24, 64],
          amp: { attack: 1, decay: 40, sustain: 20, release: 20 },
          filterTypeIndex: 0,
          fenv: 40,
          mono: true,
          gainDb: 2,
        },
        [
          { frame: 0, type: 'on', note: 60, vel: 110 },
          { frame: 12000, type: 'off', note: 60 },
        ],
        24000,
      );
      expect(rendered.frames).toBe(24000);
      expect(rendered.peakDb).toBeGreaterThan(-40);
      expect(rendered.peakDb).toBeLessThanOrEqual(-1.0);
    } finally {
      await srv.close();
    }

    expect(verifySiteDist(outDir).ok).toBe(true);
  });
});
