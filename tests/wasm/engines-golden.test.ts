/** @lane merge */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { P_INDEX, SOFT_CLIP_CEILING, softClipSample } from '../../src/engine/types.ts';
import { DEFAULT_WASM_PATH, SAMPLE_RATE, WasmSynthHost } from '../../src/wasm/host.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const GOLDEN_PATH = resolve(__dirname, 'golden-48k.json');
const TABLES_PATH = resolve(REPO_ROOT, 'dsp/fe_tables_48k.h');

interface GoldenEntry {
  engine: string;
  presetIndex: number;
  presetName: string;
  sha256: string;
  peak: number;
}

interface GoldenFile {
  sampleRate: number;
  frames: number;
  entries: GoldenEntry[];
}

const PHRASE_FRAMES = 28800; // 0.6s at 48 kHz

function renderPresetPhrase(
  host: WasmSynthHost,
  engineIndex: number,
  presetIndex: number,
): { left: Float32Array; right: Float32Array; sha256: string; peak: number } {
  host.reset();
  host.setEngine(0, engineIndex);
  host.loadPreset(0, presetIndex);
  host.setPartMix(0, 32767, 0);

  const left = new Float32Array(PHRASE_FRAMES);
  const right = new Float32Array(PHRASE_FRAMES);

  host.noteOn(0, 48, 110);
  host.renderInto(left, right, 4800, 0);

  host.noteOn(0, 60, 100);
  host.renderInto(left, right, 4800, 4800);

  host.noteOn(0, 67, 90);
  host.renderInto(left, right, 9600, 9600);

  host.allNotesOff(0);
  host.renderInto(left, right, 9600, 19200);

  let peak = 0;
  for (let i = 0; i < PHRASE_FRAMES; i++) {
    const l = left[i];
    const r = right[i];
    if (!Number.isFinite(l) || !Number.isFinite(r)) {
      throw new Error(`Non-finite sample at frame ${i}: L=${l}, R=${r}`);
    }
    const al = Math.abs(l);
    const ar = Math.abs(r);
    if (al > peak) peak = al;
    if (ar > peak) peak = ar;
  }

  const hash = createHash('sha256');
  hash.update(new Uint8Array(left.buffer, left.byteOffset, left.byteLength));
  hash.update(new Uint8Array(right.buffer, right.byteOffset, right.byteLength));
  return { left, right, sha256: hash.digest('hex'), peak };
}

function hashStereo(left: Float32Array, right: Float32Array): string {
  const hash = createHash('sha256');
  hash.update(new Uint8Array(left.buffer, left.byteOffset, left.byteLength));
  hash.update(new Uint8Array(right.buffer, right.byteOffset, right.byteLength));
  return hash.digest('hex');
}

describe('felucca.wasm host contract & 48 kHz golden hashes', () => {
  it('uses 48 kHz generated tables in dsp/fe_tables_48k.h', () => {
    const tablesSrc = readFileSync(TABLES_PATH, 'utf8');
    expect(tablesSrc).toMatch(/#define\s+FS\s+48000\b/);
    expect(tablesSrc).toMatch(/#define\s+FE_RATE_CONSTS\s+1\b/);
  });

  it('instantiates standalone WASM with zero imports and exposes 6 engines at 48 kHz', async () => {
    const wasmBytes = readFileSync(DEFAULT_WASM_PATH);
    const mod = await WebAssembly.compile(wasmBytes);
    expect(WebAssembly.Module.imports(mod)).toHaveLength(0);

    const instance = await WebAssembly.instantiate(mod, {});
    expect(instance.exports).toBeDefined();

    const host = await WasmSynthHost.create({ wasmBytes });
    expect(host.sampleRate).toBe(SAMPLE_RATE);
    expect(host.engineCount).toBe(6);

    const engines = host.getEngines();
    expect(engines.map((e) => e.name)).toEqual(['ANALOG', 'PHASE', 'LOFI', 'TRIO', 'WHEEL', 'NOISE']);
    for (const eng of engines) {
      expect(eng.kind).toBe('wasm');
      expect(eng.params).toHaveLength(8);
      expect(eng.presets.length).toBeGreaterThan(0);
      for (const preset of eng.presets) {
        expect(preset.params).toHaveLength(8);
        expect(preset.env).toHaveLength(4);
        expect(typeof preset.fenv).toBe('number');
        expect(typeof preset.mono).toBe('boolean');
      }
    }
  });

  it('evaluates mode-dependent parameter metadata dynamically via fl_part_param_meta_json', async () => {
    const host = await WasmSynthHost.create();
    const engines = host.getEngines();
    const analogIdx = engines.findIndex((e) => e.name === 'ANALOG');
    const lofiIdx = engines.findIndex((e) => e.name === 'LOFI');

    host.reset();
    host.setEngine(0, analogIdx);
    host.setParam(0, P_INDEX.E0, 0); // SAW
    const sawParams = host.getPartParamMeta(0);
    expect(sawParams[1].label).toBe('DTN');
    expect(sawParams[2].label).toBe('MIX');

    host.setParam(0, P_INDEX.E0, 5); // SYNC
    const syncParams = host.getPartParamMeta(0);
    expect(syncParams[1].label).toBe('SYNC');

    host.setParam(0, P_INDEX.E0, 6); // SUB
    const subParams = host.getPartParamMeta(0);
    expect(subParams[2].label).toBe('SUB');

    host.setEngine(0, lofiIdx);
    host.setParam(0, P_INDEX.E0, 0); // 4BIT
    host.setParam(0, P_INDEX.E1, 0); // PLS
    const lofiDefault = host.getPartParamMeta(0);
    expect(lofiDefault[2].label).toBe('DUTY');
    expect(lofiDefault[3].label).toBe('CRSH');

    host.setParam(0, P_INDEX.E0, 4); // STEP
    host.setParam(0, P_INDEX.E1, 4); // WRAM
    const lofiDynamic = host.getPartParamMeta(0);
    expect(lofiDynamic[2].label).toBe('WAV#');
    expect(lofiDynamic[2].names?.length).toBe(16);
    expect(lofiDynamic[3].label).toBe('DCY');
    expect(lofiDynamic[3].names?.length).toBe(32);
  });

  it('resets WHEEL file-scope state (drw_t/drw_v) cleanly across fl_reset calls', async () => {
    const host = await WasmSynthHost.create();
    const wheelIdx = host.getEngines().findIndex((e) => e.name === 'WHEEL');

    const run1 = renderPresetPhrase(host, wheelIdx, 2); // GOSPEL (with percussion + fast rotor)
    const run2 = renderPresetPhrase(host, wheelIdx, 2);
    expect(run1.peak).toBeGreaterThan(1e-3);
    expect(run1.sha256).toBe(run2.sha256);
  });

  it('honors ANALOG P_FENV cutoff modulation and LOFI stepped amp hook', async () => {
    const host = await WasmSynthHost.create();
    const engines = host.getEngines();
    const analogIdx = engines.findIndex((e) => e.name === 'ANALOG');
    const lofiIdx = engines.findIndex((e) => e.name === 'LOFI');

    const renderAnalogFenv = (fenv: number) => {
      host.reset();
      host.setEngine(0, analogIdx);
      host.loadPreset(0, 8); // PLUCK
      host.setParam(0, P_INDEX.E4, 30); // low cutoff
      host.setParam(0, P_INDEX.FENV, fenv);
      host.setPartMix(0, 32767, 0);
      host.noteOn(0, 48, 120);
      return host.render(9600);
    };

    const fenv0 = renderAnalogFenv(0);
    const fenv60 = renderAnalogFenv(60);
    expect(hashStereo(fenv0.left, fenv0.right)).not.toBe(hashStereo(fenv60.left, fenv60.right));

    let diffEnergy = 0;
    for (let i = 0; i < fenv0.left.length; i++) {
      const d = fenv60.left[i] - fenv0.left[i];
      diffEnergy += d * d;
    }
    expect(Math.sqrt(diffEnergy / fenv0.left.length)).toBeGreaterThan(1e-3);

    // LOFI CHIP=STEP (4) uses lofi_amp stepped envelope instead of plain ADSR
    const renderLofiChip = (chip: number) => {
      host.reset();
      host.setEngine(0, lofiIdx);
      host.loadPreset(0, 4); // STEP LEAD
      host.setParam(0, P_INDEX.E0, chip);
      host.setParam(0, P_INDEX.E3, 34); // DCY D7 in STEP mode
      host.setPartMix(0, 32767, 0);
      host.noteOn(0, 60, 120);
      return host.render(19200);
    };

    const stepOut = renderLofiChip(4);
    const bit4Out = renderLofiChip(0);
    expect(hashStereo(stepOut.left, stepOut.right)).not.toBe(hashStereo(bit4Out.left, bit4Out.right));
    // Verify STEP mode actually decays toward silence while held (one-shot D7)
    let tailRms = 0;
    for (let i = 16000; i < 19200; i++) {
      tailRms += stepOut.left[i] * stepOut.left[i];
    }
    tailRms = Math.sqrt(tailRms / 3200);
    let headRms = 0;
    for (let i = 0; i < 3200; i++) {
      headRms += stepOut.left[i] * stepOut.left[i];
    }
    headRms = Math.sqrt(headRms / 3200);
    expect(headRms).toBeGreaterThan(1e-3);
    expect(tailRms).toBeLessThan(headRms * 0.5);
  });

  it('handles polyphonic voice stealing (10+ notes) and mono retrigger without NaN or clipping past -1.0 dBFS', async () => {
    const host = await WasmSynthHost.create();
    const analogIdx = host.getEngines().findIndex((e) => e.name === 'ANALOG');

    // Poly voice stealing: 12 simultaneous notes on 8-voice part
    host.reset();
    host.setEngine(0, analogIdx);
    host.loadPreset(0, 0);
    host.setParam(0, P_INDEX.MONO, 0);
    host.setPartMix(0, 32767, 0);

    let polyPeak = 0;
    for (let n = 0; n < 12; n++) {
      host.noteOn(0, 48 + n * 2, 127);
      const { left, right } = host.render(512);
      for (let i = 0; i < left.length; i++) {
        expect(Number.isFinite(left[i])).toBe(true);
        expect(Number.isFinite(right[i])).toBe(true);
        polyPeak = Math.max(polyPeak, Math.abs(left[i]), Math.abs(right[i]));
      }
    }
    expect(polyPeak).toBeGreaterThan(0.05);
    expect(polyPeak).toBeLessThanOrEqual(SOFT_CLIP_CEILING + 1e-6);

    // Mono retrigger: P_MONO = 1 retriggering sounding voice 0
    host.reset();
    host.setEngine(0, analogIdx);
    host.loadPreset(0, 4); // ACID (mono=1)
    host.setParam(0, P_INDEX.MONO, 1);
    host.setPartMix(0, 32767, 0);

    let monoPeak = 0;
    const notes = [36, 48, 43, 55, 36];
    for (const note of notes) {
      host.noteOn(0, note, 127);
      const { left, right } = host.render(1024);
      for (let i = 0; i < left.length; i++) {
        expect(Number.isFinite(left[i])).toBe(true);
        expect(Number.isFinite(right[i])).toBe(true);
        monoPeak = Math.max(monoPeak, Math.abs(left[i]), Math.abs(right[i]));
      }
    }
    expect(monoPeak).toBeGreaterThan(0.05);
    expect(monoPeak).toBeLessThanOrEqual(SOFT_CLIP_CEILING + 1e-6);
  });

  it('matches pinned 48 kHz golden hashes across all built-in presets and two fresh WASM instances', async () => {
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8')) as GoldenFile;
    expect(golden.sampleRate).toBe(SAMPLE_RATE);
    expect(golden.frames).toBe(PHRASE_FRAMES);

    const hostA = await WasmSynthHost.create();
    const hostB = await WasmSynthHost.create();
    const engines = hostA.getEngines();

    const expectedTotalPresets = engines.reduce((sum, e) => sum + e.presets.length, 0);
    expect(golden.entries).toHaveLength(expectedTotalPresets);

    let cursor = 0;
    for (let ei = 0; ei < engines.length; ei++) {
      const eng = engines[ei];
      for (let pi = 0; pi < eng.presets.length; pi++) {
        const entry = golden.entries[cursor++];
        expect(entry.engine).toBe(eng.id);
        expect(entry.presetIndex).toBe(pi);
        expect(entry.presetName).toBe(eng.presets[pi].name);

        const resA = renderPresetPhrase(hostA, ei, pi);
        const resB = renderPresetPhrase(hostB, ei, pi);

        expect(resA.peak).toBeGreaterThan(1e-4);
        expect(resA.peak).toBeLessThanOrEqual(SOFT_CLIP_CEILING + 1e-6);
        expect(resA.sha256).toBe(resB.sha256);
        expect(resA.sha256).toBe(entry.sha256);
      }
    }
  });

  it('bounds softClipSample strictly at or below -1.0 dBFS in float32 with zero tolerance', () => {
    const pos = Math.fround(softClipSample(100));
    const neg = Math.fround(softClipSample(-100));
    expect(20 * Math.log10(pos)).toBeLessThanOrEqual(-1.0);
    expect(20 * Math.log10(Math.abs(neg))).toBeLessThanOrEqual(-1.0);
    expect(20 * Math.log10(SOFT_CLIP_CEILING)).toBeLessThanOrEqual(-1.0);
  });

  it('supports positive part mix gain boosts up to +12 dB while capping output strictly <= -1.0 dBFS', async () => {
    const host = await WasmSynthHost.create();
    const analogIdx = host.getEngines().findIndex((e) => e.name === 'ANALOG');

    const renderQuietAtGain = (gainQ15: number) => {
      host.reset();
      host.setEngine(0, analogIdx);
      host.loadPreset(0, 5); // SINE KEY
      host.setPartMix(0, gainQ15, 0);
      host.noteOn(0, 60, 40);
      const { left } = host.render(4800);
      let peak = 0;
      for (let i = 0; i < left.length; i++) {
        const a = Math.abs(left[i]);
        if (a > peak) peak = a;
      }
      return peak;
    };

    const peak0dB = renderQuietAtGain(32768);
    const peakPlus6dB = renderQuietAtGain(65536);
    expect(peak0dB).toBeGreaterThan(1e-3);
    expect(peakPlus6dB).toBeGreaterThan(peak0dB * 1.7);
    expect(20 * Math.log10(Math.fround(peakPlus6dB))).toBeLessThanOrEqual(-1.0);

    // Hot chord at +12 dB (131072) must saturate cleanly at or below -1.0 dBFS strictly
    host.reset();
    host.setEngine(0, analogIdx);
    host.loadPreset(0, 0);
    host.setParam(0, P_INDEX.MONO, 0);
    host.setPartMix(0, 131072, 0);
    for (const note of [48, 52, 55, 60, 64, 67]) {
      host.noteOn(0, note, 127);
    }
    const { left, right } = host.render(4800);
    let hotPeak = 0;
    for (let i = 0; i < left.length; i++) {
      expect(Number.isFinite(left[i])).toBe(true);
      expect(Number.isFinite(right[i])).toBe(true);
      hotPeak = Math.max(hotPeak, Math.abs(left[i]), Math.abs(right[i]));
    }
    expect(hotPeak).toBeGreaterThan(0.8);
    expect(20 * Math.log10(Math.fround(hotPeak))).toBeLessThanOrEqual(-1.0);
  });
});
