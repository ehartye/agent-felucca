import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSite, verifySiteDist } from '../../site/build.mjs';
import { startLocalSiteServer } from '../../site/preview-local.mjs';
import { EngineRegistry } from '../../src/engine/registry.ts';
import { parsePatchDocument } from '../../src/schema/patch.ts';

interface TestDomNode {
  tagName: string;
  id: string;
  className: string;
  htmlFor: string;
  type: string;
  min: string;
  max: string;
  step: string;
  value: string;
  textContent: string;
  children: TestDomNode[];
  parent: TestDomNode | null;
  options: Array<{ value: string; textContent: string }>;
  append(...nodes: Array<TestDomNode | string>): void;
  addEventListener(event: string, listener: () => void): void;
  focus(): void;
  dispatchInput(): void;
  innerHTML: string;
}

function createTestDom() {
  let activeElement: TestDomNode | null = null;

  function containsNode(root: TestDomNode, target: TestDomNode | null): boolean {
    if (!target) return false;
    if (root === target) return true;
    return root.children.some((child) => containsNode(child, target));
  }

  function createNode(tagName: string): TestDomNode {
    const listeners = new Map<string, Array<() => void>>();
    const node: TestDomNode = {
      tagName: tagName.toUpperCase(),
      id: '',
      className: '',
      htmlFor: '',
      type: '',
      min: '',
      max: '',
      step: '',
      value: '',
      textContent: '',
      children: [],
      parent: null,
      options: [],
      append(...items: Array<TestDomNode | string>) {
        for (const item of items) {
          if (typeof item === 'string') {
            const textNode = createNode('#text');
            textNode.textContent = item;
            textNode.parent = node;
            node.children.push(textNode);
          } else {
            item.parent = node;
            node.children.push(item);
          }
        }
      },
      addEventListener(event: string, listener: () => void) {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
      },
      focus() {
        activeElement = node;
      },
      dispatchInput() {
        for (const fn of listeners.get('input') ?? []) {
          fn();
        }
      },
      get innerHTML() {
        return '';
      },
      set innerHTML(_val: string) {
        if (containsNode(node, activeElement)) {
          activeElement = null;
        }
        node.children = [];
      },
    };
    return node;
  }

  return {
    get activeElement() {
      return activeElement;
    },
    doc: {
      createElement: createNode,
    },
  };
}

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
    expect(catalog.version).toBe('0.2.0');
    expect(catalog.patterns.length).toBe(7);
    expect(catalog.spotlights.length).toBe(9);
    expect(catalog.wasmBytes).toBeGreaterThan(10000);

    // Every built-in engine is represented across spotlights + crystal-marimba custom engine in patterns
    const spotlightEngines = new Set(catalog.spotlights.flatMap((s: { engines: string[] }) => s.engines));
    expect([...spotlightEngines].sort()).toEqual([
      'analog',
      'drum',
      'fm6',
      'lofi',
      'noise',
      'phase',
      'phys',
      'trio',
      'wheel',
    ]);

    const marimba = catalog.patterns.find((p: { id: string }) => p.id === 'crystal-marimba');
    expect(marimba).toBeDefined();
    expect(marimba?.customEngine).toBe('crystal-marimba');
    expect(marimba?.engineModuleUrl).toBe('./recipes/crystal-marimba.engine.mjs');

    const silkRoad = catalog.patterns.find((p: { id: string }) => p.id === 'silk-road-resonator');
    expect(silkRoad).toBeDefined();
    expect(silkRoad?.engines).toEqual(['phys', 'wheel', 'fm6', 'drum']);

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
      expect(html).toContain('9-Engine WASM Patch Lab');
      expect(html).toContain('Nine Built-In MIT Engines');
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

      // Verify browser WASM wrapper instantiates, reads all 9 engines + dynamic params, and renders audio with LFO + FX
      const {
        applyRecipeToLabState,
        buildLabPatchDocument,
        createLabState,
        loadBrowserWasmHost,
        syncLabParamGrid,
      } = await import('../../site/wasm-browser.js');
      const host = await loadBrowserWasmHost(`${srv.url}wasm/felucca.wasm`);
      expect(host.engines.length).toBe(9);
      const totalPresets = host.engines.reduce(
        (sum: number, eng: { presets: unknown[] }) => sum + eng.presets.length,
        0,
      );
      expect(totalPresets).toBe(54);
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

      const physIdx = host.engines.findIndex((e: { id: string }) => e.id === 'phys');
      expect(physIdx).toBe(7);
      const physModal = host.getDynamicParams({
        engineIndex: physIdx,
        presetIndex: 3,
        params: [2, 64, 48, 80, 40, 60, 60, 24],
        amp: { attack: 0, decay: 70, sustain: 0, release: 48 },
        filterTypeIndex: 0,
        fenv: 6,
        mono: false,
        gainDb: 0,
      });
      expect(physModal[1].label).toBe('INHRM');

      // Verify LOFI E1=4 (WRAM -> E2=WAV#), in-place DOM slider updates (preserving focus), and 3-pass recipe round-trip
      const testDom = createTestDom();
      const paramGrid = testDom.doc.createElement('div');
      const lfoTargetSelect = testDom.doc.createElement('select');
      for (let idx = 0; idx < 13; idx++) {
        lfoTargetSelect.options.push({ value: String(idx), textContent: idx < 5 ? 'FIXED' : `E${idx - 5}` });
      }

      const analogLabState = createLabState(host, 0, 0);
      let latestDyn = syncLabParamGrid(
        { doc: testDom.doc, paramGrid, lfoTargetSelect },
        host,
        analogLabState,
        (nextDyn) => {
          latestDyn = nextDyn;
        },
      );
      expect(paramGrid.children).toHaveLength(8);
      const initialInputs = paramGrid.children.map((cell) => cell.children[1]);
      expect(initialInputs[0].id).toBe('lab-param-0');

      // Focus #lab-param-0 on ANALOG, switch WAVE -> SYNC (5), and confirm focus + <input> identity survive
      initialInputs[0].focus();
      expect(testDom.activeElement).toBe(initialInputs[0]);
      initialInputs[0].value = '5';
      initialInputs[0].dispatchInput();
      expect(testDom.activeElement).toBe(initialInputs[0]);
      expect(paramGrid.children.map((cell) => cell.children[1])).toEqual(initialInputs);
      expect(paramGrid.children[1].children[0].children[0].textContent).toBe('E1 · SYNC');
      expect(lfoTargetSelect.options[6].textContent).toBe('E1 · SYNC');

      // Switch to LOFI (engineIndex 2), focus #lab-param-1 (WAVE), set 4 (WRAM), and verify E2 becomes WAV# in place
      const lofiIdx = host.engines.findIndex((e: { id: string }) => e.id === 'lofi');
      expect(lofiIdx).toBe(2);
      const lofiLabState = createLabState(host, lofiIdx, 0);
      latestDyn = syncLabParamGrid(
        { doc: testDom.doc, paramGrid, lfoTargetSelect },
        host,
        lofiLabState,
        (nextDyn) => {
          latestDyn = nextDyn;
        },
      );
      expect(paramGrid.children[2].children[0].children[0].textContent).toBe('E2 · DUTY');
      expect(lfoTargetSelect.options[7].textContent).toBe('E2 · DUTY');

      initialInputs[1].focus();
      expect(testDom.activeElement).toBe(initialInputs[1]);
      initialInputs[1].value = '4';
      initialInputs[1].dispatchInput();
      expect(testDom.activeElement).toBe(initialInputs[1]);
      expect(paramGrid.children.map((cell) => cell.children[1])).toEqual(initialInputs);
      expect(latestDyn[2].label).toBe('WAV#');
      expect(paramGrid.children[2].children[0].children[0].textContent).toBe('E2 · WAV#');
      expect(lfoTargetSelect.options[7].textContent).toBe('E2 · WAV#');

      initialInputs[2].value = '92';
      initialInputs[2].dispatchInput();
      const exportedLofiPatch = buildLabPatchDocument(lofiLabState, latestDyn);
      const registry = await EngineRegistry.create();
      const validatedLofi = parsePatchDocument(exportedLofiPatch, registry);
      expect(validatedLofi.engine).toBe('lofi');
      expect(validatedLofi.resolvedParams.find((p) => p.label === 'WAV#')?.value).toBe(92);

      // 3-pass applyRecipeToLabState resolves E0 -> E1 (WRAM) -> E2 (WAV#: 92) and LFO target WAV#
      const roundTripState = createLabState(host, lofiIdx, 0);
      applyRecipeToLabState(host, roundTripState, {
        ...exportedLofiPatch,
        lfo: { wave: 'tri', rateHz: 6, depth: 20, target: 'WAV#' },
      });
      expect(roundTripState.params[1]).toBe(4);
      expect(roundTripState.params[2]).toBe(92);
      expect(roundTripState.lfo?.dest).toBe(7);

      const baseState = {
        engineIndex: 0,
        presetIndex: 4,
        params: [0, 0, 64, 0, 72, 80, 24, 64],
        amp: { attack: 1, decay: 40, sustain: 20, release: 16 },
        filterTypeIndex: 0,
        fenv: 40,
        mono: true,
        gainDb: 2,
      };
      const noteEvents: Array<{ frame: number; type: 'on' | 'off'; note: number; vel?: number }> = [
        { frame: 0, type: 'on', note: 60, vel: 110 },
        { frame: 6000, type: 'off', note: 60 },
      ];

      const rendered = host.renderEvents(baseState, noteEvents, 36000);
      expect(rendered.frames).toBe(36000);
      expect(rendered.peakDb).toBeGreaterThan(-40);
      expect(rendered.peakDb).toBeLessThanOrEqual(-1.0);

      // Zero LFO + zero FX sends stays bit-exact with omitted LFO/sends
      const zeroMod = host.renderEvents(
        {
          ...baseState,
          lfo: { wave: 0, rateHz: 6, depth: 0, dest: 2 },
          sends: { chorus: 0, delay: 0, reverb: 0 },
        },
        noteEvents,
        36000,
      );
      expect(Buffer.from(zeroMod.left.buffer).equals(Buffer.from(rendered.left.buffer))).toBe(true);
      expect(Buffer.from(zeroMod.right.buffer).equals(Buffer.from(rendered.right.buffer))).toBe(true);

      // Active LFO measurably alters rendered audio while staying within safety ceiling
      const lfoRendered = host.renderEvents(
        {
          ...baseState,
          lfo: { wave: 0, rateHz: 7.5, depth: 36, dest: 2 },
        },
        noteEvents,
        36000,
      );
      expect(lfoRendered.peakDb).toBeLessThanOrEqual(-1.0);
      let lfoDiff = 0;
      for (let i = 0; i < 12000; i++) {
        lfoDiff += Math.abs(lfoRendered.left[i] - rendered.left[i]);
      }
      expect(lfoDiff).toBeGreaterThan(1);

      // Active stereo send FX adds audible delay/reverb tail and stereo width
      const fxRendered = host.renderEvents(
        {
          ...baseState,
          sends: { chorus: 35, delay: 55, reverb: 70 },
          fx: { delayTimeMs: 180, delayFeedback: 55, reverbSize: 78, reverbDamp: 32 },
        },
        noteEvents,
        36000,
      );
      expect(fxRendered.peakDb).toBeLessThanOrEqual(-1.0);
      let dryTailEnergy = 0;
      let wetTailEnergy = 0;
      let stereoDiff = 0;
      for (let i = 18000; i < 36000; i++) {
        dryTailEnergy += rendered.left[i] * rendered.left[i] + rendered.right[i] * rendered.right[i];
        wetTailEnergy += fxRendered.left[i] * fxRendered.left[i] + fxRendered.right[i] * fxRendered.right[i];
        stereoDiff += Math.abs(fxRendered.left[i] - fxRendered.right[i]);
      }
      expect(wetTailEnergy).toBeGreaterThan(dryTailEnergy + 0.01);
      expect(stereoDiff).toBeGreaterThan(0.1);
    } finally {
      await srv.close();
    }

    expect(verifySiteDist(outDir).ok).toBe(true);
  });
});
